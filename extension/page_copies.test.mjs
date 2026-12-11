// Run: node extension/page_copies.test.mjs
// page.js functions run inside web pages (serialized with Function.toString), so each carries its own copy of the
// shadow-DOM walkers and the clickable-element list. This keeps every copy identical, so a fix reaches all of them.
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('./src/page.js', import.meta.url), 'utf8');

// Every `const NAME = ...` statement in page.js, whitespace collapsed: from its line to the line where the braces
// balance and the statement ends with ';'
function copies(name) {
  const lines = src.split('\n');
  const out = [];
  lines.forEach((line, i) => {
    if (!line.trimStart().startsWith(`const ${name} = `)) return;
    let depth = 0, text = '';
    for (let j = i; j < lines.length; j++) {
      text += lines[j] + '\n';
      depth += (lines[j].match(/\{/g) || []).length - (lines[j].match(/\}/g) || []).length;
      if (depth === 0 && lines[j].trimEnd().endsWith(';')) break;
    }
    out.push(text.replace(/\s+/g, ' ').trim());
  });
  return out;
}

// name -> how many in-page functions carry a copy
const EXPECTED = { deepAll: 4, pick: 3, deepQuery: 4, CLICKABLE: 2 };
for (const [name, n] of Object.entries(EXPECTED)) {
  const found = copies(name);
  assert.strictEqual(found.length, n, `${name}: expected ${n} copies in page.js, found ${found.length}`);
  for (const c of found.slice(1)) assert.strictEqual(c, found[0], `${name} copies differ:\n${found[0]}\n---\n${c}`);
}
console.log(`page copies OK (${Object.entries(EXPECTED).map(([k, n]) => `${k} x${n}`).join(', ')})`);
