// Service worker entry: native port, one action registry shared by the native host and the popup, alarms
import { focusBlocked, isBrowserPage } from './util.js';
import { isDebuggerUnavailable, debuggerRefusal } from './cdp.js';
import { doAction, isTabLevel, uploadReported } from './actions.js';
import { screenshotTab } from './capture.js';
import { runScript, getScriptInfo } from './script.js';
import {
  getTabs, getTabsWithMemory, getTabMemoryViaDebugger, closeTabs, openTabs, createGroup, addToGroup, ensureLoaded,
} from './tabs.js';
import {
  getTabTracking, getTabActivity, getStaleTabs, getDecisionLog, getDomainStats, recordCleanupResult, runCheckpoint,
} from './tracking.js';
import { debugCapture, readConsole, readNetwork } from './debug.js';
import { readPage, findInPage, getPageText, waitFor } from './read.js';
import { setViewport } from './viewport.js';
import { tabHandle, resolveTab, addHandles } from './handles.js';
import { download } from './download.js';

const NATIVE_HOST = 'com.tabmanager.host';
let port = null;
let reconnectTimer = null;
// A host that is missing or keeps exiting would be spawned every 2s: back off up to 30s, back to 2s once one answers
const RECONNECT_MIN_MS = 2000, RECONNECT_MAX_MS = 30000;
let reconnectDelay = RECONNECT_MIN_MS;

// Every action is { inPage, run }, plus keys where run passes the payload on whole. run(payload, ctx): ctx.source is
// 'native' (an agent via the host) or 'popup' (a human, via an extension page); ctx.sender is the runtime sender for
// popup calls. inPage: the action works inside the tab's page (page scripts or the debugger), so dispatch first
// refuses a browser page (it would only hit the browser's refusal, or hang) and loads a never-loaded or discarded tab
// (ensureLoaded); true, false, or a function of the payload. Every entry declares it (registry.test checks).
// keys: every payload key the handler reads, for a handler that hands the payload on (`p` rather than `p.<key>`):
// mcp-server/tests/test_contract.py checks each key Python sends against them (and against the p.<key> reads of the
// other handlers), so a misspelt key fails a test instead of being dropped silently. Literal strings only (it parses
// them)
// One message to the native host carries at most 64 MiB (Chrome's limit; host.py refuses bigger frames too). A bigger
// reply was dropped and the caller waited out its whole timeout as if the tab hung: answer with what went wrong instead
export const NATIVE_REPLY_MAX = 64 * 1024 * 1024 - 64 * 1024;
export function sizedReply(id, result, max = NATIVE_REPLY_MAX) {
  let size;
  try {
    size = new Blob([JSON.stringify({ id, result })]).size;
  } catch (e) {
    // A BigInt or a cycle (TypeError) is not JSON at all, whatever its size; only a RangeError means too big to encode
    if (!(e instanceof RangeError)) return { id, result: { error: `the answer can't be encoded as JSON (${e?.message ?? e}): return plain data` } };
    size = Infinity;
  }
  if (size <= max) return { id, result };
  const what = size === Infinity ? 'too big to encode' : `${Math.round(size / 1048576)} MB`;
  const error = `the answer is ${what}, over the 64 MB one native message can carry: narrow it (a smaller selection or filter) or split it`;
  return { id, result: { error } };
}

export const ACTIONS = {
  // native + popup
  ping: { inPage: false, run: () => 'pong' },
  // rows carry the name of the tab's handle (browser_tab), or null
  getTabs: { inPage: false, run: async () => addHandles(await getTabs()) },
  // Attaches to tabs itself, skipping browser pages and never-loaded tabs
  getTabsWithMemory: { inPage: false, run: () => getTabsWithMemory() },
  // getTabMetrics has no caller in the popup or the MCP server any more; kept for older callers (registry.test locks it in)
  getTabMetrics: { inPage: true, run: p => getTabMemoryViaDebugger(p.tabId, true) },
  closeTabs: { inPage: false, run: p => closeTabs(p.tabIds) },
  // browser_action: in the page, except its tab-level sub-actions (navigate, back, forward, activate)
  action: {
    inPage: p => !isTabLevel(p.action),
    keys: ['tabId', 'action', 'x', 'y', 'selector', 'ref', 'text', 'clear', 'key', 'url', 'deltaX', 'deltaY', 'double', 'button',
      'real', 'hard', 'accept', 'ms', 'method', 'wait', 'allowFocus',
      'timeoutMs', 'paint', 'report', 'waitUntil', 'expectText', 'expectSelector', 'expectUrl', 'expectGone'],
    run: (p, ctx) => doAction(p.tabId, p, ctx),
  },
  screenshot: {
    inPage: true,
    keys: ['tabId', 'fullPage', 'format', 'quality', 'selector', 'ref', 'clip', 'tileY'],
    run: p => screenshotTab(p.tabId, p),
  },
  runScript: { inPage: true, run: p => runScript(p.tabId, p.code, p.timeoutMs, !!p.full) }, // full: no result cap (out_path)
  getScriptInfo: { inPage: false, run: () => getScriptInfo() },
  openTabs: {
    inPage: false,
    keys: ['urls', 'active', 'allowFocus', 'waitUntil', 'timeoutMs'],
    run: (p, ctx) => (p.active && focusBlocked(p, ctx, 'open_tabs active=true'))
      || openTabs(p.urls, p.active, { waitUntil: p.waitUntil, timeoutMs: p.timeoutMs }),
  },
  createGroup: { inPage: false, run: p => createGroup(p.name, p.color, p.tabIds) },
  addToGroup: { inPage: false, run: p => addToGroup(p.groupId, p.tabIds) },
  getTabActivity: { inPage: false, run: async () => getTabActivity(await getTabs()) },
  getStaleTabs: { inPage: false, run: async p => getStaleTabs(await getTabs(), p.thresholdHours || 2) },
  getDecisionLog: { inPage: false, run: async () => ({ data: await getDecisionLog() }) },
  getDomainStats: { inPage: false, run: async () => ({ data: await getDomainStats() }) },
  getTabTracking: { inPage: false, run: () => ({ data: getTabTracking() }) },
  recordCleanupResult: { inPage: false, run: p => recordCleanupResult(p.kept || [], p.closed || []) },
  // The reply is sent as soon as this resolves; the reload fires after, so the caller still gets an ack
  // (the port then dies with the worker and the host exits on EOF)
  reloadExtension: {
    inPage: false,
    run: () => {
      setTimeout(() => chrome.runtime.reload(), 200);
      return { reloading: true };
    },
  },
  // page reading, wait_for, upload
  readPage: { inPage: true, keys: ['tabId', 'filter', 'maxChars', 'ref'], run: p => readPage(p.tabId, p) },
  findInPage: { inPage: true, run: p => findInPage(p.tabId, p.query) },
  getPageText: {
    inPage: true,
    keys: ['tabId', 'selector', 'ref', 'offset', 'maxChars', 'timeoutMs'],
    run: p => getPageText(p.tabId, p),
  },
  // url_contains alone reads only the tab's URL: a discarded tab isn't reloaded for it
  waitFor: {
    inPage: p => !!(p.selector || p.ref || p.text),
    keys: ['tabId', 'selector', 'ref', 'text', 'urlContains', 'gone', 'timeoutMs', 'paint'],
    run: p => waitFor(p.tabId, p),
  },
  // with browser_action's change report and expect_* (actions.js)
  uploadFiles: {
    inPage: true,
    keys: ['tabId', 'selector', 'ref', 'paths', 'files',
      'timeoutMs', 'paint', 'report', 'waitUntil', 'expectText', 'expectSelector', 'expectUrl', 'expectGone'],
    run: p => uploadReported(p.tabId, p),
  },
  // console/network capture
  // Only start works in the page: status and stop read the extension's own state, so a discarded tab stays as it is
  debugCapture: { inPage: p => p.mode === 'start', keys: ['tabId', 'mode', 'reload', 'durationMs'], run: p => debugCapture(p.tabId, p) },
  readConsole: {
    inPage: true,
    keys: ['tabId', 'pattern', 'onlyErrors', 'limit', 'clear', 'pageOnly'],
    run: p => readConsole(p.tabId, p),
  },
  readNetwork: {
    inPage: true,
    keys: ['tabId', 'urlPattern', 'onlyFailed', 'limit', 'clear', 'requestId', 'full'],
    run: p => readNetwork(p.tabId, p),
  },
  // viewport / device emulation
  setViewport: {
    inPage: true,
    keys: ['tabId', 'width', 'height', 'dpr', 'mobile', 'reset'],
    run: p => setViewport(p.tabId, p),
  },
  // named tab handles (handles.js): browser_tab, and a name in another tool's tab_id
  tabHandle: {
    inPage: false,
    keys: ['op', 'name', 'url', 'match', 'group', 'color', 'tabId', 'open', 'waitUntil', 'timeoutMs', 'paint'],
    run: p => tabHandle(p),
  },
  resolveTab: { inPage: false, keys: ['name'], run: p => resolveTab(p) },
  // fetch with the page's session (download.js); the server writes the file
  download: { inPage: true, keys: ['tabId', 'url', 'selector', 'ref', 'text', 'timeoutMs'], run: p => download(p.tabId, p) },

  // popup / extension pages
  // Popup: name this profile; the host puts it in the registry so --profile=<name> finds it
  setProfileName: {
    inPage: false,
    run: async p => {
      const name = String(p.name || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24);
      await chrome.storage.local.set({ profileName: name || null });
      if (port) port.postMessage({ action: 'rename', payload: { name: name || null } });
      return { ok: true, name: name || null };
    },
  },
};

// A call that works inside a tab's page, from its action's inPage trait
function inPageCall(action, p) {
  const inPage = ACTIONS[action]?.inPage;
  return typeof p.tabId === 'number' && (typeof inPage === 'function' ? !!inPage(p) : inPage === true);
}

async function browserPageError(action, payload) {
  if (!inPageCall(action, payload)) return null;
  const tab = await chrome.tabs.get(payload.tabId).catch(() => null);
  const url = tab && (tab.url || tab.pendingUrl);
  if (!isBrowserPage(url)) return null;
  return {
    error: `${url.slice(0, 80)} is a browser page: browsers let no extension read, screenshot or click their own pages `
      + '(settings, new tab, web store). Ask the user to do it there, set it by browser policy, or navigate the tab elsewhere.',
    browserPage: true,
  };
}

// Chrome's "No tab with id: N." means the tab closed, or the id is from before a browser restart (ids are renumbered
// then): say so, and how to find the tab again, instead of the bare message
function goneTab(message) {
  const m = /No tab with id: (\d+)/.exec(message || '');
  return m && {
    error: `tab ${m[1]} no longer exists (closed, or the browser restarted and renumbered its tabs). Find it: `
      + 'browser_get_tabs_ext url_contains=<part of its URL>, or name it so it survives restarts: browser_tab name=<name> url=<URL>',
    gone: true,
  };
}

export async function dispatch(action, payload = {}, ctx = { source: 'native' }) {
  const entry = ACTIONS[action];
  if (!entry) return { error: `Unknown action: ${action}` };
  try {
    const blocked = await browserPageError(action, payload);
    if (blocked) return blocked;
    const loaded = inPageCall(action, payload) ? await ensureLoaded(payload.tabId) : null;
    const out = await entry.run(payload, ctx);
    const isObject = out && typeof out === 'object' && !Array.isArray(out);
    // Handlers that catch and answer { error: e.message } get the same gone-tab answer as ones that throw
    const gone = isObject && typeof out.error === 'string' && goneTab(out.error);
    if (gone) return { ...out, ...gone };
    return loaded && isObject ? { ...out, loaded } : out;
  } catch (err) {
    // No debugger in this browser, or another extension's frame blocks it: one answer (with unsupported: true where
    // there is none) for every action that needs it, also those without a debugger-free fallback of their own
    if (isDebuggerUnavailable(err)) return debuggerRefusal(action, err);
    // Not always an Error (a thrown string, undefined): reading .message off it must not make dispatch reject, or
    // the native caller never gets its reply
    const message = err?.message ?? String(err);
    return goneTab(message) || { error: message };
  }
}

// Detect browser type and generate unique profile ID per browser profile
async function getBrowserInfo() {
  const ua = navigator.userAgent;
  let browser = 'chrome';
  if (ua.includes('Edg/')) browser = 'edge';
  // chrome.runtime.id is same across profiles for unpacked extensions, so use a persistent UUID
  const data = await chrome.storage.local.get(['profileId', 'profileName']);
  let profileId = data.profileId;
  if (!profileId) {
    profileId = crypto.randomUUID().slice(0, 8);
    await chrome.storage.local.set({ profileId });
  }
  // name: what the user called this profile in the popup ("work"); MCP callers can pass it as --profile
  return { browser, profile: profileId, name: data.profileName || null };
}

function scheduleReconnect(ms) {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connectNative, ms);
}

// Connect to native host on startup
function connectNative() {
  // One port per worker: the keepalive alarm and a pending reconnect can both get here, and a second port
  // would register a second host for this profile
  if (port) return;
  clearTimeout(reconnectTimer);
  let p;
  try {
    p = chrome.runtime.connectNative(NATIVE_HOST);
  } catch (err) {
    console.error('Failed to connect to native host:', err);
    scheduleReconnect(5000);
    return;
  }
  port = p;
  console.log('Connected to native host');
  // The listeners below use this connection's own port: the global one may already be null or a newer one

  // Identify browser+profile on connect
  getBrowserInfo().then(info => p.postMessage({ action: 'identify', payload: info }))
    .catch(e => console.error('identify failed:', e?.message));

  p.onMessage.addListener(async (message) => {
    reconnectDelay = RECONNECT_MIN_MS;
    const { action, id, payload } = message;
    // The action only: payloads carry whole scripts and base64 files
    console.log('Received from native:', action);
    const result = await dispatch(action, payload || {}, { source: 'native' });
    // Back to the host that asked; it may have gone meanwhile
    try { p.postMessage(sizedReply(id, result)); } catch (e) { console.warn(`reply to ${action} dropped:`, e?.message); }
  });

  p.onDisconnect.addListener(() => {
    console.log('Native host disconnected:', chrome.runtime.lastError?.message);
    if (port === p) port = null;
    scheduleReconnect(reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
  });
}

// Messages from the popup and other extension pages, through the same dispatch as native calls (same guards, a
// failing handler replies { error }, so the popup can tell a failure from an empty result). Unknown actions get no reply
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!ACTIONS[message?.action]) return;
  const { action, ...payload } = message;
  dispatch(action, payload, { source: 'popup', sender }).then(sendResponse);
  return true;
});

// MV3 keepalive: a 20s alarm wakes the worker before its 30s idle suspend (Chrome may round alarm periods up to
// 30s; the open native port keeps the worker alive on its own as well)
chrome.alarms.create('keepalive', { periodInMinutes: 20/60 });
// Periodic checkpoint: tabs still alive = survived signal
chrome.alarms.create('checkpoint', { periodInMinutes: 30 });
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'keepalive') {
    // Reconnect the native port if it dropped (the alarm itself is what keeps the worker awake)
    connectNative();
    return;
  }
  // Logged like the decision flushes: a failed tab query must not be an unhandled rejection
  if (alarm.name === 'checkpoint') await runCheckpoint().catch(e => console.error('checkpoint failed', e));
});

// Connect on startup
connectNative();
console.log('Tab Manager extension loaded');
