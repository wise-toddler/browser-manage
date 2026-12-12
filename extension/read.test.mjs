// Run: node extension/read.test.mjs
// read.js against a chrome stub with no debugger: wait_for on a page that never takes scripts says why, an
// expectation that could not be checked says so instead of "did not match", and an upload with no answer is an error.
import assert from 'node:assert';

const listener = () => ({ addListener() {}, removeListener() {} });
// The page: an error page that refuses every script (what Chrome answers for a network-error page)
let scriptError = 'Frame with ID 0 is showing error page';
globalThis.chrome = {
  tabs: {
    get: async id => ({ id, windowId: 1, active: true, status: 'complete', url: 'https://x.example/' }),
    update: async id => ({ id, windowId: 1 }),
    onCreated: listener(), onUpdated: listener(),
  },
  windows: { get: async id => ({ id, focused: true }) },
  // No injection result at all (null scriptError): what a page that can't be scripted answers
  scripting: { executeScript: async () => { if (scriptError) throw new Error(scriptError); return [{}]; } },
};
const { waitFor, uploadFiles } = await import('./src/read.js');
const { doAction } = await import('./src/actions.js');

// wait_for: every probe failed, so nothing was checked; the timeout says why
let r = await waitFor(1, { selector: '#done', timeoutMs: 600 });
assert.deepStrictEqual([r.error, r.last, r.lastError],
  ['timed out after 600ms waiting for selector #done; the page could not be checked: Frame with ID 0 is showing error page', {}, scriptError],
  JSON.stringify(r));
// expect_*: could not be checked, with the reason, never "did not match"
r = await doAction(1, { action: 'navigate', url: 'https://x.example/next', expectSelector: '#done', timeoutMs: 1500 }, { source: 'native' });
assert.strictEqual(r.error, `navigate done, but the expectation could not be checked: ${scriptError}. The navigate was sent; don't repeat it blindly.`,
  JSON.stringify(r));
console.log('PASS wait_for and expect_* on a page that takes no scripts say why');

// upload's in-page fallback with no answer from the page: an error, never { error: undefined } (which reads as success)
scriptError = null;
r = await uploadFiles(1, { selector: '#f', paths: ['/x/a.txt'], files: [{ name: 'a.txt', b64: '' }] });
assert.deepStrictEqual(r, { error: 'page returned nothing (not scriptable: browser/extension page?)' });
console.log('PASS upload with no answer from the page is an error');

console.log('read OK');
