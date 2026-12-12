// Run: node extension/test/component/services-dialog.test.mjs
// services/dialog.js (spec §2.1 L2) on FakeChrome: JS dialogs around browser_action. raceDialog(tabId, action, run(stop))
// races an input against a dialog opening in its tab: the action ends as soon as one opens (a dialog blocks the page, and
// the input with it) and stop.dialog tells the rest of the input not to send; handleDialog answers the open dialog.
// Invariants DG1–DG2.
import assert from 'node:assert';
import { start, someTabs, check, finish, flush, sleep, wire, sameJson, methodsSince } from './platform-kit.mjs';

const world = { tabs: someTabs(1, 12) };
const { fake } = start(world);
const { raceDialog, handleDialog, dialogQuote } = await import('../../src/services/dialog.js');
const cdp = await import('../../src/platform/cdp.js');
await flush(40);

const warningFor = (action, type, message) => `the ${action} opened a ${type} dialog ("${message}"), which blocks the page; `
  + 'answer it with action=dialog accept=true|false';
const eventListeners = () => fake.events.debuggerEvent.fns.length;

await check('[DG1] an input that raises a dialog ends at once, the dialog in its result', async () => {
  const before = eventListeners();
  const t0 = Date.now();
  const r = await raceDialog(1, 'click', async () => {
    fake.openDialog(1, 'confirm', 'Leave the page?');
    return new Promise(() => {});
  });
  assert.ok(Date.now() - t0 < 100, 'waited for the blocked input');
  sameJson(wire(r), { ok: true, warning: warningFor('click', 'confirm', 'Leave the page?') });
  assert.strictEqual(eventListeners(), before, 'the race left its listener');
});

await check('[DG1] an input that finishes first answers its own result', async () => {
  const before = eventListeners();
  const r = await raceDialog(2, 'type', async () => ({ ok: true, typed: 3 }));
  assert.deepStrictEqual(wire(r), { ok: true, typed: 3 });
  assert.strictEqual(eventListeners(), before);
});

await check('[DG1] a dialog in another tab does not end this input', async () => {
  const r = await raceDialog(3, 'key', async () => {
    fake.openDialog(4, 'alert', 'elsewhere');
    await sleep(50);
    return { ok: true, sent: 'Enter' };
  });
  assert.deepStrictEqual(wire(r), { ok: true, sent: 'Enter' });
});

await check('[DG1] the message is quoted up to 120 chars', async () => {
  assert.strictEqual(dialogQuote({ message: 'm'.repeat(300) }), 'm'.repeat(120));
  assert.strictEqual(dialogQuote({}), '');
  const r = await raceDialog(5, 'click', async () => { fake.openDialog(5, 'alert', 'z'.repeat(300)); return new Promise(() => {}); });
  assert.strictEqual(wire(r).warning, warningFor('click', 'alert', 'z'.repeat(120)));
});

await check('[DG2] once a dialog opened, the rest of a guarded input is not sent', async () => {
  const sent = [];
  let seen;
  const r = await raceDialog(6, 'type', async stop => {
    sent.push('first key');
    fake.openDialog(6, 'alert', 'Submitted!');
    await sleep(20);
    seen = stop.dialog;
    if (!stop.dialog) sent.push('second key');
    return { ok: true };
  });
  await sleep(50);
  assert.match(String(wire(r).warning), /opened a alert dialog/);
  assert.deepStrictEqual(sent, ['first key']);
  assert.deepStrictEqual([seen?.type, seen?.message], ['alert', 'Submitted!']);
});

await check('[DG2] without a dialog, stop stays clear for the whole input', async () => {
  const flags = [];
  await raceDialog(7, 'type', async stop => {
    for (let i = 0; i < 3; i++) { flags.push(stop.dialog); await sleep(5); }
    return { ok: true };
  });
  assert.deepStrictEqual(flags.map(Boolean), [false, false, false]);
});

await check('dialog: handleDialog answers the open dialog (accept, prompt text)', async () => {
  await cdp.withDebugger(8, cmd => cmd('Page.enable'));
  fake.openDialog(8, 'prompt', 'Name?');
  const i = fake.log.length;
  const r = wire(await handleDialog(8, { accept: true, text: 'Ada' }));
  assert.deepStrictEqual([r.ok, r.accepted, r.dialog?.type, r.dialog?.message], [true, true, 'prompt', 'Name?']);
  const answered = fake.log.slice(i).find(e => e.method === 'Page.handleJavaScriptDialog');
  assert.ok(answered, String(methodsSince(fake, i)));
  assert.ok(!cdp.getDialog(8));
});

await check('dialog: handleDialog with no dialog says so; a dialog Chrome no longer shows is forgotten', async () => {
  const none = wire(await handleDialog(9, { accept: true }));
  assert.strictEqual(none.error, 'no dialog is open in this tab (or it opened before browser-manage attached to it)');
  // Known from its opening event, but Chrome has closed it meanwhile (the close event was missed)
  fake.cdpEvent(10, 'Page.javascriptDialogOpening', { type: 'alert', message: 'gone' });
  const stale = wire(await handleDialog(10, { accept: false }));
  assert.deepStrictEqual([stale.ok, stale.alreadyClosed], [true, true], JSON.stringify(stale));
  assert.ok(!cdp.getDialog(10), 'the stale dialog keeps failing every call on the tab');
});

finish('services-dialog');
