// Run: node extension/script.test.mjs
// run_script's allowlist gate where it is called (runScript), against a chrome stub: a tab on a host the allowlist
// doesn't name is refused before any script runs, subdomains and the default are allowed, and a tab that navigated
// to another host between the check and the run is refused on the debugger path and on the page-eval fallback.
import assert from 'node:assert';
import { useVirtualClock } from './virtual-clock.mjs';

// Timers and Date on a virtual clock: the frozen tab's unanswered probes time out in virtual time, not ~2s of real time
useVirtualClock();

const listener = () => ({ addListener() {}, removeListener() {} });
const store = {};
let tabUrl = 'https://example.com/';
let pageHost = 'example.com'; // location.hostname in the page when the script is about to run
let attachError = null;
let frozenProbes = 0; // task probes a frozen page leaves unanswered before it runs tasks again
const ran = []; // scripts that reached the page: [path, code]
const sentMethods = [];
globalThis.chrome = {
  tabs: { get: async id => ({ id, windowId: 1, active: true, status: 'complete', url: tabUrl }), onRemoved: listener() },
  storage: { local: {
    get: async keys => Object.fromEntries([].concat(keys).filter(k => k in store).map(k => [k, structuredClone(store[k])])),
    set: async items => { Object.assign(store, structuredClone(items)); },
  } },
  debugger: {
    attach: async () => { if (attachError) throw attachError; },
    detach: async () => {},
    sendCommand: async (_t, method, params) => {
      sentMethods.push(method);
      if (method !== 'Runtime.evaluate') return {};
      if (params.expression === 'location.hostname') return { result: { value: pageHost } };
      if (params.expression.includes('MessageChannel')) return frozenProbes-- > 0 ? new Promise(() => {}) : { result: { value: true } };
      ran.push(['debugger', params.expression]);
      return { result: { type: 'number', value: 42 } };
    },
    onEvent: listener(), onDetach: listener(),
  },
  scripting: {
    executeScript: async ({ func, args }) => {
      if (func.name !== 'pageEval') return [{ result: pageHost }]; // the fallback's own hostname check
      ran.push(['page-eval', args[0]]);
      return [{ result: { ok: true, s: '42', t: 'number' } }];
    },
  },
};
const { runScript } = await import('./src/script.js');
const refusedLog = () => store.scriptLog.filter(e => e.error === 'domain not allowlisted').length;

// A host the allowlist doesn't name: refused with the allowlist, nothing ran, the refusal logged
store.scriptAllowlist = ['other.example'];
let r = await runScript(1, '6 * 7', 2000);
assert.deepStrictEqual(r, {
  error: "Domain 'example.com' is not in the script allowlist. Add it from the extension popup (Script allowlist).", allowlist: ['other.example'],
});
assert.deepStrictEqual([ran.length, refusedLog()], [0, 1]);
// "evil-other.example" only ends with the allowed name: refused too
tabUrl = 'https://evil-other.example/';
assert.match((await runScript(1, '1', 2000)).error, /^Domain 'evil-other\.example' is not in the script allowlist/);
assert.strictEqual(ran.length, 0);
// The allowed host and its subdomains run
tabUrl = 'https://app.other.example/'; pageHost = 'app.other.example';
assert.deepStrictEqual(await runScript(1, '6 * 7', 2000), { result: 42, type: 'number' });
assert.deepStrictEqual(ran, [['debugger', '6 * 7']]);
console.log('PASS the allowlist gate: other hosts refused before anything runs, subdomains allowed');

// The tab navigated to a host off the list after the check: refused at the run, on both paths, nothing ran
pageHost = 'evil.example';
ran.length = 0;
r = await runScript(1, '1', 2000);
assert.strictEqual(r.error, 'tab navigated to a non-allowlisted domain', JSON.stringify(r));
// Tab 2: one the debugger can't attach to (tab 1's session is still attached), so the page-eval fallback runs
attachError = new Error('Cannot access a chrome-extension:// URL of different extension');
r = await runScript(2, '1', 2000);
assert.deepStrictEqual(r, { error: 'tab navigated to a non-allowlisted domain', mode: 'page-eval' });
assert.strictEqual(ran.length, 0);
pageHost = 'app.other.example';
assert.deepStrictEqual(await runScript(2, '6 * 7', 2000), { result: 42, type: 'number', mode: 'page-eval' });
attachError = null;
console.log('PASS a tab that navigated off the list is refused at the run (debugger and page-eval paths)');

// No allowlist stored: the default lets every site run
delete store.scriptAllowlist;
tabUrl = 'https://anything.example/'; pageHost = 'anything.example';
assert.deepStrictEqual(await runScript(1, '6 * 7', 2000), { result: 42, type: 'number' });
console.log('PASS the default allowlist allows every site');

// A frozen (sleeping) tab: woken before the script runs, and the result says so
frozenProbes = 2;
r = await runScript(1, '6 * 7', 2000);
assert.deepStrictEqual(r, { result: 42, type: 'number', woke: 'tab was frozen (sleeping); woke it before running' });
assert.ok(sentMethods.includes('Page.setWebLifecycleState'));
console.log('PASS a frozen tab is woken first');

console.log('script OK');
process.exit(0); // the debugger session's idle-detach timer would otherwise keep node alive for 30s
