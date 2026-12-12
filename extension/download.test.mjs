// Run: node extension/download.test.mjs
// download.js against a chrome stub with no debugger: timeout_ms is one budget for finding the element and fetching it
// (the server's wait is timeout_ms plus a margin, not twice it).
import assert from 'node:assert';

const listener = () => ({ addListener() {}, removeListener() {} });
const FIND_MS = 1500; // how long finding the element by its text takes on this page
globalThis.chrome = {
  tabs: { get: async id => ({ id, windowId: 1, active: true, status: 'complete', url: 'https://x.example/' }), onCreated: listener(), onUpdated: listener() },
  storage: { local: { get: async () => ({}), set: async () => {} } },
  scripting: {
    executeScript: async ({ func }) => {
      if (func.name === 'markByText') return new Promise(r => setTimeout(() => r([{ result: { selector: '[m]', matches: 1 } }]), FIND_MS));
      if (func.name === 'linkTarget') return [{ result: { url: 'https://x.example/statement.pdf' } }];
      if (func.name === 'pageEval') return new Promise(() => {}); // the page's fetch never answers
      return [{ result: 'x.example' }]; // location.hostname, unmark
    },
  },
};
const { download } = await import('./src/download.js');

// The page's fetch gets what finding the link left of timeout_ms, not all of it again
const t0 = Date.now();
const r = await download(1, { text: 'Statement', timeoutMs: 3000 });
const took = Date.now() - t0;
assert.match(r.error, /^fetching https:\/\/x\.example\/statement\.pdf timed out after 3000ms; nothing written/, JSON.stringify(r));
assert.ok(took >= 2900 && took < 4000, `download took ${took}ms for a 3000ms budget`);
console.log(`PASS one budget for finding and fetching (${took}ms for timeout_ms 3000)`);

console.log('download OK');
