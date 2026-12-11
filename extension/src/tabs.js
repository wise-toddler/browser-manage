// --- Tab listing, open/close/group, memory, and the popup's pending-changes preview ---
import { withDebugger, HAS_DEBUGGER, noDebuggerResult, isDebuggerUnavailable, unavailableReason } from './cdp.js';
import { editTabs, isBrowserPage, waitForComplete } from './util.js';
import { markExtensionClosing, unmarkExtensionClosing } from './tracking.js';
import { hogReason } from './shared.js';

// A measured JS heap above this flags the tab as a hog, like a known memory-heavy URL (shared.js) does
const HIGH_MEMORY_MB = 100;

export async function getTabs() {
  const windows = await chrome.windows.getAll({});
  const normalWindowIds = new Set(windows.filter(w => w.type === 'normal').map(w => w.id));

  const tabs = await chrome.tabs.query({});
  const groups = await chrome.tabGroups.query({});

  const groupMap = {};
  for (const g of groups) {
    groupMap[g.id] = { title: g.title, color: g.color };
  }

  return tabs.filter(t => normalWindowIds.has(t.windowId)).map(t => ({
    id: t.id,
    windowId: t.windowId,
    title: t.title,
    // A tab that's still loading its first page has no url yet, only pendingUrl
    url: t.url || t.pendingUrl || '',
    groupId: t.groupId,
    groupInfo: t.groupId !== -1 ? groupMap[t.groupId] : null,
    // Callers must not close or wake these by accident: the tab in front, pinned ones, and unloaded ones
    active: t.active,
    pinned: t.pinned,
    discarded: t.discarded,
    // unloaded: restored at browser start but never loaded (or discarded); loading; complete
    status: t.status,
  }));
}

// A tab the browser restored at startup but never loaded (status 'unloaded', not discarded) has no page yet.
// Attaching the debugger to several of those at once stalled the whole browser for minutes (every profile's
// extension went silent). Load it the way a click on the tab would, one tab at a time, and wait for the page
// (one at a time also means the Nth such tab waits for the ones before it: deliberate, it's what avoids the stall)
let loadQueue = Promise.resolve();
const LOAD_WAIT_MS = 20000;
export async function ensureLoaded(tabId) {
  // A missing tab isn't this function's error to report: the action itself fails on it with a clear message
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || tab.discarded || tab.status !== 'unloaded') return null;
  const run = loadQueue.then(async () => {
    const t = await chrome.tabs.get(tabId);
    if (t.status === 'unloaded' && !t.discarded) await chrome.tabs.reload(tabId);
    return waitForComplete(tabId, LOAD_WAIT_MS);
  });
  loadQueue = run.catch(() => {});
  return (await run)
    ? 'the tab had not loaded since the browser restarted, so it was loaded first'
    : `the tab had not loaded since the browser restarted; it was reloaded but was still loading after ${LOAD_WAIT_MS / 1000}s`;
}

// keep=false: a whole-browser memory scan shouldn't leave every tab attached for the idle window. Rejects when the
// tab can't be measured (debugger refused or missing, DevTools open on it, a timeout): a failure is not 0 MB
export async function getTabMemoryViaDebugger(tabId, returnAllMetrics = false) {
  const result = await withDebugger(tabId, async (cmd) => {
    await cmd('Performance.enable');
    return cmd('Performance.getMetrics');
  }, { keep: false });
  if (returnAllMetrics) return result.metrics;
  // Find JSHeapUsedSize
  const heapMetric = result.metrics.find(m => m.name === 'JSHeapUsedSize');
  const heapMb = heapMetric ? heapMetric.value / (1024 * 1024) : 0;
  return Math.round(heapMb * 10) / 10;
}

// fn over items with at most `limit` running at once; results keep the items' order
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// Debugger attaches at once during a memory scan: a few, not one per tab (100+ attaches at once stall the browser)
const MEMORY_SCAN_CONCURRENCY = 4;

export async function getTabsWithMemory() {
  const tabs = await getTabs();
  // No debugger in this browser: nothing can be measured, so known memory-heavy URLs are all there is
  if (!HAS_DEBUGGER) {
    const listed = tabs.map(t => ({ ...t, memory_mb: null, hog: !!hogReason(t.url), hog_reason: hogReason(t.url) }));
    return { ...noDebuggerResult('Measuring tab memory'), tabs: listed, hog_count: listed.filter(t => t.hog).length };
  }
  let totalMemory = 0, unmeasured = 0;

  // Get memory for each tab via debugger API
  const tabsWithMemory = await mapLimit(tabs, MEMORY_SCAN_CONCURRENCY, async (tab) => {
    // Not measured: browser pages and other extensions' pages refuse the debugger; a discarded tab holds no memory,
    // and attaching would reload it; a restored, never-loaded tab has no page, and attaching to several of those
    // stalled the browser (see ensureLoaded)
    if (tab.discarded || tab.status === 'unloaded' || isBrowserPage(tab.url) || tab.url.startsWith('chrome-extension://')) {
      return { ...tab, memory_mb: 0, hog: false, hog_reason: null };
    }
    const knownHog = hogReason(tab.url);
    let memoryMb;
    try {
      memoryMb = await getTabMemoryViaDebugger(tab.id);
    } catch (e) {
      // Failed (DevTools open on the tab, another extension's frame, a timeout): null with the reason, so it isn't
      // counted, sorted or flagged as a measured 0 MB
      unmeasured++;
      return { ...tab, memory_mb: null, memory_error: isDebuggerUnavailable(e) ? unavailableReason(e) : e.message, hog: !!knownHog, hog_reason: knownHog };
    }
    totalMemory += memoryMb;
    // Flag as hog if URL pattern matches OR actual memory exceeds HIGH_MEMORY_MB
    const high = memoryMb > HIGH_MEMORY_MB;
    return { ...tab, memory_mb: memoryMb, hog: !!knownHog || high, hog_reason: knownHog || (high ? `High memory: ${memoryMb}MB` : null) };
  });

  // Sort by memory descending, unmeasured tabs last
  tabsWithMemory.sort((a, b) => (b.memory_mb ?? -1) - (a.memory_mb ?? -1));
  const hogCount = tabsWithMemory.filter(t => t.hog).length;

  return {
    tabs: tabsWithMemory,
    total_memory_mb: Math.round(totalMemory * 10) / 10,
    total_memory_gb: Math.round(totalMemory / 1024 * 100) / 100,
    hog_count: hogCount,
    ...(unmeasured ? { unmeasured_count: unmeasured } : {}),
  };
}

export async function closeTabs(tabIds) {
  markExtensionClosing(tabIds);
  try {
    await editTabs(() => chrome.tabs.remove(tabIds));
  } catch (e) {
    // Still open: a later close by the user is theirs, not ours
    unmarkExtensionClosing(tabIds);
    throw e;
  }
  return { closed: tabIds.length };
}

// Open URLs in the focused normal window (else any normal one), in the background unless active is set (callers gate focus)
export async function openTabs(urls, active) {
  if (!urls || urls.length === 0) return { error: 'No URLs provided' };
  const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
  const win = windows.find(w => w.focused) || windows[0];
  const tabIds = [], tabs = [];
  for (const url of urls) {
    const tab = await editTabs(() => chrome.tabs.create({ url, active: false, ...(win ? { windowId: win.id } : {}) }));
    tabIds.push(tab.id);
    // The requested URL: a just-created tab's own url is often still empty while it starts loading
    tabs.push({ tabId: tab.id, url, windowId: tab.windowId });
  }
  if (active) await editTabs(() => chrome.tabs.update(tabIds[0], { active: true }));
  return { opened: tabIds.length, tabIds, tabs };
}

export async function createGroup(name, color, tabIds) {
  if (!tabIds || tabIds.length === 0) {
    return { error: 'No tab IDs provided' };
  }

  const groupId = await editTabs(() => chrome.tabs.group({ tabIds }));
  await editTabs(() => chrome.tabGroups.update(groupId, {
    title: name,
    color: color || 'blue'
  }));
  return { groupId, name, tabIds, success: true };
}

export async function addToGroup(groupId, tabIds) {
  await editTabs(() => chrome.tabs.group({ groupId, tabIds }));
  return { groupId, added: tabIds.length };
}

// --- Pending changes previewed in the popup before applying ---
let pendingChanges = null;

export const getPendingChanges = () => pendingChanges;

export function setPendingChanges(changes) {
  pendingChanges = changes;
}

export async function previewChanges(changes) {
  pendingChanges = changes;
  await chrome.action.openPopup();
  return { status: 'preview_opened' };
}

export async function applyChanges() {
  if (!pendingChanges) {
    return { error: 'No pending changes' };
  }

  const { toClose, groups } = pendingChanges;
  const results = { closed: 0, groupsCreated: 0 };

  if (toClose && toClose.length > 0) {
    // Logged as the extension's close (the changes were proposed to the user), like every other close we make
    await closeTabs(toClose);
    results.closed = toClose.length;
    // Gone now: if a group below fails, a retry must not try to close them again
    pendingChanges.toClose = [];
  }

  if (groups) {
    for (const [name, config] of Object.entries(groups)) {
      if (config.tabIds && config.tabIds.length > 0) {
        await createGroup(name, config.color, config.tabIds);
        results.groupsCreated++;
      }
    }
  }

  pendingChanges = null;
  return results;
}
