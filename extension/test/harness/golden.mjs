// Extension goldens (spec §4.2b): run one golden case against a dispatch module on FakeChrome, and compare results.
// A case (extension/test/golden/<action>.json holds {action, cases: [...]}):
//   name, source        what it checks, and where it came from (a BASE scenario set)
//   action, payload, ctx the call ({source: 'native'} or {source: 'popup'}); `then`: more calls after it, same world
//   world               FakeChrome's world (fake-chrome.mjs): tabs, windows, storage, debugger variant, page/CDP answers
//   timing              'exact': the virtual elapsed time is compared too
//   expect              {result (the wire value, JSON with its key order), then: [results], calls: the mutating chrome
//                        calls in order (fake.mutatingCalls()), elapsedMs}
// A case runs in a process of its own (the modules under test keep state): `node golden.mjs --run case.json
// [--module path] [--export name]` prints {result, then, calls, elapsedMs} as its last line. runInChild() does that
// from a test; compare() lists the differences.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createFakeChrome, flush } from './fake-chrome.mjs';
import { useVirtualClock } from './virtual-clock.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(HERE, '../../..');
export const GOLDEN_DIR = join(ROOT, 'extension/test/golden');
// BASE's service worker entry (the oracle); the rewrite's dispatch lives in extension/src/dispatch.js
export const BASE_MAIN = join(ROOT, 'extension/src/main.js');
// The virtual clock starts here, so timestamps in results are the same on every run
export const CLOCK_START = Date.UTC(2026, 0, 1);
// After the last call, the clock runs this long more: fire-and-forget calls (a text mark's release, the reload's
// delayed runtime.reload) belong to the call
export const SETTLE_MS = 300;
// Worker start (debugger reconcile, tracking load, identify) gets this many turns before the call; then the log is cleared
const STARTUP_TURNS = 40;
// A child running one case is killed after this long (real time): a case never needs more than a few seconds
const CHILD_TIMEOUT_MS = 60000;

// Every case of every action (or of one action), in file order
export function loadGoldens(action) {
  if (!existsSync(GOLDEN_DIR)) return [];
  return readdirSync(GOLDEN_DIR).filter(f => f.endsWith('.json') && (!action || f === `${action}.json`)).sort()
    .flatMap(f => JSON.parse(readFileSync(join(GOLDEN_DIR, f), 'utf8')).cases);
}

const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

// Run a case in this process (a fresh one: import the module under test nowhere before): install the virtual clock and
// FakeChrome, import the module, let the worker start, then make the calls. { result, then, calls, elapsedMs }
export async function runCase(c, { modulePath = BASE_MAIN, exportName = 'dispatch' } = {}) {
  useVirtualClock({ now: CLOCK_START, maxMs: 60 * 60_000 });
  const fake = createFakeChrome(c.world ?? {}).install();
  const mod = await import(pathToFileURL(modulePath).href);
  const dispatch = mod[exportName];
  if (typeof dispatch !== 'function') throw new Error(`${modulePath} exports no function ${exportName}`);
  await flush(STARTUP_TURNS);
  fake.clearLog();
  const t0 = Date.now();
  const steps = [{ action: c.action, payload: c.payload, ctx: c.ctx }, ...(c.then ?? [])];
  const results = [];
  for (const s of steps) results.push(clone(await dispatch(s.action, clone(s.payload ?? {}), clone(s.ctx ?? { source: 'native' }))));
  const elapsedMs = Date.now() - t0;
  // The virtual setTimeout (globalThis's, mocked by the clock)
  await new Promise(r => globalThis.setTimeout(r, SETTLE_MS));
  return { result: results[0], then: results.slice(1), calls: clone(fake.mutatingCalls()), elapsedMs };
}

// Run a case in a child process (node golden.mjs --run); its result, or { crashed }
export function runInChild(c, { modulePath = BASE_MAIN, exportName = 'dispatch', tmpFile } = {}) {
  const file = tmpFile ?? join(process.env.TMPDIR || '/tmp', `golden-case-${process.pid}.json`);
  writeFileSync(file, JSON.stringify(c));
  const out = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--run', file, '--module', modulePath, '--export', exportName],
    { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
  const last = (out.stdout || '').trim().split('\n').pop();
  try {
    return JSON.parse(last);
  } catch {
    return { crashed: `exit ${out.status}${out.signal ? ` (${out.signal})` : ''}: ${(out.stderr || '').trim().split('\n').slice(-3).join(' | ')}` };
  }
}

// The differences between a case's expect and a run's result, one line each ([] when equal): results byte for byte
// (key order included), the mutating calls in order, the elapsed time only with timing 'exact'
export function compare(c, got) {
  if (got.crashed) return [`crashed: ${got.crashed}`];
  const e = c.expect, diffs = [];
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  if (!same(e.result, got.result)) diffs.push(`result: expected ${JSON.stringify(e.result)}\n        got      ${JSON.stringify(got.result)}`);
  if (!same(e.then ?? [], got.then ?? [])) diffs.push(`then: expected ${JSON.stringify(e.then)}\n      got      ${JSON.stringify(got.then)}`);
  if (!same(e.calls, got.calls)) diffs.push(`calls: expected ${JSON.stringify(e.calls)}\n       got      ${JSON.stringify(got.calls)}`);
  if (c.timing === 'exact' && e.elapsedMs !== got.elapsedMs) diffs.push(`elapsedMs: expected ${e.elapsedMs}, got ${got.elapsedMs}`);
  return diffs;
}

async function cli(argv) {
  const arg = name => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const c = JSON.parse(readFileSync(arg('--run'), 'utf8'));
  let out;
  try {
    out = await runCase(c, { modulePath: arg('--module') ?? BASE_MAIN, exportName: arg('--export') ?? 'dispatch' });
  } catch (e) {
    out = { crashed: `${e?.name}: ${e?.message}` };
  }
  // The virtual clock keeps node running: exit once stdout took the line
  process.stdout.write(`${JSON.stringify(out)}\n`, () => process.exit(0));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv.includes('--run')) {
  cli(process.argv.slice(2));
}
