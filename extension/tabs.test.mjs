// Run: node extension/tabs.test.mjs
// The tab-management core against a chrome.tabs/tabGroups stub: getTabs, closeTabs (and how its closes are logged),
// createGroup/addToGroup, the popup's pending changes (preview/apply, retry after a failure), activity, stale tabs, checkpoint.
import assert from 'node:assert';

const calls = [];
const store = {};
const on = {};
const event = name => ({ addListener: fn => { on[name] = fn; } });
let tabList = [];
let fail = {}; // chrome call name -> Error to throw once
let nextGroup = 100;
const call = (name, ...args) => {
  calls.push([name, ...args]);
  const e = fail[name];
  if (e) { delete fail[name]; throw e; }
};
globalThis.chrome = {
  debugger: { onDetach: event('detach'), onEvent: event('event') },
  storage: { local: {
    get: async keys => { const r = {}; for (const k of [].concat(keys)) if (k in store) r[k] = structuredClone(store[k]); return r; },
    set: async items => { Object.assign(store, structuredClone(items)); },
  } },
  tabs: {
    onCreated: event('created'), onActivated: event('activated'), onRemoved: event('removed'), onUpdated: event('updated'),
    query: async () => tabList,
    remove: async ids => { call('tabs.remove', ids); },
    group: async opts => { call('tabs.group', opts); return opts.groupId ?? nextGroup++; },
  },
  tabGroups: {
    query: async () => [{ id: 7, title: 'Work', color: 'red' }],
    update: async (id, props) => { call('tabGroups.update', id, props); },
  },
  windows: { getAll: async () => [{ id: 1, type: 'normal' }, { id: 2, type: 'popup' }] },
  action: { openPopup: async () => { call('action.openPopup'); } },
};

// tracking.js stamps entries with Date.now(): drive the clock by hand
let now = 1_000_000_000;
Date.now = () => now;
const MIN = 60000, HOUR = 60 * MIN;

const tabsMod = await import('./src/tabs.js');
const { getTabs, closeTabs, createGroup, addToGroup, previewChanges, applyChanges, getPendingChanges, setPendingChanges } = tabsMod;
const { getTabActivity, getStaleTabs, runCheckpoint, getDecisionLog, getDomainStats, getTabTracking } = await import('./src/tracking.js');
await new Promise(r => setTimeout(r, 10)); // tracking init (empty storage, no tabs)

const tab = (id, extra = {}) => ({ id, windowId: 1, title: `T${id}`, url: `https://site${id % 3}.com/${id}`, groupId: -1, active: false,
  pinned: false, discarded: false, status: 'complete', ...extra });
const open = t => { on.created(t); return t; };
const lastDecisions = async n => (await getDecisionLog()).slice(-n);

// getTabs: normal windows only, group info joined, a still-loading tab shows its pendingUrl
tabList = [tab(1), tab(2, { groupId: 7 }), tab(3, { windowId: 2 }), tab(4, { url: '', pendingUrl: 'https://loading.com/' })];
let r = await getTabs();
assert.deepStrictEqual(r.map(t => t.id), [1, 2, 4]);
assert.deepStrictEqual([r[0].groupInfo, r[1].groupInfo], [null, { title: 'Work', color: 'red' }]);
assert.strictEqual(r[2].url, 'https://loading.com/');
assert.deepStrictEqual(Object.keys(r[0]).sort(), ['active', 'discarded', 'groupId', 'groupInfo', 'id', 'pinned', 'status', 'title', 'url', 'windowId']);
console.log('PASS getTabs: normal windows, group info, pendingUrl');

// closeTabs: one remove call; the closes are logged as the extension's, not the user's
for (const id of [10, 11, 12]) open(tab(id));
r = await closeTabs([10, 11]);
assert.deepStrictEqual(r, { closed: 2 });
assert.deepStrictEqual(calls.at(-1), ['tabs.remove', [10, 11]]);
on.removed(10); on.removed(11); on.removed(12); // 12: the user closed it
assert.deepStrictEqual((await lastDecisions(3)).map(d => d.source), ['extension', 'extension', 'manual']);

// A failed close (not a drag): the error reaches the caller, and a later close of those tabs is the user's
open(tab(13));
fail['tabs.remove'] = new Error('No tab with id: 99');
await assert.rejects(closeTabs([13, 99]), /No tab with id: 99/);
on.removed(13);
assert.strictEqual((await lastDecisions(1))[0].source, 'manual', 'a failed close must not mark the tab as closed by us');

// While the user drags a tab the browser refuses edits: retried, then the close goes through
open(tab(14));
fail['tabs.remove'] = new Error('Tabs cannot be edited right now (user may be dragging a tab).');
calls.length = 0;
assert.deepStrictEqual(await closeTabs([14]), { closed: 1 });
assert.strictEqual(calls.filter(c => c[0] === 'tabs.remove').length, 2);
console.log('PASS closeTabs: logged as extension closes; a failure unmarks them; a drag refusal is retried');

// createGroup / addToGroup
assert.deepStrictEqual(await createGroup('X', 'red', []), { error: 'No tab IDs provided' });
calls.length = 0;
r = await createGroup('Research', undefined, [1, 2]);
assert.deepStrictEqual(r, { groupId: 100, name: 'Research', tabIds: [1, 2], success: true });
assert.deepStrictEqual(calls, [['tabs.group', { tabIds: [1, 2] }], ['tabGroups.update', 100, { title: 'Research', color: 'blue' }]]);
calls.length = 0;
assert.deepStrictEqual(await addToGroup(7, [4]), { groupId: 7, added: 1 });
assert.deepStrictEqual(calls, [['tabs.group', { groupId: 7, tabIds: [4] }]]);
console.log('PASS createGroup (default color blue) and addToGroup');

// Pending changes: preview opens the popup; apply closes first, then groups, then clears them
assert.deepStrictEqual(await applyChanges(), { error: 'No pending changes' });
r = await previewChanges({ toClose: [20, 21], groups: { Docs: { tabIds: [22, 23], color: 'green' }, Empty: { tabIds: [] } } });
assert.deepStrictEqual(r, { status: 'preview_opened' });
assert.strictEqual(calls.at(-1)[0], 'action.openPopup');
calls.length = 0;
r = await applyChanges();
assert.deepStrictEqual([r.closed, r.groupsCreated], [2, 1]);
assert.deepStrictEqual(calls.map(c => c[0]), ['tabs.remove', 'tabs.group', 'tabGroups.update']);
assert.deepStrictEqual(calls[2][2], { title: 'Docs', color: 'green' });
assert.strictEqual(getPendingChanges(), null);

// A group that fails: the error surfaces, and applying again doesn't close the already-closed tabs a second time
setPendingChanges({ toClose: [30], groups: { A: { tabIds: [31] } } });
fail['tabGroups.update'] = new Error('Group was removed');
calls.length = 0;
await assert.rejects(applyChanges(), /Group was removed/);
assert.deepStrictEqual(getPendingChanges().toClose, []);
calls.length = 0;
r = await applyChanges();
assert.deepStrictEqual([r.closed, r.groupsCreated], [0, 1]);
assert.strictEqual(calls.filter(c => c[0] === 'tabs.remove').length, 0, 'retry must not close again');
console.log('PASS pending changes: preview, apply (close then group), retry after a failed group closes nothing twice');

// Activity and stale tabs from the tracking entries
for (const id of Object.keys(getTabTracking())) delete getTabTracking()[id];
const t0 = now;
open(tab(40)); open(tab(41)); open(tab(42, { url: 'https://site1.com/again' }));
now = t0 + 30 * MIN;
on.activated({ tabId: 41 }); // visited 30 min after opening
now = t0 + 3 * HOUR;
tabList = [tab(40), tab(41), tab(42), tab(43)]; // 43 isn't tracked (opened before the worker started)
const act = await getTabActivity();
const byId = Object.fromEntries(act.map(a => [a.id, a]));
assert.deepStrictEqual([byId[40].open_duration_mins, byId[40].idle_duration_mins], [180, 180]);
assert.deepStrictEqual([byId[41].open_duration_mins, byId[41].idle_duration_mins, byId[41].last_visited_at], [180, 150, t0 + 30 * MIN]);
assert.deepStrictEqual([byId[43].open_duration_mins, byId[43].idle_duration_mins], [0, 0], 'untracked: counted from now');
assert.strictEqual(byId[40].title, 'T40', 'activity rows keep the tab fields');
// Stale: idle longer than the threshold (hours); the untracked tab is never stale
assert.deepStrictEqual((await getStaleTabs(2)).map(t => t.id), [40, 41, 42]);
assert.deepStrictEqual((await getStaleTabs(2.6)).map(t => t.id), [40, 42], '41 was idle 2.5h');
assert.deepStrictEqual((await getStaleTabs(4)).map(t => t.id), []);
assert.deepStrictEqual((await getStaleTabs()).map(t => t.id), [40, 41, 42], 'default threshold 2h');
console.log('PASS getTabActivity (open/idle minutes, untracked tabs) and getStaleTabs threshold');

// Checkpoint: every open tab with a domain bumps its domain's "opened (survived)" count, in one write
const before = structuredClone((await getDomainStats()));
await runCheckpoint();
const after = store.domainStats;
const opened = d => (after[d]?.totalOpened || 0) - (before[d]?.totalOpened || 0);
assert.deepStrictEqual([opened('site1.com'), opened('site2.com'), opened('site0.com')], [2, 1, 0]);
console.log('PASS runCheckpoint counts surviving tabs per domain');

process.exit(0); // the 5s tabTracking persist timer would otherwise keep node alive
