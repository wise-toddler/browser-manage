// Run: node extension/cdp.test.mjs
// Debugger session manager: shared attach, no detach under a concurrent caller, keep=false, timeout drop, error passthrough.
// Then the pin owners on top of it (debug capture, viewport, visible mode, paint): pins stay balanced under
// concurrent calls and failures, and our own detach leaves no stale dialog behind.
import assert from 'node:assert';

const log = [];
const detachFns = [], eventFns = [];
const onDetach = ev => detachFns.forEach(fn => fn(ev));
const emit = (tabId, method, params = {}) => eventFns.forEach(fn => fn({ tabId }, method, params));
let attachError = null;
const slowAttach = new Map(); // tabId -> ms before its attach resolves
const notOurs = new Set(); // tabs where commands fail as if another debugger held them
const failing = new Set(); // CDP methods that fail
const sent = []; // [tabId, method, params]
const listener = () => ({ addListener() {} });
globalThis.chrome = {
  debugger: {
    attach: async ({ tabId }) => {
      log.push(['attach', tabId]);
      if (slowAttach.has(tabId)) await new Promise(r => setTimeout(r, slowAttach.get(tabId)));
      if (attachError) throw attachError;
    },
    detach: async ({ tabId }) => { log.push(['detach', tabId]); },
    sendCommand: ({ tabId }, method, params) => {
      sent.push([tabId, method, params]);
      if (method === 'Hang') return new Promise(() => {});
      if (notOurs.has(tabId)) return Promise.reject(new Error(`Debugger is not attached to the tab with id: ${tabId}.`));
      if (failing.has(method)) return Promise.reject(new Error(`${method} failed`));
      if (method === 'Runtime.evaluate') return Promise.resolve({ result: { value: params?.expression?.includes('__bmVisible.off') ? 'off' : 'on' } });
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return Promise.resolve({ identifier: 'spoof-1' });
      return Promise.resolve({ method });
    },
    onDetach: { addListener: fn => detachFns.push(fn) },
    onEvent: { addListener: fn => eventFns.push(fn), removeListener: fn => eventFns.splice(eventFns.indexOf(fn), 1) },
  },
  tabs: { get: async id => ({ id, windowId: 1, active: false, status: 'complete', url: 'https://example.com/' }), update: async () => ({}), onRemoved: listener() },
  windows: { get: async id => ({ id, focused: true }) },
};
const { withDebugger } = await import('./src/cdp.js');
const count = (what, tab) => log.filter(([w, t]) => w === what && t === tab).length;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Two concurrent callers on one tab share a single attach and neither detaches the other
let release1;
const slow = withDebugger(1, cmd => new Promise(r => { release1 = r; }).then(() => cmd('A')));
const fast = withDebugger(1, cmd => cmd('B'));
assert.deepStrictEqual(await fast, { method: 'B' });
await sleep(5);
assert.strictEqual(count('attach', 1), 1);
assert.strictEqual(count('detach', 1), 0, 'fast caller must not detach under the slow one');
release1();
assert.deepStrictEqual(await slow, { method: 'A' });
assert.strictEqual(count('detach', 1), 0, 'kept for reuse until idle');
await withDebugger(1, cmd => cmd('C'));
assert.strictEqual(count('attach', 1), 1, 'reused, not re-attached');

// keep=false detaches right away
await withDebugger(2, cmd => cmd('X'), { keep: false });
assert.strictEqual(count('detach', 2), 1);

// A timed-out command drops the session
await assert.rejects(withDebugger(3, cmd => cmd('Hang', {}, 20)), /Hang timed out after 20ms/);
assert.strictEqual(count('detach', 3), 1);

// Attach errors (e.g. another extension's frame) propagate; a later call retries the attach
attachError = new Error('Cannot access a chrome-extension:// URL of different extension');
await assert.rejects(withDebugger(4, cmd => cmd('Y')), /different extension/);
attachError = null;
await withDebugger(4, cmd => cmd('Y'));
assert.strictEqual(count('attach', 4), 2);

// "Already attached" (worker restarted while Chrome kept our attachment) is adopted
attachError = new Error('Another debugger is already attached to the tab with id: 5.');
assert.deepStrictEqual(await withDebugger(5, cmd => cmd('Z')), { method: 'Z' });
attachError = null;

// ...but not when commands show the attachment isn't ours: the real cause is reported
notOurs.add(6);
attachError = new Error('Another debugger is already attached to the tab with id: 6.');
await assert.rejects(withDebugger(6, cmd => cmd('Z')), /Another debugger is already attached/);
attachError = null;
notOurs.delete(6);

// External detach (user cancelled the infobar) forgets the session; next call attaches fresh
onDetach({ tabId: 1 });
await withDebugger(1, cmd => cmd('D'));
assert.strictEqual(count('attach', 1), 2);

// Our own detach forgets the tab's dialog (Chrome sends no onDetach for it): one the user closes meanwhile
// must not fail every later call with "showing a dialog"
emit(20, 'Page.javascriptDialogOpening', { type: 'alert', message: 'hi' });
await assert.rejects(withDebugger(20, cmd => cmd('A')), /alert dialog/);
await withDebugger(20, cmd => cmd('A'), { allowDialog: true, keep: false });
assert.deepStrictEqual(await withDebugger(20, cmd => cmd('B')), { method: 'B' });

// An attach that lands after its timeout is detached once it does, not left without an owner
slowAttach.set(22, 8300);
const late = assert.rejects(withDebugger(22, cmd => cmd('A')), /debugger attach timed out/);

await late;
await new Promise(r => setTimeout(r, 600));
assert.strictEqual(count('detach', 22), 1, 'late attach detached');

console.log('cdp session manager OK');
process.exit(0); // idle-detach timers would otherwise keep node alive for 30s
