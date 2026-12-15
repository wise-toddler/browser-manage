// The contract validator (CT2; scripts/gen/contract.mjs's helpers): every problem with contract/*.json as text, shapes,
// names that refer to nothing, and the timeout-budget invariants BU1-BU5 (spec §3.2), before anything is written.
import { SLACK_S, budgetS, ownSeconds, samplePayloads } from './budget.mjs';
import { resolveLimits } from './limits.mjs';
import { SOURCES, finite, isName, isPlainObject, parseType } from './types.mjs';

const ACTION_KEYS = ['budget', 'focus', 'inPage', 'payload', 'reply', 'resend', 'source', 'worstCase'];
const SUB_ACTION_KEYS = ['domLimits', 'focus', 'honors', 'input', 'navigation', 'reported', 'tabLevel'];
const SOURCES_OK = ['native', 'popup', 'both'];
const BUDGET_BASES = ['DEFAULT_S', 'ACTION_S', 'SHOT_S', 'CDP_S'];
const RULE_KEYS = [
  'browserPage', 'newTabUrls', 'hogPatterns', 'featureKeys', 'coldStart', 'disposeThreshold', 'highConfidenceDecisions',
  'staleHours', 'handleName', 'profileName', 'scriptAllowlistDefault', 'failureFields', 'wireProtocol',
];

// Every problem with the contract, as text (empty when it is sound): shapes, names that refer to nothing, and BU1-BU5
export function validateContract(c) {
  const problems = [];
  const bad = (where, why) => problems.push(`${where}: ${why}`);
  for (const [key, rel] of Object.entries(SOURCES)) if (!isPlainObject(c?.[key])) bad(rel, 'must be a JSON object');
  if (problems.length) return problems;
  let lim = null;
  try { lim = resolveLimits(c.limits); } catch (e) { bad(SOURCES.limits, e.message); }
  if (lim) checkLimits(c.limits, lim, bad);
  for (const [name, a] of Object.entries(c.actions)) checkAction(name, a, lim, bad);
  checkSubActions(c, bad);
  checkRules(c.rules, bad);
  if (lim && !problems.length) checkInvariants(c, lim, bad);
  return problems;
}

function checkLimits(raw, lim, bad) {
  const flat = new Set(Object.keys(raw));
  for (const [name, entry] of Object.entries(raw)) {
    const where = `${SOURCES.limits}: ${name}`;
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) bad(where, 'the name must be UPPER_SNAKE_CASE');
    const extra = Object.keys(entry).filter(k => !['value', 'min', 'max', 'doc'].includes(k));
    if (extra.length) bad(where, `unknown keys ${extra.join(', ')} (value, min, max, doc)`);
    // One line: it becomes a // and # comment in the generated files
    if (typeof entry.doc !== 'string' || !entry.doc.trim() || /[\r\n]/.test(entry.doc)) bad(where, 'needs a doc of one line');
    const r = lim[name];
    if ('min' in r && r.min > r.value) bad(where, `min ${r.min} is above value ${r.value}`);
    if ('max' in r && r.max < r.value) bad(where, `max ${r.max} is below value ${r.value}`);
    for (const k of ['min', 'max']) if (k in r && flat.has(`${name}_${k.toUpperCase()}`)) bad(where, `${name}_${k.toUpperCase()} is also a limit's name`);
  }
}

function checkType(where, spec, bad) {
  try { parseType(spec); return true; } catch (e) { bad(where, e.message); return false; }
}

function checkAction(name, a, lim, bad) {
  const where = `${SOURCES.actions}: ${name}`;
  if (!isName(name)) bad(where, 'the name must be a camelCase identifier');
  if (!isPlainObject(a)) { bad(where, 'must be an object'); return; }
  const keys = Object.keys(a).sort();
  if (keys.join() !== ACTION_KEYS.join()) bad(where, `needs exactly ${ACTION_KEYS.join(', ')} (has ${keys.join(', ')})`);
  if (!isPlainObject(a.payload)) { bad(where, 'payload must be an object of key: type'); return; }
  for (const [k, t] of Object.entries(a.payload)) checkType(`${where}: payload.${k}`, t, bad);
  const has = k => Object.hasOwn(a.payload, k);
  if (!SOURCES_OK.includes(a.source)) bad(where, `source must be one of ${SOURCES_OK.join(', ')}`);
  checkInPage(where, a.inPage, has, bad);
  if (!(a.resend === 'safe' || a.resend === 'unsafe' || (isPlainObject(a.resend) && Object.keys(a.resend).join() === 'safeUnless'
    && has(a.resend.safeUnless)))) bad(where, 'resend must be "safe", "unsafe" or {"safeUnless": <payload key>}');
  if (!(a.focus === null || (isPlainObject(a.focus) && Object.keys(a.focus).join() === 'whenKey' && has(a.focus.whenKey)))) {
    bad(where, 'focus must be null or {"whenKey": <payload key>}');
  }
  checkBudget(`${where}: budget`, a.budget, has, lim, bad, true);
  checkBudget(`${where}: worstCase`, a.worstCase, has, lim, bad, false);
  checkReply(`${where}: reply`, a.reply, bad);
}

function checkInPage(where, v, has, bad) {
  if (v === true || v === false) return;
  const k = isPlainObject(v) ? Object.keys(v) : [];
  if (k.length === 1 && k[0] === 'anyKey' && Array.isArray(v.anyKey) && v.anyKey.length && v.anyKey.every(has)) return;
  if (k.length === 1 && k[0] === 'equals' && isPlainObject(v.equals) && Object.keys(v.equals).length
    && Object.keys(v.equals).every(has)) return;
  if (k.length === 1 && k[0] === 'subAction' && v.subAction === 'notTabLevel' && has('action')) return;
  bad(where, 'inPage must be true, false, {"anyKey": [payload keys]}, {"equals": {payload key: value}} or {"subAction": "notTabLevel"}');
}

function checkTerms(where, terms, has, lim, bad) {
  if (!Array.isArray(terms)) { bad(where, 'plusMs must be a list'); return; }
  for (const t of terms) {
    if (typeof t === 'string') { if (!has(t)) bad(where, `plusMs key ${t} is not a payload key`); continue; }
    if (!isPlainObject(t) || !has(t.key)) { bad(where, `plusMs term ${JSON.stringify(t)} needs a payload key`); continue; }
    const extra = Object.keys(t).filter(k => !['key', 'limit', 'upTo', 'when', 'nonPositive', 'default'].includes(k));
    if (extra.length) bad(where, `plusMs term ${t.key}: unknown keys ${extra.join(', ')}`);
    if (t.limit && t.upTo) bad(where, `plusMs term ${t.key}: limit or upTo, not both`);
    if ('nonPositive' in t && !(t.limit && t.nonPositive === 'default')) bad(where, `plusMs term ${t.key}: nonPositive is "default", with limit only`);
    if ('default' in t && !(t.upTo && lim && t.default in lim)) bad(where, `plusMs term ${t.key}: default is a limit, with upTo only`);
    if (t.limit && lim && !(t.limit in lim && 'min' in lim[t.limit] && 'max' in lim[t.limit])) {
      bad(where, `plusMs term ${t.key}: limit ${t.limit} must be a limit with min and max`);
    }
    if (t.upTo && lim && !(t.upTo in lim)) bad(where, `plusMs term ${t.key}: upTo ${t.upTo} is not a limit`);
    if (t.when && !(isPlainObject(t.when) && Object.keys(t.when).every(has))) bad(where, `plusMs term ${t.key}: when needs payload keys`);
  }
}

function checkBudget(where, b, has, lim, bad, isBudget) {
  if (!isPlainObject(b)) { bad(where, 'must be an object'); return; }
  const allowed = isBudget ? ['base', 'plusMs', 'plusS', 'transferIf', 'perItem', 'maxS'] : ['s', 'plusMs', 'plusS', 'slackS', 'note'];
  const extra = Object.keys(b).filter(k => !allowed.includes(k));
  if (extra.length) bad(where, `unknown keys ${extra.join(', ')} (${allowed.join(', ')})`);
  const isLimit = n => !lim || n in lim;
  if (isBudget && !BUDGET_BASES.includes(b.base)) bad(where, `base must be one of ${BUDGET_BASES.join(', ')}`);
  if (isBudget && !isLimit(b.base)) bad(where, `base ${b.base} is not a limit`);
  if ('s' in b && !(Array.isArray(b.s) && b.s.every(n => typeof n === 'string' && isLimit(n)))) bad(where, 's must be a list of limits');
  if ('plusMs' in b) checkTerms(where, b.plusMs, has, lim, bad);
  if ('plusS' in b && !(finite(b.plusS) && b.plusS >= 0)) bad(where, 'plusS must be a number >= 0');
  if ('transferIf' in b && !(b.transferIf === true || has(b.transferIf))) bad(where, 'transferIf must be true or a payload key');
  if ('perItem' in b && !(isPlainObject(b.perItem) && has(b.perItem.key)
    && (finite(b.perItem.s) || (typeof b.perItem.s === 'string' && isLimit(b.perItem.s))))) {
    bad(where, 'perItem must be {"key": <payload key>, "s": <seconds or a limit>}');
  }
  if ('maxS' in b && !(typeof b.maxS === 'string' && isLimit(b.maxS))) bad(where, 'maxS must be a limit');
  if ('note' in b && typeof b.note !== 'string') bad(where, 'note must be text');
  // A BU1 exception: less slack than SLACK_S, only with a note saying why
  if ('slackS' in b && !(finite(b.slackS) && b.slackS >= 0 && b.slackS < SLACK_S && typeof b.note === 'string' && b.note.trim())) {
    bad(where, `slackS (a BU1 exception) must be a number in 0..${SLACK_S} with a note saying why`);
  }
}

function checkReply(where, r, bad) {
  if (!isPlainObject(r) || typeof r.is !== 'string') { bad(where, 'must be {"is": <type>, "fields"?: {...}}'); return; }
  const extra = Object.keys(r).filter(k => !['is', 'fields'].includes(k));
  if (extra.length) bad(where, `unknown keys ${extra.join(', ')} (is, fields)`);
  if (!checkType(`${where}.is`, r.is, bad)) return;
  if (!('fields' in r)) return;
  if (!['obj', 'list<obj>'].includes(r.is)) bad(where, 'fields only go with "is": "obj" or "list<obj>"');
  if (!isPlainObject(r.fields)) { bad(where, 'fields must be an object of key: type'); return; }
  for (const [k, t] of Object.entries(r.fields)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) bad(`${where}.fields.${k}`, 'must be an identifier');
    checkType(`${where}.fields.${k}`, t, bad);
  }
}

function checkSubActions(c, bad) {
  const actionPayload = c.actions.action?.payload;
  if (!isPlainObject(actionPayload)) { bad(SOURCES.subActions, 'actions.json needs the "action" action (browser_action)'); return; }
  if (!Object.keys(c.subActions).length) bad(SOURCES.subActions, 'has no sub-actions');
  for (const [name, s] of Object.entries(c.subActions)) {
    const where = `${SOURCES.subActions}: ${name}`;
    if (!isName(name)) bad(where, 'the name must be a camelCase identifier');
    if (!isPlainObject(s)) { bad(where, 'must be an object'); continue; }
    const keys = Object.keys(s).sort();
    if (keys.join() !== SUB_ACTION_KEYS.join()) bad(where, `needs exactly ${SUB_ACTION_KEYS.join(', ')} (has ${keys.join(', ')})`);
    for (const t of ['input', 'tabLevel', 'navigation', 'reported', 'focus']) if (typeof s[t] !== 'boolean') bad(where, `${t} must be true or false`);
    checkHonors(where, s, actionPayload, bad);
  }
}

function checkHonors(where, s, actionPayload, bad) {
  const h = s.honors;
  if (!isPlainObject(h) || Object.keys(h).sort().join() !== 'cdp,dom') { bad(where, 'honors must be {"cdp": [...], "dom": [...] or null}'); return; }
  const list = (v, what) => {
    if (!Array.isArray(v) || new Set(v).size !== v.length) { bad(where, `honors.${what} must be a list of distinct fields`); return []; }
    for (const f of v) if (!Object.hasOwn(actionPayload, f)) bad(where, `honors.${what}: ${f} is not a payload key of "action"`);
    return v;
  };
  const cdp = list(h.cdp, 'cdp');
  const limits = s.domLimits;
  if (!isPlainObject(limits) || !Object.values(limits).every(r => typeof r === 'string' && r.trim())) {
    bad(where, 'domLimits must be an object of field: reason');
    return;
  }
  if (h.dom === null) {
    if (Object.keys(limits).join() !== '*') bad(where, 'with honors.dom null (unavailable without the debugger), domLimits must be {"*": reason}');
    return;
  }
  const dom = list(h.dom, 'dom');
  for (const f of dom) if (!cdp.includes(f)) bad(where, `honors.dom has ${f}, which honors.cdp lacks`);
  const cdpOnly = cdp.filter(f => !dom.includes(f)).sort();
  const listed = Object.keys(limits).sort();
  if (cdpOnly.join() !== listed.join()) {
    bad(where, `domLimits must name exactly the cdp-only fields [${cdpOnly.join(', ')}], not [${listed.join(', ')}]`);
  }
}

function checkRules(r, bad) {
  const where = SOURCES.rules;
  const missing = RULE_KEYS.filter(k => !(k in r));
  if (missing.length) { bad(where, `missing ${missing.join(', ')}`); return; }
  const strings = v => Array.isArray(v) && v.length && v.every(x => typeof x === 'string' && x) && new Set(v).size === v.length;
  const regex = (what, src) => { try { new RegExp(src); } catch (e) { bad(where, `${what} is not a regex: ${e.message}`); } };
  if (!isPlainObject(r.browserPage) || typeof r.browserPage.pattern !== 'string' || !Array.isArray(r.browserPage.except)) {
    bad(where, 'browserPage must be {"pattern": regex, "except": [urls]}');
  } else regex('browserPage.pattern', r.browserPage.pattern);
  for (const k of ['newTabUrls', 'featureKeys', 'scriptAllowlistDefault', 'failureFields']) if (!strings(r[k])) bad(where, `${k} must be a list of distinct strings`);
  if (Array.isArray(r.failureFields) && r.failureFields.includes('error')) bad(where, 'failureFields lists the fields beside "error", not "error" itself');
  if (!isPlainObject(r.hogPatterns) || !Object.values(r.hogPatterns).every(v => typeof v === 'string')) bad(where, 'hogPatterns must be {pattern: reason}');
  if (!isPlainObject(r.coldStart) || !Number.isInteger(r.coldStart.decisions) || !Number.isInteger(r.coldStart.minPerOutcome)) {
    bad(where, 'coldStart must be {"decisions": int, "minPerOutcome": int}');
  }
  if (!(finite(r.disposeThreshold) && r.disposeThreshold > 0 && r.disposeThreshold < 1)) bad(where, 'disposeThreshold must be in 0..1');
  for (const k of ['highConfidenceDecisions', 'staleHours']) if (!(finite(r[k]) && r[k] > 0)) bad(where, `${k} must be a number > 0`);
  if (!(Number.isInteger(r.wireProtocol) && r.wireProtocol > 0)) bad(where, 'wireProtocol must be an integer > 0');
  if (!isPlainObject(r.handleName) || typeof r.handleName.pattern !== 'string') bad(where, 'handleName must be {"pattern": regex}');
  else regex('handleName.pattern', r.handleName.pattern);
  if (!isPlainObject(r.profileName) || typeof r.profileName.drop !== 'string' || !Number.isInteger(r.profileName.maxLength)) {
    bad(where, 'profileName must be {"drop": regex, "maxLength": int}');
  } else regex('profileName.drop', r.profileName.drop);
}

function checkInvariants(c, lim, bad) {
  const need = ['LOAD_WAIT_S', 'MAX_TIMEOUT_S', 'TRANSFER_S', 'PENDING_TTL_S', 'WAIT_SLICE_MS', 'CDP_S', 'WAIT_MAX_MS',
    'DOWNLOAD_MAX_BYTES', 'FIELDS_ROOM_BYTES', 'MAX_FROM_EXTENSION_BYTES', 'UPLOAD_FALLBACK_MAX', 'MAX_TO_EXTENSION_BYTES'];
  const missing = need.filter(n => !(n in lim));
  if (missing.length) { bad(SOURCES.limits, `the invariants need ${missing.join(', ')}`); return; }
  const v = n => lim[n].value;
  // BU1: every action's IPC wait outlasts its extension worst case (plus the load wait when in the page) by SLACK_S, or by
  // the worst case's own slackS (a documented exception)
  for (const [name, a] of Object.entries(c.actions)) {
    const load = a.inPage === false ? 0 : v('LOAD_WAIT_S');
    const slack = a.worstCase.slackS ?? SLACK_S;
    for (const p of samplePayloads(a, lim)) {
      const wait = budgetS(c, lim, name, p), worst = ownSeconds(a.worstCase, p, lim) + load + slack;
      if (wait < worst) bad(`${SOURCES.actions}: ${name}`, `BU1: budget ${wait}s < worst case + ${slack}s = ${worst}s for payload ${JSON.stringify(p)}`);
    }
  }
  // BU2: the host keeps a request's bookkeeping longer than any client waits
  if (!(v('PENDING_TTL_S') > v('MAX_TIMEOUT_S'))) bad(SOURCES.limits, 'BU2: PENDING_TTL_S must be > MAX_TIMEOUT_S');
  // BU3: a wait_for slice's IPC wait fits the cap, and a slice fits one waitFor call
  const slice = v('WAIT_SLICE_MS') / 1000 + v('CDP_S') + SLACK_S + v('LOAD_WAIT_S');
  if (slice > v('MAX_TIMEOUT_S')) bad(SOURCES.limits, `BU3: a wait_for slice's IPC wait ${slice}s is over MAX_TIMEOUT_S`);
  if (v('WAIT_SLICE_MS') > v('WAIT_MAX_MS')) bad(SOURCES.limits, 'BU3: WAIT_SLICE_MS must be <= WAIT_MAX_MS');
  // BU4, BU5: base64 of the largest file plus the other fields fits one native message, each way
  const b64 = n => Math.ceil(n / 3) * 4 + v('FIELDS_ROOM_BYTES');
  if (b64(v('DOWNLOAD_MAX_BYTES')) > v('MAX_FROM_EXTENSION_BYTES')) bad(SOURCES.limits, 'BU4: a DOWNLOAD_MAX_BYTES file does not fit one message from the extension');
  if (b64(v('UPLOAD_FALLBACK_MAX')) > v('MAX_TO_EXTENSION_BYTES')) bad(SOURCES.limits, 'BU5: UPLOAD_FALLBACK_MAX bytes do not fit one message to the extension');
}
