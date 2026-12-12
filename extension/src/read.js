// --- Page reading (read_page / find / page text), wait_for and file upload ---
// Reading runs through chrome.scripting in the isolated world: no debugger needed, so it works on hidden
// tabs, on tabs where another extension's frame blocks the debugger, and never flashes the infobar.
import { withDebugger, inPage, isDebuggerUnavailable, unavailableReason } from './cdp.js';
import { snapshotPage, pageText, waitProbe, uploadTarget, describeUploadTarget, setInputFiles } from './page.js';
import { needsFrames, pumpOnce } from './observe.js';
import { sleep, clampNumber, isTimeout, CDP_TIMEOUT_MS } from './util.js';

const WAIT_POLL_MS = 200;
const WAIT_MAX_MS = 60000;
// The isolated runner's empty answer: the page couldn't be scripted
const NOT_SCRIPTABLE = 'page returned nothing (not scriptable: browser/extension page?)';

// read_page refs are data-bm-ref attributes; accept "ref_12", "12" or 12
export function refSelector(ref) {
  const n = String(ref).replace(/\D/g, '');
  return n ? `[data-bm-ref="${n}"]` : null;
}

// The selector a call targets: its ref's, else its own selector (null for a ref without digits)
export const targetSelector = p => (p.ref != null ? refSelector(p.ref) : p.selector);
// What the agent hears when that target isn't on the page
export const notFound = p => (p.ref != null ? `ref ${p.ref} not found (page changed? read the page again)`
  : p.byText ? `the element with text "${p.text}" disappeared before the click (the page changed); try again`
    : `selector not found: ${p.selector}`);

const isolated = (tabId, func, args) => inPage(tabId, func, args, CDP_TIMEOUT_MS, 'ISOLATED');

export async function readPage(tabId, p = {}) {
  if (typeof tabId !== 'number') return { error: 'tabId (number) required' };
  const filter = p.filter === 'all' ? 'all' : 'interactive';
  const r = await isolated(tabId, snapshotPage, [{ mode: 'tree', filter, maxChars: p.maxChars || 30000, ref: p.ref ?? null }]);
  return r ?? { error: NOT_SCRIPTABLE };
}

export async function findInPage(tabId, query) {
  if (typeof tabId !== 'number' || !query) return { error: 'tabId (number) and query required' };
  const r = await isolated(tabId, snapshotPage, [{ mode: 'find', query }]);
  return r ?? { error: NOT_SCRIPTABLE };
}

const PAGE_TEXT_MAX_CHARS = 8000;
// A fixed 8s timed out on big pages; the caller can give up to a minute
const PAGE_TEXT_TIMEOUT_MS = 15000;

// get_page_text: p.selector or p.ref scopes it, p.offset/p.maxChars page through it (100..100000 chars at a time)
export async function getPageText(tabId, p = {}) {
  if (typeof tabId !== 'number') return { error: 'tabId (number) required' };
  const selector = targetSelector(p);
  if (p.ref != null && !selector) return { error: `bad ref: ${p.ref}` };
  const maxChars = Math.round(clampNumber(p.maxChars, 100, 100000, PAGE_TEXT_MAX_CHARS));
  const offset = Math.round(clampNumber(p.offset, 0, Number.MAX_SAFE_INTEGER, 0));
  const timeoutMs = clampNumber(p.timeoutMs, 1000, 60000, PAGE_TEXT_TIMEOUT_MS);
  let r;
  try {
    const scope = p.ref != null ? ` (ref ${p.ref})` : ' (selector)';
    r = await inPage(tabId, pageText, [{ selector, scope, offset, maxChars }], timeoutMs, 'ISOLATED');
  } catch (e) {
    if (!isTimeout(e)) throw e;
    return {
      error: `reading the page text timed out after ${timeoutMs}ms (a big or busy page); `
        + 'pass selector for a smaller part of it, or a larger timeout_ms',
    };
  }
  if (r?.notFound) {
    const why = `selector not found: ${selector} (the page has ${r.pageChars} chars without a selector)`;
    return { error: p.ref != null ? notFound(p) : why };
  }
  return r ?? { error: NOT_SCRIPTABLE };
}

// Polls from here rather than in-page: hidden tabs throttle page timers (down to once a minute),
// and a navigation mid-wait would kill an in-page loop. A hidden tab gets one pumped frame per poll (p.paint, default
// on; painted says whether any was made): content that renders on the next frame or when seen (lazy lists) never
// appears in a tab without frames
export async function waitFor(tabId, p = {}) {
  if (typeof tabId !== 'number') return { error: 'tabId (number) required' };
  const selector = targetSelector(p);
  const { text, urlContains } = p;
  if (!selector && !text && !urlContains) return { error: 'wait_for needs selector, ref, text or url_contains' };
  const gone = !!p.gone;
  // A timeout that isn't a number (NaN would never be reached, so the poll ran forever) gets the default
  const timeout = clampNumber(p.timeoutMs, 0, WAIT_MAX_MS, 10000);
  const want = [selector && `selector ${selector}`, text && `text "${text}"`, urlContains && `url containing "${urlContains}"`]
    .filter(Boolean).join(' and ');
  const t0 = Date.now();
  const pump = p.paint !== false && await needsFrames(tabId).catch(() => false);
  // lastError: why the latest poll failed (null once one went through)
  let last = {}, lastError = null, painted = false, pumpFailures = 0;
  for (;;) {
    try {
      const url = (await chrome.tabs.get(tabId)).url || '';
      const probe = selector || text ? await isolated(tabId, waitProbe, [{ selector, text }]) : {};
      if (probe?.error) return { error: probe.error };
      last = { ...(probe || {}), ...(urlContains ? { url: url.includes(urlContains) } : {}) };
      lastError = null;
      // url is never inverted by `gone`: it's a "navigated there" condition
      const ok = (!selector || last.selector === !gone) && (!text || last.text === !gone) && (!urlContains || last.url);
      if (ok) return { ok: true, matched: `${gone ? 'gone: ' : ''}${want}`, elapsedMs: Date.now() - t0, url, painted };
    } catch (e) {
      if (/No tab with id/.test(e.message)) return { error: e.message };
      // page mid-navigation (frame gone / not yet scriptable): keep polling, but keep the reason: a page that never
      // takes scripts (an error page) fails every poll, and the timeout must say so rather than "not found"
      lastError = e.message;
    }
    if (Date.now() - t0 >= timeout) {
      // Nothing was checked at all: the reason, not just the timeout
      const unchecked = lastError && !Object.keys(last).length ? `; the page could not be checked: ${lastError}` : '';
      return {
        error: `timed out after ${timeout}ms waiting for ${gone ? 'gone: ' : ''}${want}${unchecked}`,
        last, elapsedMs: Date.now() - t0, painted,
        ...(lastError ? { lastError } : {}),
      };
    }
    // Three pumps in a row that failed (the debugger is refused here): stop asking
    if (pump && pumpFailures < 3) {
      if (await pumpOnce(tabId)) { painted = true; pumpFailures = 0; } else pumpFailures++;
    }
    await sleep(WAIT_POLL_MS);
  }
}

// Debugger path: DOM.setFileInputFiles with real paths (any size, fires input + change).
// Fallback when another extension's frame blocks the debugger (or there is none): p.files = [{name, type, b64}]
// sent by the server
export async function uploadFiles(tabId, p = {}) {
  if (typeof tabId !== 'number') return { error: 'tabId (number) required' };
  const selector = targetSelector(p);
  if (!selector) return { error: 'upload needs ref or selector of the file input' };
  if (!Array.isArray(p.paths) || !p.paths.length) return { error: 'paths required' };
  let reason;
  try {
    return await withDebugger(tabId, async (cmd) => {
      const r = await cmd('Runtime.evaluate', { expression: `(${uploadTarget})(${JSON.stringify(selector)})`, returnByValue: false });
      // A page error has no node to set files on: its own message, not CDP's "Object id doesn't reference a Node"
      if (r.exceptionDetails) {
        const x = r.exceptionDetails;
        // The thrown object stays in the page's object table until released, like the input below
        for (const objectId of new Set([r.result?.objectId, x.exception?.objectId])) {
          if (objectId) cmd('Runtime.releaseObject', { objectId }).catch(() => {});
        }
        return { error: `page script failed: ${(x.exception?.description || x.text || 'unknown error').split('\n')[0]}` };
      }
      if (r.result.type === 'string') return { error: r.result.value };
      let which = {};
      try {
        await cmd('DOM.setFileInputFiles', { files: p.paths, objectId: r.result.objectId });
        // Name the input the files went into: with several matching inputs, a wrong pick shows up here, not later
        const described = await cmd('Runtime.callFunctionOn', {
          objectId: r.result.objectId, functionDeclaration: String(describeUploadTarget), arguments: [{ value: selector }],
          returnByValue: true,
        });
        which = described.result.value || {};
      } finally {
        cmd('Runtime.releaseObject', { objectId: r.result.objectId }).catch(() => {});
      }
      return { ok: true, uploaded: p.paths.length, mode: 'debugger', ...which };
    });
  } catch (e) {
    if (!isDebuggerUnavailable(e)) return { error: e.message };
    reason = unavailableReason(e);
  }
  if (!Array.isArray(p.files) || !p.files.length) {
    return { error: `${reason[0].toUpperCase()}${reason.slice(1)}, and the files are too large for the in-page fallback (700KB total)` };
  }
  const r = await inPage(tabId, setInputFiles, [selector, p.files]);
  // No answer at all is a failure too: { error: undefined } would read as success
  return r === 'ok' ? { ok: true, uploaded: p.files.length, mode: `in-page (${reason})` } : { error: r || NOT_SCRIPTABLE };
}
