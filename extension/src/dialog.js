// --- JS dialogs (alert/confirm/prompt/beforeunload) in browser_action: answering one (action=dialog), and an input
// action that ends as soon as it raises one ---
import { withDebugger, getDialog, clearDialog, onDebuggerEvent } from './cdp.js';

// How much of a dialog's message a result quotes
const DIALOG_QUOTE_MAX = 120;
export const dialogQuote = d => String(d.message || '').slice(0, DIALOG_QUOTE_MAX);

// Answer the tab's open dialog: false when Chrome says none is showing (its close event was missed). The stale
// record is dropped then, or every later call on the tab would keep failing with "showing a dialog"
export async function answerDialog(tabId, cmd, params) {
  try {
    await cmd('Page.handleJavaScriptDialog', params);
    return true;
  } catch (e) {
    if (!/no dialog is showing/i.test(e?.message || '')) throw e;
    clearDialog(tabId);
    return false;
  }
}

// Close the JS dialog open in the tab (accept=false cancels; text answers a prompt)
export async function handleDialog(tabId, p) {
  return withDebugger(tabId, async cmd => {
    const d = getDialog(tabId);
    if (!d) return { error: 'no dialog is open in this tab (or it opened before browser-manage attached to it)' };
    if (!(await answerDialog(tabId, cmd, { accept: p.accept !== false, ...(p.text != null ? { promptText: String(p.text) } : {}) }))) {
      return { ok: true, dialog: d, alreadyClosed: true, note: 'the dialog had already closed; the tab is usable again' };
    }
    return { ok: true, dialog: d, accepted: p.accept !== false };
  }, { allowDialog: true });
}

// run(stop), an input action, raced against a JS dialog opening in the tab. A dialog (alert/confirm/prompt) the input
// raises blocks the page, and with it the input command, until someone answers it: the action ends as soon as one
// opens (the change report has it as js_dialog) instead of timing out after 8s. stop.dialog makes the rest of the
// input (typing after an Enter) stop, rather than go on once it's answered
export async function raceDialog(tabId, action, run) {
  const stop = { dialog: null };
  let off;
  const opened = new Promise(res => {
    off = onDebuggerEvent(({ tabId: t }, method, params) => {
      if (t === tabId && method === 'Page.javascriptDialogOpening') res(stop.dialog = { type: params.type, message: params.message || '' });
    });
  });
  try {
    const first = await Promise.race([run(stop).then(r => ({ r })), opened.then(d => ({ d }))]);
    if (first.r) return first.r;
    return {
      ok: true,
      warning: `the ${action} opened a ${first.d.type} dialog ("${dialogQuote(first.d)}"), which blocks the page; `
        + 'answer it with action=dialog accept=true|false',
    };
  } finally {
    off();
  }
}
