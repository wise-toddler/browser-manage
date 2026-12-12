// --- Browser actions via CDP Input events (real mouse/keyboard, works on React-style apps) ---
import { getDialog, isDebuggerUnavailable, debuggerRefusal } from './cdp.js';
import { sleep } from './util.js';
import { refSelector, targetSelector, waitFor, uploadFiles } from './read.js';
import { setVisible } from './visible.js';
import { keyEvent } from './keys.js';
import { observeAround, paintFor } from './observe.js';
import { handleDialog, dialogQuote } from './dialog.js';
import { followNavigation, activateTab, navigateTab, goHistory, reloadTab } from './navigation.js';
import { actionTimeout, MAX_COORD, MAX_WAIT_MS, SETTLE_MS, SCROLL_DELTA_Y, UPLOAD_PAUSE_MS } from './limits.js';
import { runInput } from './input.js';
import { resolveTarget } from './target.js';

// A DOM-fallback click that changed nothing: never retried by itself, since a retry could toggle something twice
const NOTHING_CHANGED_WARNING = 'no visible change detected: if the click should have changed the page, retry with real=true '
  + 'or action=visible first; if it toggles state, check before retrying';

// What's wrong with the numbers an action was given, or null
function badNumbers(p) {
  const num = (v, lo, hi) => typeof v === 'number' && v >= lo && v <= hi; // false for NaN too
  for (const k of ['x', 'y']) if (p[k] != null && !num(p[k], 0, MAX_COORD)) return `${k} must be a number of CSS px in 0..${MAX_COORD}`;
  for (const k of ['deltaX', 'deltaY']) {
    if (p[k] != null && !num(p[k], -MAX_COORD, MAX_COORD)) return `${k} must be a number of px within ±${MAX_COORD}`;
  }
  if (p.wait != null && !num(p.wait, 0, MAX_WAIT_MS)) return `wait must be 0..${MAX_WAIT_MS} ms`;
  return null;
}

// What's wrong with a key action's key, or null: checked before anything is sent, since key with a selector focuses
// that element first, and an unknown key name or modifier would then fail after the focus had already moved
function badKey(p) {
  if (p.action !== 'key') return null;
  if (!p.key) return 'key needs key (e.g. Enter, Tab, Escape, ArrowDown, Shift+Tab, Meta+a)';
  try {
    keyEvent(p.key);
    return null;
  } catch (e) {
    return e.message;
  }
}

// browser_action's sub-actions, each with all of its traits:
// - input: real mouse/keyboard input (input.js runInput: CDP input events, or the DOM fallback); the others have their run
// - tabLevel: it acts on the tab itself through chrome.tabs (no page script, no debugger), so it works on a browser
//   page and needs no loaded page; the others attach the debugger to the page, so main.js refuses browser pages and
//   loads a never-loaded tab first (isTabLevel)
// - navigation: it loads another page; its result waits for that load, and with wait_until=none there is no report
// - reported: its result says what it changed (`changed`, expect_*); paint, visible and activate change nothing there
// A new sub-action goes here with all four (registry.test checks), and in tools/actions.py's enum
export const SUB_ACTIONS = {
  click: { input: true, tabLevel: false, navigation: false, reported: true },
  type: { input: true, tabLevel: false, navigation: false, reported: true },
  key: { input: true, tabLevel: false, navigation: false, reported: true },
  scroll: { input: true, tabLevel: false, navigation: false, reported: true },
  activate: { input: false, tabLevel: true, navigation: false, reported: false, run: activateTab },
  navigate: { input: false, tabLevel: true, navigation: true, reported: true, run: navigateTab },
  back: { input: false, tabLevel: true, navigation: true, reported: true, run: goHistory },
  forward: { input: false, tabLevel: true, navigation: true, reported: true, run: goHistory },
  reload: { input: false, tabLevel: false, navigation: true, reported: true, run: reloadTab },
  paint: { input: false, tabLevel: false, navigation: false, reported: false, run: paintFor },
  visible: { input: false, tabLevel: false, navigation: false, reported: false, run: setVisible },
  dialog: { input: false, tabLevel: false, navigation: false, reported: true, run: handleDialog },
};
export const SUB_ACTION_NAMES = Object.keys(SUB_ACTIONS);
const trait = name => action => !!SUB_ACTIONS[action]?.[name];
export const isTabLevel = trait('tabLevel');
const isNavigation = trait('navigation'), isReported = trait('reported');

export async function doAction(tabId, p, ctx) {
  if (typeof tabId !== 'number') return { error: 'tabId (number) required' };
  const bad = badNumbers(p) || badKey(p);
  if (bad) return { error: bad };
  if (p.ref != null && !refSelector(p.ref)) return { error: `bad ref: ${p.ref}` };
  p = normalizeAction(p);
  if (!isReported(p.action)) return runAction(tabId, p, ctx);
  return reported(tabId, p, () => runAction(tabId, p, ctx));
}

// The action as the steps after validation read it: a ref as its selector, the defaults filled in. Pure
export const normalizeAction = p => ({
  ...p, selector: p.ref != null ? refSelector(p.ref) : p.selector, wait: p.wait ?? SETTLE_MS,
  deltaX: p.deltaX || 0, deltaY: p.deltaY ?? SCROLL_DELTA_Y,
});

async function runAction(tabId, p, ctx) {
  // Without a target the click would go to document.activeElement (<body>) and report ok for nothing
  if (p.action === 'click' && p.selector == null && p.x == null && (typeof p.text !== 'string' || !p.text.trim())) {
    return { error: 'click needs a target: selector, ref, text or x/y' };
  }
  const sub = SUB_ACTIONS[p.action];
  if (!sub) return { error: `unknown action: ${p.action}` };
  if (sub.input) return actInput(tabId, p);
  try {
    return await sub.run(tabId, p, ctx);
  } catch (e) {
    return isDebuggerUnavailable(e) ? debuggerRefusal(p.action, e) : { error: e.message };
  }
}

// expect_*: the condition waited for after the action (read.js waitFor's), or null
function expectation(p) {
  const e = {
    selector: p.expectSelector || undefined, text: p.expectText || undefined, urlContains: p.expectUrl || undefined, gone: !!p.expectGone,
  };
  return e.selector || e.text || e.urlContains ? e : null;
}

// An expectation that failed, as the error the agent hears: the action itself went through, so it must not be
// repeated blindly. w is waitFor's answer (last: what the final poll saw); ms the timeout_ms budget; dialog: a JS
// dialog blocking the page
function expectError(what, e, w, ms, dialog) {
  const tail = `The ${what} was sent; don't repeat it blindly.`;
  if (dialog) {
    return `${what} done, but it opened a ${dialog.type} dialog ("${dialogQuote(dialog)}") that blocks the page, `
      + `so the expectation could not be checked; answer it with action=dialog. ${tail}`;
  }
  const last = w.last;
  // No answer at all (the tab closed), or every poll failed (a page that takes no scripts): nothing was compared
  const unchecked = !last ? w.error : w.lastError && !Object.keys(last).length ? w.lastError : null;
  if (unchecked) {
    const why = String(unchecked).replace(/No tab with id: \d+\.?/, 'the tab closed');
    return `${what} done, but the expectation could not be checked: ${why}. ${tail}`;
  }
  const missed = [
    e.text && last.text !== !e.gone && `expect_text ${JSON.stringify(e.text)} did not ${e.gone ? 'disappear' : 'appear'}`,
    e.selector && last.selector !== !e.gone && `expect_selector ${JSON.stringify(e.selector)} did not ${e.gone ? 'disappear' : 'match'}`,
    e.urlContains && !last.url && `expect_url ${JSON.stringify(e.urlContains)} never matched the URL`,
  ].filter(Boolean);
  return `${what} done, but ${missed.join(' and ') || 'the expectation was not met'} within ${ms}ms. ${tail}`;
}

// An action with its change report: the page before and after it (observe.js). A click, key, dialog answer or upload
// that started a navigation waits for it the way navigate does; expect_* is then waited for within what is left of
// timeout_ms (navigations count their load in it). The result starts with action, tab_id, url, title and ready
// (actionKeys; upload keeps its own keys), then the action's own keys, then changed (none with report=false) and
// expect. An error result is returned as it is; an expectation not met is an error that keeps changed
async function reported(tabId, p, run, { target = p.selector ?? null, actionKeys = true, pause = 0 } = {}) {
  const nav = isNavigation(p.action);
  // wait_until=none on a navigation: there is no new page to look at yet
  const report = p.report !== false && !(nav && p.waitUntil === 'none');
  const exp = expectation(p);
  const timeoutMs = actionTimeout(p);
  return observeAround(tabId, { report, target }, async watch => {
    const t0 = Date.now();
    let out = await run();
    if (out?.error) return out;
    const deadline = (nav ? t0 : Date.now()) + timeoutMs;
    if (!nav && !getDialog(tabId) && p.waitUntil !== 'none' && !out.tabClosed
      && (watch.seen.navigated || (await chrome.tabs.get(tabId).catch(() => null))?.status === 'loading')) {
      out = await followNavigation(tabId, p, out, deadline);
    }
    if (pause) await sleep(pause);
    let expect, painted = out.painted;
    if (exp) {
      const ms = Math.max(0, deadline - Date.now());
      const dialog = getDialog(tabId);
      const w = dialog ? { last: null } : await waitFor(tabId, { ...exp, timeoutMs: ms, paint: p.paint });
      expect = w.ok ? { met: true, matched: w.matched, waited_ms: w.elapsedMs } : { met: false, last: w.last ?? null };
      if (w.painted) painted = true;
      if (!w.ok) {
        const { tab, changed } = await watch.changes({ loading: out.ready === 'loading' });
        return {
          error: expectError(p.action, exp, w, timeoutMs, dialog), ...(changed ? { changed } : {}), expect,
          url: tab ? tab.pendingUrl || tab.url : null, title: tab?.title,
        };
      }
    }
    const { tab, changed } = await watch.changes({ loading: out.ready === 'loading' });
    const { ok, url, ...rest } = out;
    if (p.action === 'click' && /^dom-fallback/.test(rest.mode || '') && changed?.nothing) rest.warning = NOTHING_CHANGED_WARNING;
    const tail = {
      ...(painted != null ? { painted } : {}), ...(tab ? {} : { tabClosed: true }),
      ...(changed ? { changed } : {}), ...(expect ? { expect } : {}),
    };
    if (!actionKeys) return { ok: true, ...rest, ...tail };
    return {
      ok: true, action: p.action, tab_id: tabId,
      url: tab ? tab.pendingUrl || tab.url || url : null, title: tab?.title,
      ready: rest.ready ?? (tab ? (tab.status === 'complete' ? 'complete' : 'loading') : undefined),
      ...rest, ...tail,
    };
  });
}

// browser_upload: the file input gets the files (read.js), with browser_action's change report and expect_*; the
// page is given a moment to react before the second snapshot (a preview, a status line)
export async function uploadReported(tabId, p = {}) {
  if (typeof tabId !== 'number') return { error: 'tabId (number) required' };
  return reported(tabId, { ...p, action: 'upload' }, () => uploadFiles(tabId, p),
    { target: targetSelector(p) ?? null, actionKeys: false, pause: UPLOAD_PAUSE_MS });
}

// click/type/key/scroll: the target resolved (a text click marks its element), the input sent, the mark released
async function actInput(tabId, q) {
  const t = await resolveTarget(tabId, q);
  if (t.error) return t;
  try {
    return await runInput(tabId, t.q);
  } finally {
    t.release();
  }
}
