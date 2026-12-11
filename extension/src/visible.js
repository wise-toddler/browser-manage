// --- Fake visible mode: a background tab that renders and believes it is seen, without taking focus ---
// Pages pause what the user can't see: chats stop loading, lazy lists never grow (IntersectionObserver and
// requestAnimationFrame need frames, which a hidden tab doesn't produce), polling stops on visibilitychange, and
// apps ignore synthetic clicks. While the mode is on: the page is told it is visible and focused, the browser
// streams frames for it (a tiny screencast), it isn't put to sleep or discarded, and clicks go in as real input.
// The browser itself still treats the tab as hidden, so background timer throttling stays
import { withDebugger, pin, unpin } from './cdp.js';

const DEFAULT_MS = 60000;
const MAX_MS = 600000;
const on = new Map(); // tabId -> { timer, until, scriptId, autoDiscardable, frames }

// Runs in every frame before the page's own scripts (and once in the live page): visibilityState/hidden say
// visible, and the browser's own visibilitychange/pagehide flips are swallowed so the app never hears "hidden".
// Own properties on `document` shadow the prototype's getters, so turning the mode off just deletes them
const SPOOF = `(() => {
  if (window.__bmVisible) return 'already';
  const props = { visibilityState: 'visible', hidden: false, webkitVisibilityState: 'visible', webkitHidden: false };
  for (const [k, v] of Object.entries(props)) Object.defineProperty(document, k, { configurable: true, get: () => v });
  let allow = false;
  const swallow = e => { if (!allow) e.stopImmediatePropagation(); };
  window.addEventListener('visibilitychange', swallow, true);
  const wake = () => { allow = true; try { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')); } finally { allow = false; } };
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
export async function setVisible(tabId, p = {}) {
  if (Number(p.ms) === 0) return stopVisible(tabId, 'stopped');
  const ms = Math.min(Math.max(Number(p.ms) || DEFAULT_MS, 1000), MAX_MS);
  const until = Date.now() + ms;
  const cur = on.get(tabId);
  if (cur) {
    clearTimeout(cur.timer);
    cur.until = until;
    cur.timer = setTimeout(() => stopVisible(tabId, 'expired'), ms);
    return { ok: true, visible: true, extended: true, ms, frames: cur.frames };
  }
  const tab = await chrome.tabs.get(tabId);
  const v = { timer: null, until, scriptId: null, autoDiscardable: tab.autoDiscardable !== false, frames: 0 };
  on.set(tabId, v);
  try {
    // Pinned: focus emulation, the injected script and the screencast all live in this one session
    await pin(tabId);
    const live = await withDebugger(tabId, async cmd => {
      await cmd('Page.enable');
      v.scriptId = (await cmd('Page.addScriptToEvaluateOnNewDocument', { source: SPOOF })).identifier;
      await cmd('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
      await cmd('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
      // A tab that is still loading its first page refuses ("Unable to capture screenshot"): retry while it loads
      for (let i = 0; ; i++) {
        try { await cmd('Page.startScreencast', { format: 'jpeg', quality: 1, maxWidth: 32, maxHeight: 32, everyNthFrame: 1 }); break; } catch (e) {
          if (i >= 8 || !/capture screenshot/i.test(e?.message || '')) throw e;
          await new Promise(r => setTimeout(r, 750));
        }
      }
      return (await cmd('Runtime.evaluate', { expression: SPOOF, returnByValue: true })).result?.value;
    });
    await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
    v.timer = setTimeout(() => stopVisible(tabId, 'expired'), ms);
    return { ok: true, visible: true, ms, page: live };
  } catch (e) {
    on.delete(tabId);
    unpin(tabId);
    return { error: `visible mode failed: ${e.message}` };
  }
}

export async function stopVisible(tabId, why = 'stopped') {
  const v = on.get(tabId);
  if (!v) return { ok: true, visible: false, note: 'visible mode was not on' };
  clearTimeout(v.timer);
  on.delete(tabId);
  try {
    await withDebugger(tabId, async cmd => {
      await cmd('Page.stopScreencast').catch(() => {});
      if (v.scriptId) await cmd('Page.removeScriptToEvaluateOnNewDocument', { identifier: v.scriptId }).catch(() => {});
      await cmd('Runtime.evaluate', { expression: UNSPOOF }).catch(() => {});
    });
  } catch {}
  await chrome.tabs.update(tabId, { autoDiscardable: v.autoDiscardable }).catch(() => {});
  unpin(tabId);
  return { ok: true, visible: false, [why]: true, frames: v.frames };
}
