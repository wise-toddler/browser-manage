// Run: node extension/observe.test.mjs
// The change report's diff (diffState), pure: snapshots in, `changed` out. No chrome stub needed.
import assert from 'node:assert';

const { diffState } = await import('./src/observe.js');

const page = (extra = {}) => ({ url: 'https://bank.example.com/home', title: 'Home', dialogs: [], notes: ['heading "Home"'], target: null,
  focus: null, elements: 10, text: 500, ...extra });

// Nothing changed at all
assert.deepStrictEqual(diffState(page(), page()), { nothing: true });

// A navigation: url and title, only what the new page shows counts (no disappeared, no element/text deltas)
let ch = diffState(page(), page({ url: 'https://bank.example.com/statements', title: 'Statements', notes: ['heading "Statements"', 'heading "2026"'],
  elements: 40, text: 9000, focus: 'input#q' }));
assert.deepStrictEqual(ch, {
  url: { from: 'https://bank.example.com/home', to: 'https://bank.example.com/statements' },
  title: { from: 'Home', to: 'Statements' },
  appeared: ['heading "Statements"', 'heading "2026"'],
});
console.log('PASS navigation: url, title, appeared only');

// An in-page anchor (only the #fragment changes) is the same document: the url change is reported, and only what
// really changed on the page
const docs = (hash, extra = {}) => page({ url: `https://x.example/docs#${hash}`, notes: ['heading "Intro"', 'heading "API"'], ...extra });
ch = diffState(docs('intro'), docs('api'));
assert.deepStrictEqual(ch, { url: { from: 'https://x.example/docs#intro', to: 'https://x.example/docs#api' } });
ch = diffState(docs('intro'), docs('api', { notes: ['heading "API"'], elements: 12 }));
assert.deepStrictEqual(ch, { url: { from: 'https://x.example/docs#intro', to: 'https://x.example/docs#api' }, disappeared: ['heading "Intro"'], elements: 2 });
console.log('PASS hash-only url change: same document');

// A click that opens a dialog, shows an alert, moves focus and adds elements
ch = diffState(page(), page({ dialogs: ['Download statement'], notes: ['alert "Choose a format"', 'heading "Home"'], focus: 'button "PDF"', elements: 24, text: 530 }));
assert.deepStrictEqual(ch, { dialog_opened: ['Download statement'], appeared: ['alert "Choose a format"'], focus: 'button "PDF"', elements: 14, text: 30 });
// ... and closing it again; a text change of 20 chars or less isn't mentioned
ch = diffState(page({ dialogs: ['Download statement'], notes: ['alert "Saved"', 'heading "Home"'] }), page({ text: 515, elements: 8 }));
assert.deepStrictEqual(ch, { dialog_closed: ['Download statement'], disappeared: ['alert "Saved"'], elements: -2 });
// Text lost counts like text gained: a list that emptied is reported as a negative delta
ch = diffState(page(), page({ text: 120, elements: 4 }));
assert.deepStrictEqual(ch, { elements: -6, text: -380 });
console.log('PASS dialogs, alerts, focus, element and text deltas');

// Counted, not set-wise: one of two equal headings gone is one disappeared
ch = diffState(page({ notes: ['heading "A"', 'heading "A"'] }), page({ notes: ['heading "A"'] }));
assert.deepStrictEqual(ch, { disappeared: ['heading "A"'] });

// The target element: aria and checked state, value length, removal
ch = diffState(page({ target: { 'aria-expanded': 'false' } }), page({ target: { 'aria-expanded': 'true' } }));
assert.deepStrictEqual(ch, { target: 'aria-expanded false→true' });
ch = diffState(page({ target: { checked: false } }), page({ target: { checked: true } }));
assert.deepStrictEqual(ch, { target: 'checked false→true' });
ch = diffState(page({ target: { value_length: 0 } }), page({ target: { value_length: 6 }, text: 506 }));
assert.deepStrictEqual(ch, { target: 'value 0→6 chars' });
ch = diffState(page({ target: { 'aria-pressed': 'false' } }), page({ target: null }));
assert.deepStrictEqual(ch, { target: 'removed from the page' });
console.log('PASS target state: aria, checked, value length, removed');

// Heard during the action: a JS dialog and tabs it opened
ch = diffState(page(), page(), { jsDialog: { type: 'confirm', message: 'Delete it?' }, newTabs: [{ tab_id: 813, url: 'https://bank.example.com/pdf' }] });
assert.deepStrictEqual(ch, { js_dialog: { type: 'confirm', message: 'Delete it?' }, new_tabs: [{ tab_id: 813, url: 'https://bank.example.com/pdf' }] });

// A snapshot that failed: unknown with the reason, never nothing; what the tab itself says (url, title) still counts
ch = diffState(page(), { url: 'https://bank.example.com/home', title: 'Home', failed: 'the page did not answer within 1500ms (a frozen or busy tab)' });
assert.deepStrictEqual(ch, { unknown: 'the page did not answer within 1500ms (a frozen or busy tab)' });
ch = diffState({ url: 'https://a.example/', title: 'A', failed: 'a JS dialog blocks the page' }, page());
assert.deepStrictEqual(Object.keys(ch), ['url', 'title', 'appeared'], 'a failed old page does not matter after a navigation');
ch = diffState(page(), null, { closed: true, newTabs: [{ tab_id: 9, url: 'https://x.example/' }] });
assert.deepStrictEqual(ch, { new_tabs: [{ tab_id: 9, url: 'https://x.example/' }], unknown: 'the tab closed during the action' });
console.log('PASS js dialog, new tabs, failed snapshot, closed tab');

// Caps: at most 5 items per list, each at most 80 chars
const many = Array.from({ length: 9 }, (_, i) => `heading "${'x'.repeat(100)}${i}"`);
ch = diffState(page(), page({ notes: ['heading "Home"', ...many], dialogs: many }));
assert.strictEqual(ch.appeared.length, 5);
assert.strictEqual(ch.dialog_opened.length, 5);
assert.ok([...ch.appeared, ...ch.dialog_opened].every(s => s.length === 80 && s.endsWith('…')), JSON.stringify(ch));
ch = diffState(page({ url: 'https://a.example/' + 'p'.repeat(200) }), page({ url: 'https://b.example/' }), { newTabs: Array.from({ length: 7 }, (_, i) => ({ tab_id: i, url: 'u' })) });
assert.strictEqual(ch.new_tabs.length, 5);
console.log('PASS caps: 5 items, 80 chars');

console.log('observe OK');
