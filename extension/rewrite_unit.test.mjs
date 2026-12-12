// Run: node extension/rewrite_unit.test.mjs
// Runs every browserless test under extension/test/unit/ (spec §4.1's layout), one child process each, in name order,
// and fails when any does: scripts/test.sh's js target finds tests only at extension/*.test.mjs. Delete this file once
// test.sh globs extension/test/** itself (WS6), or they run twice.
import console from 'node:console';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const DIR = join(dirname(fileURLToPath(import.meta.url)), 'test', 'unit');
const tests = existsSync(DIR) ? readdirSync(DIR).filter(f => f.endsWith('.test.mjs')).sort() : [];
if (!tests.length) { console.log('FAIL no tests in extension/test/unit'); process.exit(1); }
const failed = tests.filter(t => {
  console.log(`== extension/test/unit/${t}`);
  return spawnSync(process.execPath, [join(DIR, t)], { stdio: 'inherit' }).status !== 0;
});
if (failed.length) { console.log(`FAIL ${failed.join(', ')}`); process.exit(1); }
console.log(`rewrite_unit OK (${tests.length} files)`);
