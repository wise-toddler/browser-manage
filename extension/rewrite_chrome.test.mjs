// Run: node extension/rewrite_chrome.test.mjs   (headless Chrome at process.env.CHROME, passed on to each test)
// Runs every real-browser test under extension/test/chrome/ (spec §4.1's layout), one child process each, one at a time,
// in name order, and fails when any does: scripts/test.sh's chrome target finds tests only at extension/*.test.mjs that
// read process.env.CHROME. Delete this file once test.sh globs extension/test/** itself (WS6), or they run twice.
import console from 'node:console';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const DIR = join(dirname(fileURLToPath(import.meta.url)), 'test', 'chrome');
const tests = existsSync(DIR) ? readdirSync(DIR).filter(f => f.endsWith('.test.mjs')).sort() : [];
if (!tests.length) { console.log('FAIL no tests in extension/test/chrome'); process.exit(1); }
const env = { ...process.env, ...(process.env.CHROME ? { CHROME: process.env.CHROME } : {}) };
const failed = tests.filter(t => {
  console.log(`== extension/test/chrome/${t}`);
  return spawnSync(process.execPath, [join(DIR, t)], { stdio: 'inherit', env }).status !== 0;
});
if (failed.length) { console.log(`FAIL ${failed.join(', ')}`); process.exit(1); }
console.log(`rewrite_chrome OK (${tests.length} files)`);
