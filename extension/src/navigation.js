// --- browser_action's tab-level sub-actions (activate, navigate, back/forward) and reload, and the wait for the load
// that follows them, or any other action that started one ---
import { withDebugger, getDialog, onDebuggerEvent, sendDebuggerCommand } from './cdp.js';
import { sleep, focusBlocked, stillLoading, tabUrl } from './util.js';
import { waitLoaded } from './observe.js';
import { answerDialog } from './dialog.js';
import { actionTimeout } from './limits.js';

// Right after the request the status can still read 'complete' for the page being left
const NAV_COMMIT_MS = 300;

// After a navigation, wait_until=load (default): wait for the page to load, then for its DOM to settle (a hidden tab
// gets screencast frames meanwhile unless paint=false), all within timeout_ms; wait_until=none returns at once. Says
// where the tab ended up and whether it had finished loading (not finishing in time is a warning, not an error)
export async function afterNavigation(tabId, p) {
  if (p.waitUntil === 'none') {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) return { ok: true, url: null, tabClosed: true };
    return { ok: true, url: t.pendingUrl || t.url, ready: t.status === 'complete' ? 'complete' : 'loading' };
  }
  const timeoutMs = actionTimeout(p);
  const end = Date.now() + timeoutMs;
  await sleep(NAV_COMMIT_MS);
  const w = await waitLoaded(tabId, { timeoutMs: end - Date.now(), paint: p.paint });
  const url = await tabUrl(tabId);
  if (url === null) return { ok: true, url, tabClosed: true };
  const out = {
    ok: true, url, ready: w.loaded ? 'complete' : 'loading', ...(w.loaded ? { settled_ms: w.settled_ms, painted: w.painted } : {}),
  };
  return w.loaded ? out : { ...out, ...stillLoading(timeoutMs) };
}

// A click, key, dialog answer or upload that started a navigation: out with that load waited for the way navigate
// waits, until deadline (its ready, settle and paint keys; its warning added to out's)
export async function followNavigation(tabId, p, out, deadline) {
  const { ok, url, warning, ...loaded } = await afterNavigation(tabId, { ...p, timeoutMs: deadline - Date.now() });
  return { ...out, ...loaded, ...(warning ? { warning: out.warning ? `${out.warning}; ${warning}` : warning } : {}) };
}

export async function activateTab(tabId, p, ctx) {
  const blocked = focusBlocked(p, ctx, 'activate');
  if (blocked) return blocked;
  const t = await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(t.windowId, { focused: true });
  return { ok: true };
}

export async function navigateTab(tabId, p) {
  if (!/^https?:\/\//.test(p.url || '')) return { error: 'navigate needs an http(s) url' };
  await chrome.tabs.update(tabId, { url: p.url });
  return afterNavigation(tabId, p);
}

// chrome.tabs.goBack/goForward act like the browser's back button, which skips entries the user never interacted
// with (Chrome's history intervention): on a tab only an agent has driven, they say "Cannot find a next page in
// history" although the page has history. The page's own history.go doesn't skip them
export async function goHistory(tabId, p) {
  const step = p.action === 'back' ? -1 : 1;
  try {
    await (step < 0 ? chrome.tabs.goBack(tabId) : chrome.tabs.goForward(tabId));
  } catch (e) {
    if (!/cannot find a (next|previous) page in history/i.test(e?.message || '')) throw e;
    const [r] = await chrome.scripting.executeScript({
      target: { tabId },
      func: n => ((n < 0 ? navigation.canGoBack : navigation.canGoForward) ? (history.go(n), true) : false),
      args: [step],
    }).catch(() => [null]);
    if (!r?.result) throw e; // really nothing to go to (or a page that can't be scripted)
  }
  return afterNavigation(tabId, p);
}

// Reload through CDP. A beforeunload "Reload site?" prompt is accepted, the one this reload raises and one left
// open by an earlier location.reload(): the caller asked for the reload. Other dialogs are left to action=dialog
export async function reloadTab(tabId, p) {
  let accepted = false;
  const onEvent = ({ tabId: t }, method, params) => {
    if (t === tabId && method === 'Page.javascriptDialogOpening' && params.type === 'beforeunload') {
      // acceptedBeforeunload is reported only for an accept that went through
      sendDebuggerCommand(tabId, 'Page.handleJavaScriptDialog', { accept: true }).then(() => { accepted = true; }, () => {});
    }
  };
  const unsubscribe = onDebuggerEvent(onEvent);
  try {
    const r = await withDebugger(tabId, async cmd => {
      const open = getDialog(tabId);
      if (open && open.type !== 'beforeunload') {
        return { error: `the page is showing a ${open.type} dialog; close it with action=dialog first` };
      }
      if (open && await answerDialog(tabId, cmd, { accept: true })) { accepted = true; return {}; }
      await cmd('Page.enable');
      await cmd('Page.reload', { ignoreCache: !!p.hard });
      return {};
    }, { allowDialog: true });
    if (r.error) return r;
    const out = await afterNavigation(tabId, p);
    return accepted ? { ...out, acceptedBeforeunload: true } : out;
  } finally {
    unsubscribe();
  }
}
