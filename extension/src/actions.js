// --- Browser actions via CDP Input events (real mouse/keyboard, works on React-style apps) ---
import {
  withDebugger, inPage, getDialog, clearDialog, evalValue, onDebuggerEvent, sendDebuggerCommand,
  isDebuggerUnavailable, unavailableReason, debuggerRefusal,
} from './cdp.js';
import { domAction, selectorCenter, focusForTyping, markByText, unmarkText, describePoint } from './page.js';
import { sleep, focusBlocked, isTimeout, TimeoutError, stillLoading, clampNumber, tabUrl, isPainting } from './util.js';
import { refSelector, notFound, targetSelector, waitFor, uploadFiles } from './read.js';
import { setVisible, isVisibleMode } from './visible.js';
import { charEvent, keyEvent, selectAllEvent } from './keys.js';
import { pumpFrames, paintWhile, observeAround, waitLoaded } from './observe.js';

const HIDDEN_KEY_TIMEOUT_MS = 3000;
// How long type waits for its target to exist, take focus and be editable (a slow app may still be booting)
const TYPE_READY_MS = 5000;
// timeout_ms: the budget for a navigation's load (and settle) plus an expectation
const ACTION_TIMEOUT_MS = 15000;
const ACTION_TIMEOUT_MAX_MS = 60000;
// Caller numbers that reach CDP input events or hold the call open: absurd ones are refused before anything is sent
const MAX_COORD = 100000; // CSS px: x/y of a click, scroll deltas
const MAX_WAIT_MS = 30000; // the settle wait after an action
// action=paint: how long a hidden tab is kept painting
const PAINT_MS = 3000, PAINT_MIN_MS = 100, PAINT_MAX_MS = 15000;

// In-page snippets, evaluated as strings: built here from shared parts, each still one self-contained expression
// The focused element, followed into open shadow roots, as `a`
const DEEP_ACTIVE = 'let a = document.activeElement; '
  + 'while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;';
// `a` takes text. An iframe counts: its document can't be inspected from here
const A_EDITABLE = "!!a && (a.tagName === 'IFRAME' || a.isContentEditable "
  + "|| (/^(INPUT|TEXTAREA)$/.test(a.tagName) && !a.readOnly && !a.disabled))";
const CLEAR_EDITOR_MARK = "document.querySelectorAll('[data-bm-typing]').forEach(e => e.removeAttribute('data-bm-typing'));";
// Counts trusted input events reaching the page, so type can tell when its text went nowhere
const INPUT_COUNTER = `(() => { if (!window.__bmInputs) { window.__bmInputs = { n: 0 }; `
  + "addEventListener('input', e => { if (e.isTrusted) window.__bmInputs.n++; }, true); } window.__bmInputs.n = 0; return 0; })()";
const INPUT_COUNT = 'window.__bmInputs ? window.__bmInputs.n : -1';
// Whether the focused element takes text
const ACTIVE_EDITABLE = `(() => { ${DEEP_ACTIVE} return ${A_EDITABLE}; })()`;
// Marks the editor that typing starts in; IN_EDITOR: focus is inside it, or on any other editable field
const MARK_EDITOR = `(() => { ${CLEAR_EDITOR_MARK} ${DEEP_ACTIVE}
  if (!a) return false; let root = a; for (let e = a; e; e = e.parentElement) if (e.isContentEditable) root = e;
  root.setAttribute('data-bm-typing', '1'); return true; })()`;
const IN_EDITOR = `(() => { ${DEEP_ACTIVE}
  const root = document.querySelector('[data-bm-typing]');
  if (root && a && (root === a || root.contains(a))) return true;
  return ${A_EDITABLE}; })()`;

const SHORTCUT_RISK = 'typing would press keys on the page itself, and many sites map single keys to shortcuts '
  + '(Gmail: e archives, # deletes). Pass selector/ref for the field, or use key for a deliberate shortcut';
const NO_INPUT_WARNING = 'no input event reached the page while typing: the text probably went nowhere '
  + '(focus lost, or the app still loading). Read the result back; retry after waiting for the page';
// DOM-fallback results say so: untrusted events fill plain forms but editors ignore them, so ok alone isn't proof
const SYNTHETIC_WARNING = 'synthetic DOM events, not real input: plain forms take them, but editors like Google Sheets/Docs '
  + 'and canvas apps ignore them. Read the result back; for editors focus with type/key + selector (real input, works on hidden '
  + 'tabs too)';
// A DOM-fallback click that changed nothing: never retried by itself, since a retry could toggle something twice
const NOTHING_CHANGED_WARNING = 'no visible change detected: if the click should have changed the page, retry with real=true '
  + 'or action=visible first; if it toggles state, check before retrying';

async function settled(tabId, p, extra = {}) {
  await sleep(p.wait ?? 400);
  // Several elements carried that text: the visible one was clicked; say so, so the caller can check `hit`
  const many = p.textMatches > 1 ? { textMatches: p.textMatches } : {};
  const url = await tabUrl(tabId);
  return { ok: true, ...extra, ...many, url, ...(url === null ? { tabClosed: true } : {}) };
}

const actionTimeout = p => clampNumber(p.timeoutMs, 1000, ACTION_TIMEOUT_MAX_MS, ACTION_TIMEOUT_MS);

// After a navigation, wait_until=load (default): wait for the page to load, then for its DOM to settle (a hidden tab
// gets screencast frames meanwhile unless paint=false), all within timeout_ms; wait_until=none returns at once. Says
// where the tab ended up and whether it had finished loading (not finishing in time is a warning, not an error)
async function afterNavigation(tabId, p) {
  if (p.waitUntil === 'none') {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) return { ok: true, url: null, tabClosed: true };
    return { ok: true, url: t.pendingUrl || t.url, ready: t.status === 'complete' ? 'complete' : 'loading' };
  }
  const timeoutMs = actionTimeout(p);
  const end = Date.now() + timeoutMs;
  // Right after the request the status can still read 'complete' for the page being left
  await sleep(300);
  const w = await waitLoaded(tabId, { timeoutMs: end - Date.now(), paint: p.paint });
  const url = await tabUrl(tabId);
  if (url === null) return { ok: true, url, tabClosed: true };
  const out = {
    ok: true, url, ready: w.loaded ? 'complete' : 'loading', ...(w.loaded ? { settled_ms: w.settled_ms, painted: w.painted } : {}),
  };
  return w.loaded ? out : { ...out, ...stillLoading(timeoutMs) };
}

// The DOM fallback's answer ('ok', { ok, hit } or a reason) as the action's result
function domResult(tabId, p, r, mode) {
  if (r !== 'ok' && !r?.ok) return { error: r === 'no element' && p.selector ? notFound(p) : `${p.action} (${mode}): ${r}` };
  return settled(tabId, p, { mode, ...(r?.hit ? { hit: r.hit } : {}), warning: SYNTHETIC_WARNING });
}

// The page's own answer can't be trusted alone: emulated focus makes it report visible, and that emulation can
// outlive this worker's memory of turning it on. So it must also be the tab that paints (util.js isPainting)
async function isHidden(tabId, cmd) {
  const t = await chrome.tabs.get(tabId);
  const vis = await evalValue(cmd, 'document.visibilityState');
  return vis !== 'visible' || !(await isPainting(t));
}

// A JS dialog (alert/confirm/prompt) the input raises blocks the page, and with it the input command, until someone
// answers it: the action ends as soon as one opens (the change report has it as js_dialog) instead of timing out
// after 8s. stop.dialog makes the rest of the input (typing after an Enter) stop, rather than go on once it's answered
async function cdpAction(tabId, p, cmd) {
  const stop = { dialog: null };
  let off;
  const opened = new Promise(res => {
    off = onDebuggerEvent(({ tabId: t }, method, params) => {
      if (t === tabId && method === 'Page.javascriptDialogOpening') res(stop.dialog = { type: params.type, message: params.message || '' });
    });
  });
  try {
    const first = await Promise.race([cdpActionRun(tabId, p, cmd, stop).then(r => ({ r })), opened.then(d => ({ d }))]);
    if (first.r) return first.r;
    return {
      ok: true,
      warning: `the ${p.action} opened a ${first.d.type} dialog ("${first.d.message.slice(0, 120)}"), which blocks the page; `
        + 'answer it with action=dialog accept=true|false',
    };
  } finally {
    off();
  }
}

// With a debugger session: real CDP input on visible tabs, DOM fallback on hidden ones
async function cdpActionRun(tabId, p, cmd, stop) {
  const hidden = isInput(p.action) && await isHidden(tabId, cmd);
  // Keys and text don't need a rendered frame: real CDP key events move focus and set :focus-visible on hidden
  // tabs too (Tab/Shift+Tab traversal), and Input.insertText reaches editors (Google Sheets) that ignore
  // synthetic events. Only mouse actions need hit-testing on a frame, so click/scroll take the DOM path there.
  // real=true asks for real CDP mouse input on a hidden tab anyway (some controls ignore synthetic clicks); it's
  // guarded like hidden keys and gets frames pumped around it.
  // Visible mode streams frames for the tab, so its clicks and scrolls go in as real input (isTrusted) instead.
  if (hidden && !isVisibleMode(tabId) && (p.action === 'scroll' || (p.action === 'click' && !p.real))) {
    const r = await evalValue(cmd, `(${domAction})(${JSON.stringify(p)})`, { userGesture: true });
    return domResult(tabId, p, r, 'dom-fallback (tab hidden)');
  }
  // Editors check that their document has focus before taking input; a hidden tab's document doesn't. It stays
  // on for the session: switching it off between steps blurs the page and editors drop their state. Sent on every
  // hidden action (turning it on again is a no-op): a remembered "already on" outlived sessions we detached
  // ourselves. Best effort: plain fields take input without it, and type warns when no input reached the page
  if (hidden) await cmd('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  const out = await cdpInput(tabId, p, cmd, hidden, stop);
  if (hidden && !out.error) await pumpFrames(cmd);
  return out;
}

// The real-input half of cdpAction: focus the target, then CDP mouse/keyboard/text events
async function cdpInput(tabId, p, cmd, hidden, stop) {
  const input = guardedInput(cmd, hidden, stop);
  const notReady = await focusTarget(p, cmd, hidden);
  if (notReady) return notReady;
  const point = await resolvePoint(p, cmd);
  if (point.error) return point;
  switch (p.action) {
    case 'click': return clickAt(tabId, p, cmd, hidden, input, point);
    case 'type': return typeText(tabId, p, cmd, hidden, input);
    case 'key': return pressKey(tabId, p, hidden, input);
    case 'scroll':
      await cmd('Input.dispatchMouseEvent',
        { type: 'mouseWheel', x: point.x ?? 400, y: point.y ?? 300, deltaX: p.deltaX || 0, deltaY: p.deltaY ?? 600 });
      return settled(tabId, p);
    default:
      return { error: `unknown action: ${p.action}` };
  }
}

// A hidden tab normally answers in ms; guard anyway, and never retry: a stuck input event stays
// queued and fires when the tab wakes, so a retry would type it twice
function guardedInput(cmd, hidden, stop) {
  return async (method, params, what) => {
    if (stop?.dialog) throw new Error(`${what} not sent: a ${stop.dialog.type} dialog opened during the input`);
    try {
      await cmd(method, params, hidden ? HIDDEN_KEY_TIMEOUT_MS : undefined);
    } catch (e) {
      // Still a TimeoutError, so the stuck session is dropped
      if (hidden && isTimeout(e)) {
        throw new TimeoutError(`${what} timed out on a hidden tab; not retried (it may still arrive when the tab wakes)`);
      }
      throw e;
    }
  };
}

// type/key go to the focused element, so a target given by selector/ref gets focus first. type waits (pumping
// frames on a hidden tab, where an app boots slowly) until the target exists, holds focus and takes text,
// and fails otherwise instead of typing into nothing. Returns the error result, or null when ready
async function focusTarget(p, cmd, hidden) {
  if (!p.selector) return null;
  if (p.action === 'key') {
    const f = await evalValue(cmd, `(${domAction})(${JSON.stringify({ action: 'focus', selector: p.selector })})`);
    return f === 'ok' ? null : { error: notFound(p) };
  }
  if (p.action !== 'type') return null;
  const end = Date.now() + TYPE_READY_MS;
  for (;;) {
    const f = await evalValue(cmd, `(${focusForTyping})(${JSON.stringify(p.selector)})`);
    if (f.found && f.focused && f.editable) return null;
    if (Date.now() > end) {
      if (!f.found) return { error: notFound(p) };
      const why = !f.editable ? "isn't an editable field" : `didn't take focus (focus is on ${f.active})`;
      return { error: `type: ${p.selector} ${why} after ${TYPE_READY_MS / 1000}s; the page may still be loading. Nothing was typed` };
    }
    if (hidden) await pumpFrames(cmd, 1);
    await sleep(200);
  }
}

// Where a click/scroll goes: x,y as given, or the centre of the selector's element (type/key use focus instead)
async function resolvePoint(p, cmd) {
  if (!p.selector || p.action === 'type' || p.action === 'key') return { x: p.x, y: p.y };
  const c = await evalValue(cmd, `(${selectorCenter})(${JSON.stringify(p.selector)})`);
  if (!c) return { error: notFound(p) };
  // A real click goes to whatever is on top at that point: when that isn't the target (a modal not open yet, an
  // overlay, the target off-screen) it would land on something else, on X a feed post. Refuse instead
  if (p.action === 'click' && !c.onTop) {
    const what = p.ref != null ? `ref ${p.ref}` : p.byText ? `the element with text "${p.text}"` : p.selector;
    return {
      error: `click refused: ${what} is not what's on top at its centre (${c.top} is); nothing was clicked. `
        + 'Read the page again for the right element',
    };
  }
  return { x: c.x, y: c.y };
}

async function clickAt(tabId, p, cmd, hidden, input, { x, y }) {
  if (x == null || y == null) return { error: 'click needs x,y, selector or ref' };
  const button = p.button || 'left', clickCount = p.double ? 2 : 1;
  const steps = [['mouseMoved', {}], ['mousePressed', { button, clickCount }], ['mouseReleased', { button, clickCount }]];
  // Viewport CSS px of the click, for recordings to mark where it landed
  const at = { x: Math.round(x), y: Math.round(y) };
  if (!hidden) {
    for (const [type, extra] of steps) await cmd('Input.dispatchMouseEvent', { type, x, y, ...extra });
    return settled(tabId, p, { at });
  }
  // What's under the point in this tab's own layout: x,y read off another view can land beside the target
  const hit = await evalValue(cmd, `(${describePoint})(${JSON.stringify(x)}, ${JSON.stringify(y)})`);
  // real=true on a hidden tab: hit-testing needs a frame, so pump one first (guarded, no retry). Press and
  // release go back to back: a pump in between re-lays-out the page (the capture), and on X the release then
  // hit another element, so the click went to their common ancestor instead of the button
  await pumpFrames(cmd, 1);
  for (const [type, extra] of steps) await input('Input.dispatchMouseEvent', { type, x, y, ...extra }, `click ${type}`);
  await pumpFrames(cmd, 1);
  return settled(tabId, p, { mode: isVisibleMode(tabId) ? 'cdp mouse (visible mode, real)' : 'cdp mouse (tab hidden, real)', at, hit });
}

async function typeText(tabId, p, cmd, hidden, input) {
  if (typeof p.text !== 'string') return { error: 'type needs text' };
  if (!(await evalValue(cmd, ACTIVE_EDITABLE))) return { error: `type: no editable field has focus; ${SHORTCUT_RISK}. Nothing was typed` };
  // The editor typing starts in (outermost contenteditable around the focus, else the field): rich editors
  // (X's Draft.js) re-render on Enter, so focus inside it again counts as still in the field
  await evalValue(cmd, MARK_EDITOR);
  try {
    if (p.clear) {
      // Select what's in the field first so the text replaces it (Cmd/Ctrl+A, with the editing command spelled out)
      const sel = selectAllEvent();
      await input('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...sel, commands: ['selectAll'] }, 'type');
      await input('Input.dispatchKeyEvent', { type: 'keyUp', ...sel }, 'type');
    }
    await evalValue(cmd, INPUT_COUNTER);
    // Let a hidden app run what it queued for the next frame before the first keystroke
    if (hidden) await pumpFrames(cmd, 1);
    // One keystroke per character, as a real keyboard sends: editors that act on keydown (Sheets) ignore bare
    // text insertion
    const chars = [...p.text];
    for (const [i, ch] of chars.entries()) {
      try {
        await typeChar(input, ch);
      } catch (e) {
        // Still a TimeoutError (the stuck session is dropped), now saying how far typing got
        if (isTimeout(e)) throw new TimeoutError(`${e.message}; ${i} of ${chars.length} characters were typed before it`);
        throw e;
      }
      // Enter commits a line (a cell in Sheets); on a hidden tab give the app frames to finish before the next
      if (ch === '\n' && hidden) await pumpFrames(cmd, 1);
      // Enter can submit a form and drop focus; then the rest would land on the page as shortcuts, so stop
      if (ch === '\n' && i < chars.length - 1 && !(await backInField(cmd, hidden))) {
        const typed = JSON.stringify(chars.slice(0, i + 1).join(''));
        return {
          error: `type: focus left the field after typing ${typed} (Enter may have submitted a form); stopped, since ${SHORTCUT_RISK}`,
        };
      }
    }
    const mode = hidden ? { mode: 'cdp (tab hidden)' } : {};
    if (/[^\n]/.test(p.text) && (await evalValue(cmd, INPUT_COUNT)) === 0) return settled(tabId, p, { ...mode, warning: NO_INPUT_WARNING });
    return settled(tabId, p, mode);
  } finally {
    // Every way out, errors included: the editor mark must not stay on the page (short: the tab may be stuck)
    await cmd('Runtime.evaluate', { expression: CLEAR_EDITOR_MARK }, HIDDEN_KEY_TIMEOUT_MS).catch(() => {});
  }
}

// One character as a real keyboard sends it; characters with no key (emoji, accents) are inserted as text
async function typeChar(input, ch) {
  const k = charEvent(ch);
  if (!k) return input('Input.insertText', { text: ch }, 'type');
  await input('Input.dispatchKeyEvent', { type: 'keyDown', ...k.ev, text: k.text, unmodifiedText: k.text }, 'type');
  await input('Input.dispatchKeyEvent', { type: 'keyUp', ...k.ev }, 'type');
}

// After an Enter: focus is (back) in the field typing started in, or another editable one. Rich editors re-render
// and refocus a moment later, so this waits a little
async function backInField(cmd, hidden) {
  for (let i = 0; i < 6; i++) {
    if (await evalValue(cmd, IN_EDITOR)) return true;
    if (hidden) await pumpFrames(cmd, 1);
    await sleep(100);
  }
  return false;
}

// p.key was checked by badKey before anything was sent
async function pressKey(tabId, p, hidden, input) {
  const { base, extra } = keyEvent(p.key);
  await input('Input.dispatchKeyEvent', { type: extra.text ? 'keyDown' : 'rawKeyDown', ...base, ...extra }, `key ${p.key}`);
  await input('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, `key ${p.key}`);
  return settled(tabId, p, hidden ? { mode: 'cdp (tab hidden)' } : {});
}

// Reload through CDP. A beforeunload "Reload site?" prompt is accepted, the one this reload raises and one left
// open by an earlier location.reload(): the caller asked for the reload. Other dialogs are left to action=dialog
async function reloadTab(tabId, p) {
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

// Keep a hidden tab painting for ms (max 15s): its page thinks it's focused and gets frames all along, so a
// multi-step flow that runs across frames and timers (an image editor, an upload pipeline) can finish.
// method: 'screencast' (the browser streams frames; each is acknowledged; visible mode's own stream when that is
// on) or 'pump' (a tiny capture every ~50ms)
async function paintFor(tabId, p) {
  const ms = clampNumber(Number(p.ms) || PAINT_MS, PAINT_MIN_MS, PAINT_MAX_MS, PAINT_MS);
  return withDebugger(tabId, async cmd => {
    await cmd('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    if (p.method === 'pump') {
      const end = Date.now() + ms;
      let frames = 0;
      while (Date.now() < end) {
        await pumpFrames(cmd, 1);
        frames++;
        await sleep(50);
      }
      return { ok: true, method: 'pump', ms, frames };
    }
    const r = await paintWhile(tabId, () => sleep(ms), { strict: true });
    return { ok: true, method: r.method, ms, frames: r.frames };
  });
}

// Answer the tab's open dialog: false when Chrome says none is showing (its close event was missed). The stale
// record is dropped then, or every later call on the tab would keep failing with "showing a dialog"
async function answerDialog(tabId, cmd, params) {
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
async function handleDialog(tabId, p) {
  return withDebugger(tabId, async cmd => {
    const d = getDialog(tabId);
    if (!d) return { error: 'no dialog is open in this tab (or it opened before browser-manage attached to it)' };
    if (!(await answerDialog(tabId, cmd, { accept: p.accept !== false, ...(p.text != null ? { promptText: String(p.text) } : {}) }))) {
      return { ok: true, dialog: d, alreadyClosed: true, note: 'the dialog had already closed; the tab is usable again' };
    }
    return { ok: true, dialog: d, accepted: p.accept !== false };
  }, { allowDialog: true });
}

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

async function activateTab(tabId, p, ctx) {
  const blocked = focusBlocked(p, ctx, 'activate');
  if (blocked) return blocked;
  const t = await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(t.windowId, { focused: true });
  return { ok: true };
}

async function navigateTab(tabId, p) {
  if (!/^https?:\/\//.test(p.url || '')) return { error: 'navigate needs an http(s) url' };
  await chrome.tabs.update(tabId, { url: p.url });
  return afterNavigation(tabId, p);
}

// chrome.tabs.goBack/goForward act like the browser's back button, which skips entries the user never interacted
// with (Chrome's history intervention): on a tab only an agent has driven, they say "Cannot find a next page in
// history" although the page has history. The page's own history.go doesn't skip them
async function goHistory(tabId, p) {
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

// browser_action's sub-actions, each with all of its traits:
// - input: real mouse/keyboard input (inputAction: CDP input events, or the DOM fallback); the others have their run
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
const isInput = trait('input'), isNavigation = trait('navigation'), isReported = trait('reported');

export async function doAction(tabId, p, ctx) {
  if (typeof tabId !== 'number') return { error: 'tabId (number) required' };
  const bad = badNumbers(p) || badKey(p);
  if (bad) return { error: bad };
  if (p.ref != null) {
    const selector = refSelector(p.ref);
    if (!selector) return { error: `bad ref: ${p.ref}` };
    p = { ...p, selector };
  }
  if (!isReported(p.action)) return runAction(tabId, p, ctx);
  return reported(tabId, p, () => runAction(tabId, p, ctx));
}

async function runAction(tabId, p, ctx) {
  if (p.action === 'click' && p.selector == null && p.x == null) return clickByText(tabId, p);
  const sub = SUB_ACTIONS[p.action];
  if (!sub || sub.input) return inputAction(tabId, p);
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
    return `${what} done, but it opened a ${dialog.type} dialog ("${String(dialog.message || '').slice(0, 120)}") that blocks the page, `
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

// A click, key, dialog answer or upload that started a navigation: out with that load waited for the way navigate
// waits, until deadline (its ready, settle and paint keys; its warning added to out's)
async function followNavigation(tabId, p, out, deadline) {
  const { ok, url, warning, ...loaded } = await afterNavigation(tabId, { ...p, timeoutMs: deadline - Date.now() });
  return { ...out, ...loaded, ...(warning ? { warning: out.warning ? `${out.warning}; ${warning}` : warning } : {}) };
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
    { target: targetSelector(p) ?? null, actionKeys: false, pause: 400 });
}

// click text=...: mark the element with an attribute of this call's own, click it through the selector path, then
// remove the mark (not awaited: the click may have started a navigation, and the answer doesn't depend on it)
async function clickByText(tabId, p) {
  // Without a target the click would go to document.activeElement (<body>) and report ok for nothing
  if (typeof p.text !== 'string' || !p.text.trim()) return { error: 'click needs a target: selector, ref, text or x/y' };
  const mark = `data-bm-text-${crypto.randomUUID().slice(0, 8)}`;
  let m;
  try {
    m = await inPage(tabId, markByText, [p.text, mark]);
  } catch (e) {
    return { error: e.message };
  }
  if (!m || m.error) return { error: m?.error || `no element with text "${p.text}"` };
  try {
    return await inputAction(tabId, { ...p, selector: m.selector, textMatches: m.matches, byText: true });
  } finally {
    inPage(tabId, unmarkText, [mark]).catch(() => {});
  }
}

// click/type/key/scroll: real CDP input, or the DOM fallback where the debugger is refused or missing
async function inputAction(tabId, p) {
  let refused;
  try {
    return await withDebugger(tabId, cmd => cdpAction(tabId, p, cmd));
  } catch (e) {
    if (!isDebuggerUnavailable(e)) return { error: e.message };
    refused = e;
  }
  // Debugger refused by another extension's frame, or none in this browser: DOM fallback through chrome.scripting
  if (!isInput(p.action)) return debuggerRefusal(p.action, refused);
  const mode = `dom-fallback (${unavailableReason(refused)})`;
  try {
    return await domResult(tabId, p, await inPage(tabId, domAction, [p]), mode);
  } catch (e) {
    return { error: e.message };
  }
}
