// Helper (not a test) for features-tracking.test.mjs: the stored tracking state's load when storage misbehaves at worker
// start, in a worker of its own (the load runs once per worker). argv[2] is JSON {world, mode}:
// - 'activate': the worker starts on the world (its errors may fail the start's storage reads); then tab `activate` is
//   activated and the batched write's time passes. Prints {stored: storage's tabTracking then}.
// - 'heldLoad': storage.local reads are held while the worker starts, the `calls` are made then, and the reads released;
//   the `after` calls are made once those answered. Prints {answers, later: what each call answered}.
import process from 'node:process';
import { start } from './platform-kit.mjs';
import { flush, sleep, json, NATIVE } from './dispatch-kit.mjs';

// Past the tracking entries' batched write (state.js PERSIST_MS)
const AFTER_PERSIST_MS = 6000;
const { world, mode, activate, calls = [], after = [] } = JSON.parse(process.argv[2] ?? '{}');
const { fake } = start(world);
if (mode === 'heldLoad') fake.hold('storage.local.get');
await import('../../src/worker.js');
const { dispatch } = await import('../../src/dispatch.js');
await flush(40);
const out = {};
if (mode === 'activate') {
  fake.events.tabsActivated.fire({ tabId: activate, windowId: 1 });
  await sleep(AFTER_PERSIST_MS);
  await flush(10);
  out.stored = fake.state.storage.local.tabTracking;
} else {
  const pending = calls.map(([action, payload]) => dispatch(action, payload ?? {}, NATIVE));
  await flush(10);
  fake.release('storage.local.get');
  out.answers = (await Promise.all(pending)).map(json);
  out.later = [];
  for (const [action, payload] of after) out.later.push(json(await dispatch(action, payload ?? {}, NATIVE)));
}
process.stdout.write(`${JSON.stringify(out)}\n`, () => process.exit(0));
