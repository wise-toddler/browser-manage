// Run: node extension/tracking.test.mjs
// Decision log + domain stats under bulk tab closes: no lost writes, reads flush the queue first, log capped.
import assert from 'node:assert';

const sleep = ms => new Promise(r => setTimeout(r, ms));
// Seeded jitter: a failure prints its seed, and BM_SEED=<seed> replays the same interleaving
const seed = Number(process.env.BM_SEED) || Date.now() % 2 ** 31;
let rnd = seed;
// mulberry32
const random = () => {
  rnd = (rnd + 0x6D2B79F5) | 0;
  let t = Math.imul(rnd ^ (rnd >>> 15), 1 | rnd);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
process.on('exit', code => { if (code) console.log(`tracking.test failed with BM_SEED=${seed}`); });
const jitter = () => sleep(random() * 4);
// Stored from an earlier run: 5000's tab is gone (ids are reused after a browser restart), 5001's is still open
const store = { tabTracking: { 5000: { createdAt: 1, domain: 'gone.com' }, 5001: { createdAt: 2, domain: 'kept.com', lastVisitedAt: 2 } } };
const liveTabs = [{ id: 5001, url: 'https://kept.com/' }, { id: 5002, url: 'https://new.com/' }];
const on = {};
const event = name => ({ addListener: fn => { on[name] = fn; } });
globalThis.chrome = {
  debugger: { onDetach: event('detach'), onEvent: event('event') },
  // In-memory async storage with random delays, so unserialized read-modify-writes would interleave and lose entries
  storage: { local: {
    get: async (keys, cb) => {
      await jitter();
      const r = {};
      for (const k of [].concat(keys)) if (k in store) r[k] = structuredClone(store[k]);
      cb?.(r);
      return r;
    },
    set: async items => { await jitter(); Object.assign(store, structuredClone(items)); },
  } },
  tabs: {
    onCreated: event('created'), onActivated: event('activated'), onRemoved: event('removed'), onUpdated: event('updated'),
    query: async (q, cb) => { await jitter(); cb?.(liveTabs); return liveTabs; },
  },
};

const { markExtensionClosing, getDecisionLog, getDomainStats, recordCleanupResult, getTabTracking } = await import('./src/tracking.js');
on.created({ id: 5003, url: 'https://during-init.com/' }); // a tab opened while the stored entries still load
await sleep(20); // initial tabTracking load + backfill

// Startup: stored entries for open tabs come back, gone tabs' entries are dropped, new tabs are backfilled, and
// an entry made while storage loaded survives the load
const tracked = getTabTracking();
assert.deepStrictEqual(Object.keys(tracked).sort(), ['5001', '5002', '5003']);
assert.deepStrictEqual([tracked[5001].createdAt, tracked[5001].totalFocusMs], [2, 0], 'stored entry kept and migrated');
assert.strictEqual(tracked[5003].domain, 'during-init.com');
for (const id of [5001, 5002, 5003]) on.removed(id);
await getDecisionLog();
store.decisionLog = []; store.domainStats = {};

const domains = ['a.com', 'b.com', 'c.com'];
const open = (id, d = domains[id % 3]) => on.created({ id, url: `https://${d}/${id}` });

// 30 tabs closed at once, with a read (and its flush) in flight between two halves of the burst
for (let i = 0; i < 30; i++) open(i);
markExtensionClosing([0, 1, 2]);
for (let i = 0; i < 15; i++) on.removed(i);
const midRead = getDecisionLog();
await sleep(1);
for (let i = 15; i < 30; i++) on.removed(i);
const [mid, log, stats] = await Promise.all([midRead, getDecisionLog(), getDomainStats()]);
assert.ok(mid.length >= 15, 'a read sees everything queued before it');
assert.strictEqual(log.length, 30);
assert.strictEqual(log.filter(d => d.source === 'extension').length, 3);
for (const d of domains) {
  assert.strictEqual(log.filter(e => e.domain === d).length, 10);
  assert.deepStrictEqual([stats[d].totalClosed, stats[d].decisionCount], [10, 10]);
}
assert.deepStrictEqual(log.filter(e => e.domain === 'a.com').map(e => e.features.domainTabCount), [10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);

// Cleanup 'kept' results are written before recordCleanupResult returns
open(100, 'keep.com');
await recordCleanupResult([{ tabId: 100, domain: 'keep.com' }]);
assert.strictEqual(store.domainStats['keep.com'].totalKept, 1);

// 600 closes: flushed eagerly (well before the 250ms debounce), stats count all, log keeps the newest 500
for (let i = 1000; i < 1600; i++) open(i, 'big.com');
for (let i = 1000; i < 1600; i++) on.removed(i);
await sleep(100);
assert.strictEqual(store.decisionLog.length, 500, 'eager flush wrote without waiting for the debounce');
const capped = await getDecisionLog();
assert.deepStrictEqual([capped[0].features.domainTabCount, capped[499].features.domainTabCount], [500, 1]);
assert.strictEqual((await getDomainStats())['big.com'].totalClosed, 600);

console.log('tracking decision queue OK');
process.exit(0); // the 5s tabTracking persist debounce would otherwise keep node alive
