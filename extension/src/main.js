// Service worker entry: native port, one action registry shared by the native host and the popup, alarms
import { focusBlocked, isBrowserPage } from './util.js';
import { doAction } from './actions.js';
import { screenshotTab } from './capture.js';
import { runScript, getScriptInfo } from './script.js';
import {
  getTabs, getTabsWithMemory, getTabMemoryViaDebugger, closeTabs, openTabs, createGroup, addToGroup,
  previewChanges, applyChanges, getPendingChanges, setPendingChanges, ensureLoaded,
} from './tabs.js';
import {
  getTabTracking, getTabActivity, getStaleTabs, getDecisionLog, getDomainStats, recordCleanupResult, runCheckpoint,
} from './tracking.js';
import { debugCapture, readConsole, readNetwork } from './debug.js';
import { readPage, findInPage, getPageText, waitFor, uploadFiles } from './read.js';
import { setViewport } from './viewport.js';

const NATIVE_HOST = 'com.tabmanager.host';
let port = null;
let reconnectTimer = null;

// handler(payload, ctx): ctx.source is 'native' (an agent via the host) or 'popup' (a human, via an
// extension page); ctx.sender is the runtime sender for popup calls
export const ACTIONS = {
  // native + popup
  ping: () => 'pong',
  getTabs: () => getTabs(),
  getTabsWithMemory: () => getTabsWithMemory(),
  // getTabMetrics, previewChanges and updatePendingChanges have no caller in the popup or the MCP server any more;
  // kept for older callers (registry.test locks them in)
  getTabMetrics: p => getTabMemoryViaDebugger(p.tabId, true),
  closeTabs: p => closeTabs(p.tabIds),
  action: (p, ctx) => doAction(p.tabId, p, ctx),
  screenshot: p => screenshotTab(p.tabId, p),
  runScript: p => runScript(p.tabId, p.code, p.timeoutMs, !!p.full), // full: no result cap (out_path)
  getScriptInfo: () => getScriptInfo(),
  openTabs: (p, ctx) => (p.active && focusBlocked(p, ctx, 'open_tabs active=true')) || openTabs(p.urls, p.active),
  createGroup: p => createGroup(p.name, p.color, p.tabIds),
  addToGroup: p => addToGroup(p.groupId, p.tabIds),
  previewChanges: p => previewChanges(p),
  applyChanges: () => applyChanges(),
  getTabActivity: () => getTabActivity(),
  getStaleTabs: p => getStaleTabs(p.thresholdHours || 2),
  getDecisionLog: async () => ({ data: await getDecisionLog() }),
  getDomainStats: async () => ({ data: await getDomainStats() }),
  getTabTracking: () => ({ data: getTabTracking() }),
  recordCleanupResult: p => recordCleanupResult(p.kept || [], p.closed || []),
  // The reply is sent as soon as this resolves; the reload fires after, so the caller still gets an ack
  // (the port then dies with the worker and the host exits on EOF)
  reloadExtension: () => {
    setTimeout(() => chrome.runtime.reload(), 200);
    return { reloading: true };
  },
  // page reading, wait_for, upload
  readPage: p => readPage(p.tabId, p),
  findInPage: p => findInPage(p.tabId, p.query),
  getPageText: p => getPageText(p.tabId, p.maxChars),
  waitFor: p => waitFor(p.tabId, p),
  uploadFiles: p => uploadFiles(p.tabId, p),
  // console/network capture
  debugCapture: p => debugCapture(p.tabId, p),
  readConsole: p => readConsole(p.tabId, p),
  readNetwork: p => readNetwork(p.tabId, p),
  // viewport / device emulation
  setViewport: p => setViewport(p.tabId, p),

  // popup / extension pages
  getPendingChanges: () => getPendingChanges(),
  // Popup: name this profile; the host puts it in the registry so --profile=<name> finds it
  setProfileName: async p => {
    const name = String(p.name || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24);
    await chrome.storage.local.set({ profileName: name || null });
    if (port) port.postMessage({ action: 'rename', payload: { name: name || null } });
    return { ok: true, name: name || null };
  },
  updatePendingChanges: p => { setPendingChanges(p.changes); return { ok: true }; },
};

// Actions that work inside the page; on a browser page they'd only hit the browser's refusal (or hang)
const IN_PAGE = new Set(['screenshot', 'action', 'runScript', 'readPage', 'findInPage', 'getPageText', 'waitFor', 'uploadFiles',
  'debugCapture', 'readConsole', 'readNetwork', 'setViewport']);
const TAB_LEVEL_ACTIONS = new Set(['navigate', 'back', 'forward', 'activate', 'reload', 'dialog', 'paint']);

// An action that works inside a tab's page (browser_action's tab-level ones, like navigate, don't)
const inPageCall = (action, p) => IN_PAGE.has(action) && typeof p.tabId === 'number' && !(action === 'action' && TAB_LEVEL_ACTIONS.has(p.action));

async function browserPageError(action, payload) {
  if (!inPageCall(action, payload)) return null;
  const tab = await chrome.tabs.get(payload.tabId).catch(() => null);
  const url = tab && (tab.url || tab.pendingUrl);
  if (!isBrowserPage(url)) return null;
  return { error: `${url.slice(0, 80)} is a browser page: browsers let no extension read, screenshot or click their own pages (settings, new tab, web store). Ask the user to do it there, set it by browser policy, or navigate the tab elsewhere.`, browserPage: true };
}

export async function dispatch(action, payload = {}, ctx = { source: 'native' }) {
  const handler = ACTIONS[action];
  if (!handler) return { error: `Unknown action: ${action}` };
  try {
    const blocked = await browserPageError(action, payload);
    if (blocked) return blocked;
    const loaded = inPageCall(action, payload) ? await ensureLoaded(payload.tabId) : null;
    const out = await handler(payload, ctx);
    return loaded && out && typeof out === 'object' && !Array.isArray(out) ? { ...out, loaded } : out;
  } catch (err) {
    return { error: err.message };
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
    const { action, id, payload } = message;
    // The action only: payloads carry whole scripts and base64 files
    console.log('Received from native:', action);
    const result = await dispatch(action, payload || {}, { source: 'native' });
    // Back to the host that asked; it may have gone meanwhile
    try { p.postMessage({ id, result }); } catch (e) { console.warn(`reply to ${action} dropped:`, e?.message); }
  });

  p.onDisconnect.addListener(() => {
    console.log('Native host disconnected:', chrome.runtime.lastError?.message);
    if (port === p) port = null;
    scheduleReconnect(2000);
  });
}

// Messages from the popup and other extension pages. Unknown actions get no reply; a failing handler replies
// { error } like dispatch does, so the popup can tell a failure from an empty result
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = ACTIONS[message?.action];
  if (!handler) return;
  const { action, ...payload } = message;
  Promise.resolve()
    .then(() => handler(payload, { source: 'popup', sender }))
    .then(sendResponse, e => sendResponse({ error: e?.message || String(e) }));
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
  if (alarm.name === 'checkpoint') await runCheckpoint();
});

// Connect on startup
connectNative();
console.log('Tab Manager extension loaded');
