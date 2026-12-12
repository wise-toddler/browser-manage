// Run: node extension/test/chrome/popup.test.mjs   (headless Chrome at process.env.CHROME, else Google Chrome's path)
// The popup (extension/popup/popup.html, spec §2.1 popup/) in a real page: the extension directory served from
// 127.0.0.1 (module scripts don't load from file://), a chrome.* stub injected before its scripts run that answers
// the worker's actions and keeps storage, and every request the page makes watched over CDP. Checked: PU1 hostile tab
// titles, URLs, group names, profile ids and allowlist entries stay text in every view; PU2/PV2 opening and using
// the popup requests nothing beyond its own files (tab pages live on a second local server that must see no request);
// PU3 the Dispose view follows the classifier's cold start and threshold (rules.json) as BASE's popup did; PU4 the
// script allowlist is written by the popup through storage, and the popup sends the worker only the actions the
// contract opens to it; a failure reply shows as an error, never as an empty list (api.js throws on it).
import assert from 'node:assert';
import console from 'node:console';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { URL, fileURLToPath } from 'node:url';
import { Cdp, launchChrome, openPage, requireChrome, tempDir, until } from './chrome-bridge.mjs';
import { ACTIONS, RULES } from '../../src/gen/contract.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const EXT = resolve(HERE, '../..');
// BM_POPUP=/preview.html: BASE's popup, to compare
const POPUP = process.env.BM_POPUP || '/popup/popup.html';
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.png': 'image/png', '.svg': 'image/svg+xml' };
const RENDER_MS = 10000;
const MIN = 60000, HOUR = 60 * MIN;
const ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const failures = [];
async function check(title, fn) {
  try {
    await fn();
    console.log(`ok   ${title}`);
  } catch (e) {
    failures.push(title);
    console.log(`FAIL ${title}\n  ${String(e?.message || e).split('\n').join('\n  ')}`);
  }
}

requireChrome('popup.test');
if (!existsSync(join(EXT, POPUP))) {
  console.log(`FAIL extension${POPUP} does not exist`);
  process.exit(1);
}
// The extension's files, read-only
const files = http.createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname));
  const full = join(EXT, path);
  if (!full.startsWith(EXT) || !existsSync(full) || !statSync(full).isFile()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': MIME[extname(full)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
  res.end(readFileSync(full));
});
// Where the tabs' pages live: the popup must never request anything from here
const leaks = [];
const sites = http.createServer((req, res) => { leaks.push(req.url); res.writeHead(204); res.end(); });
for (const s of [files, sites]) { await new Promise(r => s.listen(0, '127.0.0.1', r)); s.unref(); }
const origin = `http://127.0.0.1:${files.address().port}`;
const site = `http://127.0.0.1:${sites.address().port}`;

// The chrome.* stub: replies by action, storage with onChanged, every call recorded in window.__bm (runs before the
// popup's scripts in every document of the page)
const STUB = data => `(() => {
  const DATA = ${JSON.stringify(data)};
  const rec = window.__bm = { sent: [], sets: [], api: [], net: [] };
  const copy = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const changed = [];
  const area = name => {
    const store = copy(DATA.storage[name] || {});
    const pick = keys => {
      if (keys == null) return copy(store);
      if (typeof keys === 'string') return keys in store ? { [keys]: copy(store[keys]) } : {};
      if (Array.isArray(keys)) return Object.fromEntries(keys.filter(k => k in store).map(k => [k, copy(store[k])]));
      return Object.fromEntries(Object.entries(keys).map(([k, d]) => [k, k in store ? copy(store[k]) : d]));
    };
    const done = (v, cb) => (typeof cb === 'function' ? void setTimeout(() => cb(v)) : Promise.resolve(v));
    return {
      get: (keys, cb) => done(pick(keys), cb),
      set: (items, cb) => {
        rec.sets.push({ area: name, items: copy(items) });
        const changes = {};
        for (const [k, v] of Object.entries(copy(items))) { changes[k] = { oldValue: store[k], newValue: v }; store[k] = v; }
        changed.forEach(f => f(changes, name));
        return done(undefined, cb);
      },
      remove: (keys, cb) => { rec.sets.push({ area: name, remove: [].concat(keys) }); [].concat(keys).forEach(k => delete store[k]); return done(undefined, cb); },
    };
  };
  const reply = msg => (msg && msg.action in DATA.replies ? DATA.replies[msg.action] : { error: 'Unknown action: ' + (msg && msg.action) });
  const call = (name, value) => (...args) => {
    rec.api.push([name, copy(args.filter(a => typeof a !== 'function'))]);
    const cb = args.find(a => typeof a === 'function');
    if (cb) { setTimeout(() => cb(copy(value))); return undefined; }
    return Promise.resolve(copy(value));
  };
  const events = () => ({ addListener() {}, removeListener() {}, hasListener: () => false });
  window.chrome = {
    runtime: {
      id: 'bmpopuptest', lastError: undefined, getManifest: () => ({ version: '4.0.0' }), onMessage: events(),
      getURL: p => 'chrome-extension://bmpopuptest' + (p.startsWith('/') ? p : '/' + p),
      sendMessage: (msg, cb) => { rec.sent.push(copy(msg)); return call('runtime.sendMessage', reply(msg))(cb); },
    },
    storage: { local: area('local'), session: area('session'), onChanged: { addListener: f => changed.push(f), removeListener() {} } },
    tabs: { update: call('tabs.update', {}), remove: call('tabs.remove', undefined), get: call('tabs.get', {}), query: call('tabs.query', []),
      create: call('tabs.create', {}), onUpdated: events(), onRemoved: events(), onActivated: events(), onCreated: events() },
    windows: { update: call('windows.update', {}), get: call('windows.get', {}) },
  };
  // Every network API the page could reach for, recorded (PV2: fake fetch/Image)
  const note = (kind, u) => rec.net.push(kind + ' ' + String(u));
  const realFetch = window.fetch;
  window.fetch = (u, ...rest) => { note('fetch', u && u.url || u); return realFetch(u, ...rest); };
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (m, u, ...rest) { note('xhr', u); return open.call(this, m, u, ...rest); };
  navigator.sendBeacon = u => { note('beacon', u); return true; };
  window.WebSocket = function (u) { note('websocket', u); throw new Error('no network in the popup test'); };
  window.EventSource = function (u) { note('eventsource', u); throw new Error('no network in the popup test'); };
  const RealImage = window.Image;
  window.Image = function (...a) { note('Image', '(constructed)'); return new RealImage(...a); };
})();`;

const HOSTILE = '"><img src=x onerror="window.__pwned=\'title\'">';
const hostileData = () => {
  const now = Date.now();
  const tabs = [
    { id: 1, windowId: 1, title: HOSTILE, url: `${site}/"><script>window.__pwned='url'</script>`, favIconUrl: ICON, groupId: -1, groupInfo: null },
    { id: 2, windowId: 1, title: 'Docs', url: `${site}/a`, favIconUrl: ICON, groupId: 9,
      groupInfo: { title: '<b id="pwn-group">grp</b>', color: 'red' } },
    { id: 3, windowId: 1, title: 'Docs again', url: `${site}/a`, favIconUrl: ICON, groupId: -1, groupInfo: null },
    { id: 4, windowId: 1, title: 'New tab', url: 'chrome://newtab/', groupId: -1, groupInfo: null },
  ];
  const tracking = {
    1: { createdAt: now - 5 * HOUR, lastVisitedAt: now - 3 * HOUR, domain: '<i id="pwn-domain">evil</i>' },
    2: { createdAt: now - HOUR, lastVisitedAt: now - 10 * MIN, domain: '127.0.0.1' },
    3: { createdAt: now - 30 * HOUR, lastVisitedAt: now - 25 * HOUR, domain: '127.0.0.1' },
  };
  return {
    replies: { getTabs: tabs, closeTabs: { closed: 2 }, setProfileName: { ok: true, name: 'work' },
      getTabsWithMemory: { tabs: tabs.map(t => ({ ...t, memory_mb: 300, hog: '<u id="pwn-hog">x</u>' })), total_memory_mb: 1200, hog_count: 1 } },
    storage: {
      local: { profileId: '<i id="pwn-profile">p</i>', profileName: 'work', tabTracking: tracking, decisionLog: [],
        scriptAllowlist: ['github.com', '"><img src=x onerror="window.__pwned=\'allow\'">'] },
      session: {},
    },
  };
};

const dir = tempDir('bm-popup-');
const chrome = await launchChrome({ dir });
let cdp;
// Opens the popup with this data; { page, requests, sent, ... } once its tab list rendered (or RENDER_MS passed)
async function openPopup(data) {
  const page = await openPage(cdp, 'about:blank', { background: false });
  const requests = [];
  cdp.on((method, params, sessionId) => {
    if (sessionId === page.sessionId && method === 'Network.requestWillBeSent') requests.push(params.request.url);
  });
  await cdp.send('Network.enable', {}, page.sessionId);
  await cdp.send('Page.enable', {}, page.sessionId);
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: STUB(data) }, page.sessionId);
  await cdp.send('Page.navigate', { url: `${origin}${POPUP}` }, page.sessionId);
  await until(() => page.eval(`document.readyState === 'complete' && !!window.__bm`).catch(() => false), RENDER_MS, 'the popup never loaded');
  // Rendered: tab rows, or a message in place of the list
  await until(() => page.eval(`document.querySelectorAll('[data-tab-id]').length > 0 || /error|no tabs/i.test(document.getElementById('tab-list')?.textContent || '')`)
    .catch(() => false), RENDER_MS, 'the popup never rendered its tab list').catch(() => {});
  await sleep(300); // the tracking-derived views load in the background
  return { page, requests, rec: () => page.eval('window.__bm') };
}
// Click every view button and open every <details>, so each renderer runs
const visitViews = async page => {
  await page.eval(`document.querySelectorAll('details').forEach(d => { d.open = true; }), 1`);
  const views = await page.eval(`[...document.querySelectorAll('[data-view]')].map(b => b.dataset.view)`);
  for (const v of views) {
    await page.eval(`document.querySelector('[data-view="${v}"]').click(), 1`);
    await sleep(200);
  }
  return views;
};
// The popup's own files, inline data, and extension URLs (the browser's own icons: from a web page Chrome turns them into
// chrome-extension://invalid/, still no request to anyone)
const own = u => u.startsWith(`${origin}/`) || u.startsWith('data:') || u.startsWith('chrome-extension://');

try {
  cdp = await Cdp.connect(chrome.wsUrl);
  const { page, requests, rec } = await openPopup(hostileData());
  const firstText = await page.eval('document.body.textContent');
  const views = await visitViews(page);

  await check('[PU1] hostile titles, URLs, group names, domains, profile id and allowlist entries stay text in every view', async () => {
    assert(views.length > 0, 'the popup has no [data-view] buttons to switch views');
    const pwned = await page.eval(`[window.__pwned, ...['pwn-group', 'pwn-domain', 'pwn-profile', 'pwn-hog'].filter(id => document.getElementById(id)),
      ...[...document.querySelectorAll('img[src="x"], [onerror], script:not([src])')].map(e => e.outerHTML.slice(0, 80))].filter(Boolean)`);
    assert.deepStrictEqual(pwned, [], 'markup from tab data ran or was parsed');
    assert(firstText.includes(HOSTILE), 'the hostile title is not shown as text in the first view');
  });

  await check('[PU2] [PV2] opening the popup and every view requests nothing beyond its own files: no site, no favicon service', async () => {
    const r = await rec();
    assert.deepStrictEqual(r.net, [], 'network APIs called');
    assert.deepStrictEqual(requests.filter(u => !own(u)), [], 'requests outside the popup\'s own files');
    assert.deepStrictEqual(leaks, [], 'the tabs\' site saw requests');
  });

  await check('popup sends the worker only actions the contract opens to it (source both|popup), with declared payload keys', async () => {
    const r = await rec();
    assert(r.sent.some(m => m.action === 'getTabs'), `the popup never asked for the tabs: ${JSON.stringify(r.sent)}`);
    const bad = r.sent.filter(m => !['both', 'popup'].includes(ACTIONS[m.action]?.source)
      || Object.keys(m).some(k => k !== 'action' && !(k in ACTIONS[m.action].payload)));
    assert.deepStrictEqual(bad, []);
  });

  await check('[PU4] the script allowlist is written by the popup, through storage: add a domain, remove one', async () => {
    const has = await page.eval(`!!document.getElementById('script-allow-input') && !!document.getElementById('script-allow-add')`);
    assert(has, 'no #script-allow-input / #script-allow-add');
    await page.eval(`document.getElementById('script-allow-input').value = 'example.org';
      document.getElementById('script-allow-input').dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('script-allow-add').click(), 1`);
    const added = await until(async () => (await rec()).sets.find(s => s.items?.scriptAllowlist?.includes('example.org')), 3000, 'no write of example.org');
    assert.strictEqual(added.area, 'local');
    assert(added.items.scriptAllowlist.includes('github.com'), JSON.stringify(added));
    await page.eval(`document.querySelector('#script-allow-list [data-domain="github.com"]').click(), 1`);
    const removed = await until(async () => (await rec()).sets.find(s => s.items?.scriptAllowlist && !s.items.scriptAllowlist.includes('github.com')),
      3000, 'no write without github.com');
    assert(removed.items.scriptAllowlist.includes('example.org'), JSON.stringify(removed));
    const r = await rec();
    assert.deepStrictEqual(r.sent.filter(m => JSON.stringify(m).includes('scriptAllowlist')), [], 'the allowlist went to the worker');
    assert.deepStrictEqual(requests.filter(u => !own(u)), []);
  });

  await check('api: a failure reply throws, so a failed tab listing shows its error, never an empty list', async () => {
    const data = hostileData();
    data.replies.getTabs = { error: 'the worker is gone' };
    const p = await openPopup(data);
    const list = await p.page.eval(`document.getElementById('tab-list')?.textContent || ''`);
    assert(list.includes('the worker is gone'), `the list shows ${JSON.stringify(list)}`);
  });

  // PU3: BASE's popup case. Closed and kept tabs were equally old; closed ones sat idle ~10h, kept ones were visited
  // often. Tabs 11 and 13 sit near the closed ones, 12 near the kept ones; 14 has no tracking
  const disposeIds = async decisions => {
    const now = Date.now();
    const entry = (idleMin, activationCount = 0) => ({ createdAt: now - 700 * MIN, lastVisitedAt: now - idleMin * MIN, activationCount, domain: 'a.test' });
    const data = hostileData();
    data.replies.getTabs = [11, 12, 13, 14].map(id => ({ id, windowId: 1, title: `T${id}`, url: `${site}/t${id}`, favIconUrl: ICON, groupId: -1 }));
    data.storage.local.tabTracking = { 11: entry(700), 12: entry(3, 12), 13: entry(400) };
    data.storage.local.decisionLog = decisions;
    const p = await openPopup(data);
    const ok = await p.page.eval(`!!document.querySelector('[data-view="disposable"]')`);
    assert(ok, 'no Dispose view ([data-view="disposable"])');
    await p.page.eval(`document.querySelector('[data-view="disposable"]').click(), 1`);
    await sleep(300);
    // A row's buttons may carry its id too: each id once, in row order
    return p.page.eval(`[...new Set([...document.querySelectorAll('#tab-list [data-tab-id]')].map(e => +e.dataset.tabId))]`);
  };
  const decision = (outcome, idleMinutes, activationCount) => ({ outcome, features: { ageMinutes: 700, idleMinutes, activationCount } });
  const n = RULES.coldStart.decisions;
  const kept = Array.from({ length: 10 }, (_, i) => decision('kept', 5 + i, 12));
  const closed = Array.from({ length: n - kept.length }, (_, i) => decision('closed', 600 + i, 0));
  await check(`[PU3] the Dispose view follows the shared classifier: nothing under the cold start (${n} decisions, rules.json)`, async () => {
    assert.deepStrictEqual(await disposeIds([...closed, ...kept.slice(1)]), []);
  });
  await check('[PU3] at the cold start, the tabs nearer the closed centroid than the threshold, most likely first (BASE: 11, 13)', async () => {
    assert.deepStrictEqual(await disposeIds([...closed, ...kept]), [11, 13]);
  });
  await check('[PU3] one outcome only, however many decisions: nothing', async () => {
    assert.deepStrictEqual(await disposeIds([...closed, ...closed]), []);
  });
} catch (e) {
  failures.push(`setup: ${e.message}`);
  console.log(`FAIL setup\n  ${e.stack}`);
} finally {
  cdp?.close();
  chrome.close();
}
if (failures.length) {
  console.log(`popup.test: ${failures.length} check(s) failed`);
  process.exit(1);
}
console.log('popup.test OK');
process.exit(0);
