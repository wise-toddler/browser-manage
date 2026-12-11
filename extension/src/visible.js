// --- Fake visible mode: a background tab that renders and believes it is seen, without taking focus ---
// Pages pause what the user can't see: chats stop loading, lazy lists never grow (IntersectionObserver and
// requestAnimationFrame need frames, which a hidden tab doesn't produce), polling stops on visibilitychange, and
// apps ignore synthetic clicks. While the mode is on: the page is told it is visible and focused, the browser
// streams frames for it (a tiny screencast), it isn't put to sleep or discarded, and clicks go in as real input.
// The browser itself still treats the tab as hidden, so background timer throttling stays.
// The mode lives in worker memory: a worker restart forgets it (no expiry, ms=0 says "not on") while Chrome may
// keep the session and its spoof script until the tab detaches
import { withDebugger, pin, unpin } from './cdp.js';
import { sleep, serialByKey } from './util.js';

const DEFAULT_MS = 60000;
const MAX_MS = 600000;
const on = new Map(); // tabId -> { timer, scriptId, autoDiscardable, frames }
// On, extend and off run one at a time per tab: each awaits a pin or the page between checking `on` and changing it
const serial = serialByKey();

// Runs in every new document before the page's own scripts (and once in the live page's main frame; iframes that
// were already loaded aren't covered): visibilityState/hidden say visible, and the browser's own visibilitychange
// events are swallowed so the app never hears "hidden" (pagehide/blur still go through).
// Own properties on `document` shadow the prototype's getters, so turning the mode off just deletes them
const SPOOF = `(() => {
  if (window.__bmVisible) return 'already';
  const props = { visibilityState: 'visible', hidden: false, webkitVisibilityState: 'visible', webkitHidden: false };
  for (const [k, v] of Object.entries(props)) Object.defineProperty(document, k, { configurable: true, get: () => v });
  let allow = false;
  const swallow = e => { if (!allow) e.stopImmediatePropagation(); };
  window.addEventListener('visibilitychange', swallow, true);
  const wake = () => { if (!window.__bmVisible) return; allow = true; try { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')); } finally { allow = false; } };
  window.__bmVisible = { off: () => {
    for (const k of Object.keys(props)) delete document[k];
    window.removeEventListener('visibilitychange', swallow, true);
    delete window.__bmVisible;
    document.dispatchEvent(new Event('visibilitychange'));
  } };
  // Apps that paused when the tab went hidden resume on this
  if (document.readyState !== 'loading') wake(); else document.addEventListener('DOMContentLoaded', wake, { once: true });
  return 'on';
})()`;
const UNSPOOF = 'window.__bmVisible ? (window.__bmVisible.off(), "off") : "none"';

export const isVisibleMode = tabId => on.has(tabId);
// Screencast frames seen so far while the mode is on (0 when it's off)
export const visibleFrames = tabId => on.get(tabId)?.frames ?? 0;

// Screencast frames must be acknowledged or the browser stops sending them
chrome.debugger.onEvent.addListener(({ tabId }, method, params) => {
  const v = on.get(tabId);
  if (!v || method !== 'Page.screencastFrame') return;
  v.frames++;
  chrome.debugger.sendCommand({ tabId }, 'Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
});

// Session gone (tab closed, the user hit Cancel on the infobar): the mode went with it
chrome.debugger.onDetach.addListener(({ tabId }) => {
  const v = on.get(tabId);
  if (!v) return;
  clearTimeout(v.timer);
  on.delete(tabId);
  chrome.tabs.update(tabId, { autoDiscardable: v.autoDiscardable }).catch(() => {});
});

// action=visible: ms > 0 turns the mode on (or extends it) for that long, ms=0 turns it off
export function setVisible(tabId, p = {}) {
  return serial(tabId, () => (Number(p.ms) === 0 ? stop(tabId, 'stopped') : start(tabId, p)));
}

// The expiry timer's way in, through the same queue
const stopVisible = (tabId, why) => serial(tabId, () => stop(tabId, why));

async function start(tabId, p) {
  const ms = Math.min(Math.max(Number(p.ms) || DEFAULT_MS, 1000), MAX_MS);
  const cur = on.get(tabId);
  if (cur) {
    clearTimeout(cur.timer);
    cur.timer = setTimeout(() => stopVisible(tabId, 'expired'), ms);
    return { ok: true, visible: true, extended: true, ms, frames: cur.frames };
  }
  const tab = await chrome.tabs.get(tabId);
  const v = { timer: null, scriptId: null, autoDiscardable: tab.autoDiscardable !== false, frames: 0 };
  const warnings = [];
  let pinned = false;
  try {
    // Pinned: focus emulation, the injected script and the screencast all live in this one session
    await pin(tabId);
    pinned = true;
    on.set(tabId, v);
    const live = await withDebugger(tabId, async cmd => {
      await cmd('Page.enable');
      v.scriptId = (await cmd('Page.addScriptToEvaluateOnNewDocument', { source: SPOOF })).identifier;
      // Not fatal, but the caller hears about it: the page then may not believe it is focused, or stays frozen
      await cmd('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(e => warnings.push(`focus emulation failed (${e.message})`));
      await cmd('Page.setWebLifecycleState', { state: 'active' }).catch(e => warnings.push(`waking the page failed (${e.message})`));
      // A tab that is still loading its first page refuses ("Unable to capture screenshot"): retry while it loads
      for (let i = 0; ; i++) {
        try { await cmd('Page.startScreencast', { format: 'jpeg', quality: 1, maxWidth: 32, maxHeight: 32, everyNthFrame: 1 }); break; } catch (e) {
          if (i >= 8 || !/capture screenshot/i.test(e?.message || '')) throw e;
          await sleep(750);
        }
      }
      return (await cmd('Runtime.evaluate', { expression: SPOOF, returnByValue: true })).result?.value;
    });
    await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(e => warnings.push(`the tab can still be discarded (${e.message})`));
    v.timer = setTimeout(() => stopVisible(tabId, 'expired'), ms);
    return { ok: true, visible: true, ms, page: live, ...(warnings.length ? { warning: warnings.join('; ') } : {}) };
  } catch (e) {
    on.delete(tabId);
    // Another pin (capture, viewport) can keep the session alive, and with it the spoof and the screencast
    if (pinned) {
      await teardown(tabId, v);
      unpin(tabId);
    }
    return { error: `visible mode failed: ${e.message}` };
  }
}

// Undo the mode in its session and in the live page; false when the page may still be spoofed
async function teardown(tabId, v) {
  try {
    return await withDebugger(tabId, async cmd => {
      // The screencast ends with the session anyway; only the spoof can outlive a failure here
      await cmd('Page.stopScreencast').catch(() => {});
      const removed = !v.scriptId || await cmd('Page.removeScriptToEvaluateOnNewDocument', { identifier: v.scriptId }).then(() => true, () => false);
      const page = await cmd('Runtime.evaluate', { expression: UNSPOOF, returnByValue: true }).then(r => r.result?.value, () => null);
      return removed && (page === 'off' || page === 'none');
    });
  } catch {
    return false;
  }
}

async function stop(tabId, why) {
  const v = on.get(tabId);
  if (!v) return { ok: true, visible: false, note: 'visible mode was not on' };
  clearTimeout(v.timer);
  on.delete(tabId);
  const clean = await teardown(tabId, v);
  // Fails quietly for a closed tab; logged since an open one stays exempt from discarding
  await chrome.tabs.update(tabId, { autoDiscardable: v.autoDiscardable }).catch(e => console.warn('visible mode: autoDiscardable not restored', e?.message));
  unpin(tabId);
  const warning = clean ? {} : { warning: 'the page may still think it is visible (undoing the spoof failed); reload it to be sure' };
  return { ok: true, visible: false, [why]: true, frames: v.frames, ...warning };
}
