// Run: node extension/test/component/services-loader.test.mjs
// services/loader.js (spec §2.1 L2, §3.7) on FakeChrome: ensureLoaded(tabId) loads a tab the browser discarded or never
// loaded since its restart, one tab at a time browser-wide (attaching to many unloaded tabs at once stalled the owner's
// 150-tab browser), and answers BASE's note, or null when there was nothing to load. Invariants LD1–LD2 (LD3, that a
// call whose inPage evaluates false never loads, is dispatch's: test/unit/layers.test.mjs pins that only dispatch.js
// calls ensureLoaded, and the dispatch tests the predicate).
import assert from 'node:assert';
import { start, someTabs, check, finish, flush, sleep, calls } from './platform-kit.mjs';

const world = {
  tabs: [
    ...someTabs(1, 1),
    ...someTabs(2, 2, { discarded: true }), ...someTabs(3, 3, { status: 'unloaded' }),
    ...someTabs(4, 4, { discarded: true }), ...someTabs(5, 5, { status: 'unloaded' }),
    ...someTabs(6, 9, { discarded: true }), ...someTabs(10, 10, { status: 'unloaded' }),
  ],
  loadMs: 500,
};
const { fake } = start(world);
const { ensureLoaded } = await import('../../src/services/loader.js');
const { LOAD_WAIT_MS } = await import('../../src/gen/contract.js');
await flush(40);

const DISCARDED = 'the tab was discarded (the browser unloaded it to save memory)';
const UNLOADED = 'the tab had not loaded since the browser restarted';
const reloads = t => calls(fake, 'tabs.reload', t).length;

await check('[LD2] a loaded tab needs nothing: null, no reload', async () => {
  assert.strictEqual(await ensureLoaded(1), null);
  assert.strictEqual(reloads(1), 0);
});

await check('[LD2] a gone tab is not the loader\'s to report: null', async () => {
  assert.strictEqual(await ensureLoaded(99), null);
  assert.strictEqual(reloads(99), 0);
});

await check('[LD2] a discarded tab is reloaded and waited for, with BASE\'s note', async () => {
  assert.strictEqual(await ensureLoaded(2), `${DISCARDED}, so it was reloaded first`);
  assert.strictEqual(reloads(2), 1);
  assert.strictEqual(fake.tab(2).status, 'complete', 'answered before the load ended');
  assert.strictEqual(fake.tab(2).discarded, false);
});

await check('[LD2] a tab never loaded since the restart is loaded, with BASE\'s note', async () => {
  assert.strictEqual(await ensureLoaded(3), `${UNLOADED}, so it was loaded first`);
  assert.strictEqual(reloads(3), 1);
  assert.strictEqual(fake.tab(3).status, 'complete');
});

await check('[LD2] a load still going after LOAD_WAIT_MS ends the wait with BASE\'s note', async () => {
  world.loadMs = LOAD_WAIT_MS + 5000;
  try {
    const t0 = Date.now();
    assert.strictEqual(await ensureLoaded(4), `${DISCARDED}; it was reloaded but was still loading after ${LOAD_WAIT_MS / 1000}s`);
    const took = Date.now() - t0;
    assert.ok(took >= LOAD_WAIT_MS && took < LOAD_WAIT_MS + 1000, `waited ${took}ms`);
    assert.strictEqual(await ensureLoaded(5),
      `${UNLOADED}; it was reloaded but was still loading after ${LOAD_WAIT_MS / 1000}s`);
  } finally {
    world.loadMs = 500;
  }
});

await check('[LD1] two tabs load one at a time: the second reload waits for the first tab\'s load', async () => {
  fake.hold('tabs.reload');
  const first = ensureLoaded(6), second = ensureLoaded(7);
  try {
    await flush(10);
    assert.strictEqual(fake.held('tabs.reload'), 1, 'both reloads started at once');
    fake.release('tabs.reload', 1);
    await sleep(200);
    assert.strictEqual(reloads(7), 0, 'the second reload started while the first tab was still loading');
    assert.strictEqual(await first, `${DISCARDED}, so it was reloaded first`);
    await flush(10);
  } finally {
    fake.release('tabs.reload');
  }
  assert.strictEqual(await second, `${DISCARDED}, so it was reloaded first`);
  assert.strictEqual(reloads(7), 1);
});

await check('[LD1] the queue is browser-wide: three tabs, never two loads at once', async () => {
  const loading = () => [8, 9, 10].filter(t => fake.tab(t)?.status === 'loading').length;
  let most = 0;
  const all = Promise.all([ensureLoaded(8), ensureLoaded(9), ensureLoaded(10)]);
  let done = false;
  all.then(() => { done = true; });
  while (!done) {
    most = Math.max(most, loading());
    await sleep(10);
  }
  assert.strictEqual(most, 1, `${most} tabs loading at once`);
  assert.deepStrictEqual([8, 9, 10].map(reloads), [1, 1, 1]);
});

await check('[LD2] two calls for one discarded tab reload it once; both say it was reloaded', async () => {
  fake.addTab({ id: 11, url: 'https://site11.example/page', title: 'Tab 11', discarded: true });
  const both = await Promise.all([ensureLoaded(11), ensureLoaded(11)]);
  assert.strictEqual(reloads(11), 1);
  assert.deepStrictEqual(both, [`${DISCARDED}, so it was reloaded first`, `${DISCARDED}, so it was reloaded first`]);
});

finish('services-loader');
