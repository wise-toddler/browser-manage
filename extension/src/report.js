// --- An action with its change report: the page before and after it (observe.js), the load it started, expect_*,
// and the result agents read (its key order is part of the contract) ---
import { getDialog } from './cdp.js';
import { sleep } from './util.js';
import { observeAround } from './observe.js';
import { waitFor } from './read.js';
import { followNavigation } from './navigation.js';
import { dialogQuote } from './dialog.js';

// A DOM-fallback click that changed nothing: never retried by itself, since a retry could toggle something twice
export const NOTHING_CHANGED_WARNING = 'no visible change detected: if the click should have changed the page, retry with real=true '
  + 'or action=visible first; if it toggles state, check before retrying';

// act() with its change report. A click, key, dialog answer or upload that started a navigation waits for it the way
// navigate does; expect_* is then waited for within what is left of timeoutMs (nav: navigations count their load in
// it). The result starts with action, tab_id, url, title and ready (actionKeys; upload keeps its own keys), then the
// action's own keys, then changed (none with report=false) and expect. An error result is returned as it is; an
// expectation not met is an error that keeps changed. pause: a moment for the page to react before the second look
export async function reportAround(tabId, q, act, { nav, timeoutMs, target, actionKeys = true, pause = 0 }) {
  // wait_until=none on a navigation: there is no new page to look at yet
  const report = q.report !== false && !(nav && q.waitUntil === 'none');
  const exp = expectation(q);
  return observeAround(tabId, { report, target }, async watch => {
    const t0 = Date.now();
    let out = await act();
    if (out?.error) return out;
    const deadline = (nav ? t0 : Date.now()) + timeoutMs;
    if (!nav && await startedLoad(tabId, q, out, watch)) out = await followNavigation(tabId, q, out, deadline);
    if (pause) await sleep(pause);
    const checked = exp && await checkExpectation(tabId, q, exp, deadline);
    const { tab, changed } = await watch.changes({ loading: out.ready === 'loading' });
    if (checked && !checked.w.ok) {
      return expectFailure({ action: q.action, exp, w: checked.w, timeoutMs, dialog: checked.dialog, tab, changed });
    }
    const painted = checked?.w.painted ? true : out.painted;
    return assemble({ action: q.action, tabId, out, tab, changed, painted, expect: checked?.expect, actionKeys });
  });
}

// Whether an action that isn't a navigation itself started one (the watch saw it, or the tab is loading) that the
// result should wait for: not behind an open dialog, with wait_until=none, or once the tab closed
async function startedLoad(tabId, q, out, watch) {
  if (getDialog(tabId) || q.waitUntil === 'none' || out.tabClosed) return false;
  return watch.seen.navigated || (await chrome.tabs.get(tabId).catch(() => null))?.status === 'loading';
}

// expect_*: the condition waited for after the action (read.js waitFor's), or null
export function expectation(q) {
  const e = {
    selector: q.expectSelector || undefined, text: q.expectText || undefined, urlContains: q.expectUrl || undefined, gone: !!q.expectGone,
  };
  return e.selector || e.text || e.urlContains ? e : null;
}

// Wait for the expectation until deadline (not at all behind an open dialog): { w (waitFor's answer), dialog, expect }
async function checkExpectation(tabId, q, exp, deadline) {
  const ms = Math.max(0, deadline - Date.now());
  const dialog = getDialog(tabId);
  const w = dialog ? { last: null } : await waitFor(tabId, { ...exp, timeoutMs: ms, paint: q.paint });
  const expect = w.ok ? { met: true, matched: w.matched, waited_ms: w.elapsedMs } : { met: false, last: w.last ?? null };
  return { w, dialog, expect };
}

// An expectation that failed, as the error the agent hears: the action itself went through, so it must not be
// repeated blindly. w is waitFor's answer (last: what the final poll saw); ms the timeout_ms budget; dialog: a JS
// dialog blocking the page
export function expectError(what, e, w, ms, dialog) {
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

// The result of an expectation not met: the error, what changed, what the last poll saw, where the tab is. Pure
export function expectFailure({ action, exp, w, timeoutMs, dialog, tab, changed }) {
  return {
    error: expectError(action, exp, w, timeoutMs, dialog), ...(changed ? { changed } : {}), expect: { met: false, last: w.last ?? null },
    url: tab ? tab.pendingUrl || tab.url : null, title: tab?.title,
  };
}

// A reported action's success, in the order agents read it: ok, action, tab_id, url, title, ready (actionKeys), the
// action's own keys (out minus ok/url), then painted, tabClosed, changed, expect. tab: the tab after it (null once
// gone). Pure
export function assemble({ action, tabId, out, tab, changed, painted, expect, actionKeys = true }) {
  const { ok, url, ...rest } = out;
  if (action === 'click' && /^dom-fallback/.test(rest.mode || '') && changed?.nothing) rest.warning = NOTHING_CHANGED_WARNING;
  const tail = {
    ...(painted != null ? { painted } : {}), ...(tab ? {} : { tabClosed: true }),
    ...(changed ? { changed } : {}), ...(expect ? { expect } : {}),
  };
  if (!actionKeys) return { ok: true, ...rest, ...tail };
  return {
    ok: true, action, tab_id: tabId,
    url: tab ? tab.pendingUrl || tab.url || url : null, title: tab?.title,
    ready: rest.ready ?? (tab ? (tab.status === 'complete' ? 'complete' : 'loading') : undefined),
    ...rest, ...tail,
  };
}
