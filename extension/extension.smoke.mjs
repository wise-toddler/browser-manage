// Run: scripts/test.sh smoke   (or CFT=/path/to/chrome-for-testing node extension/extension.smoke.mjs)
// The real extension, loaded unpacked into a throwaway headless Chrome for Testing profile (branded Chrome ignores
// --load-extension): the manifest is accepted, the module service worker starts with its whole import graph, and the
// ACTIONS registry answers an extension page through the real chrome.runtime messaging, as the popup uses it. No native
// host: the worker's native port just fails to connect. Never touches the user's browser or profiles.
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

const CFT = process.env.CFT;
if (!CFT || !existsSync(CFT)) { console.error(`extension.smoke: set CFT to a Chrome for Testing binary (got ${CFT})`); process.exit(1); }
const EXT = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'bm-smoke-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Every Chrome call is bounded: a broken extension must fail the test with the step that hung, not hang it
const CALL_MS = 15000;
const bounded = (what, p) => Promise.race([p, sleep(CALL_MS).then(() => { throw new Error(`${what}: no answer in ${CALL_MS}ms`); })]);
const getJson = async path => (await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(5000) })).json();
// Polls fn until it returns something truthy, up to ms (CI runners can take seconds to start Chrome)
async function until(what, fn, ms = 30000) {
  const end = performance.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (performance.now() > end) throw new Error(`timed out after ${ms}ms waiting for ${what}`);
    await sleep(100);
  }
}

const port = await new Promise(res => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const chrome = spawn(CFT, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${join(dir, 'profile')}`,
  '--no-first-run', '--no-default-browser-check', `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`, 'about:blank'],
{ stdio: ['ignore', 'ignore', 'pipe'] });
let stderr = '';
chrome.stderr.on('data', d => { stderr = (stderr + d).slice(-4000); });
let ws;
let cleaned = false;
const cleanup = () => {
  if (cleaned) return; cleaned = true;
  try { ws?.close(); } catch {}
  chrome.kill('SIGKILL');
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
};
process.on('exit', cleanup);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { cleanup(); process.exit(1); });

try {
  // The service worker of the manifest's background script: the manifest loaded and the worker started
  const worker = await until('the extension service worker', async () =>
    (await getJson('/json/list')).find(t => t.type === 'service_worker' && /^chrome-extension:\/\/[a-p]{32}\/src\/main\.js$/.test(t.url)));
  // (URL.origin is "null" for chrome-extension: URLs in Node)
  const origin = `chrome-extension://${new URL(worker.url).host}`;

  // One browser-level CDP connection; the extension page gets a flat session on it
  const { webSocketDebuggerUrl, Browser: browser } = await getJson('/json/version');
  ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0;
  const waiting = new Map();
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (!m.id || !waiting.has(m.id)) return;
    const { res, rej } = waiting.get(m.id);
    waiting.delete(m.id);
    m.error ? rej(new Error(m.error.message)) : res(m.result);
  };
  const send = (method, params = {}, sessionId) => bounded(params.expression ? `${method} ${params.expression}` : method, new Promise((res, rej) => {
    const id = ++seq;
    waiting.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  }));

  // The popup page, opened as a tab: an extension page, so chrome.runtime.sendMessage reaches the worker
  const popupUrl = `${origin}/preview.html`;
  const { targetId } = await send('Target.createTarget', { url: popupUrl });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const evaluate = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(`${expr}: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    return r.result.value;
  };
  await until('the popup page to load', async () => (await evaluate('location.href + " " + document.readyState')) === `${popupUrl} complete`);
  const message = msg => evaluate(`chrome.runtime.sendMessage(${JSON.stringify(msg)})`);

  // The registry answers: a plain action, then one that reads the real chrome.tabs/tabGroups
  assert.strictEqual(await message({ action: 'ping' }), 'pong');
  const tabs = await message({ action: 'getTabs' });
  assert.ok(Array.isArray(tabs) && tabs.some(t => t.url === popupUrl && typeof t.id === 'number' && 'groupInfo' in t), JSON.stringify(tabs));
  // Storage through tracking.js: the decision log reads as data, not an error
  const log = await message({ action: 'getDecisionLog' });
  assert.ok(log && !log.error, JSON.stringify(log));
  // The popup's own script rendered from the same answers (its tab count)
  const shown = await until('the popup to render its tab count', async () => Number(await evaluate("document.getElementById('stat-total').textContent")) || null, 10000);
  assert.ok(shown >= 1, `popup shows ${shown} tabs`);
  console.log(`extension.smoke OK (${worker.url.replace(origin, '')} started in ${browser}; ping, getTabs (${tabs.length}), getDecisionLog, popup render)`);
} catch (e) {
  console.error(`extension.smoke failed: ${e.stack || e}\nChrome's last stderr:\n${stderr}`);
  process.exitCode = 1;
} finally {
  cleanup();
  // An open DevTools socket or Chrome's stderr pipe must not keep node running
  process.exit(process.exitCode ?? 0);
}
