// Budgets (spec §1.2-1.3, §3.2; scripts/gen/contract.mjs's helpers): the IPC wait the server gives an action, and the
// payloads that exercise every term of one.
import { finite } from './types.mjs';

// Seconds of slack an IPC wait keeps over the extension's own worst case (BU1, BU3)
export const SLACK_S = 2;

// clampNumber's rule (the extension's): a finite number (not a bool) clamped into lo..hi, else dflt
export function clampNumber(v, lo, hi, dflt) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(v, lo), hi) : dflt;
}

// One plusMs term's milliseconds for payload p: "key" (its value, 0 when not a number), { key, limit } (clamped into the
// limit's min..max, its value when not a number; nonPositive: "default" also counts a value <= 0 as the limit's value,
// as script.js clamps timeoutMs), { key, upTo } (clamped into 0..the limit; when not a number 0, or the value of the
// limit `default` names); `when: { k: v }` counts it only while every p[k] === v
export function termMs(term, p, lim) {
  if (typeof term === 'string') return finite(p[term]) ? p[term] : 0;
  if (term.when && Object.entries(term.when).some(([k, v]) => p[k] !== v)) return 0;
  const v = p[term.key];
  if (term.limit) {
    const l = lim[term.limit];
    return term.nonPositive === 'default' && !(finite(v) && v > 0) ? l.value : clampNumber(v, l.min, l.max, l.value);
  }
  if (term.upTo) return clampNumber(v, 0, lim[term.upTo].value, term.default ? lim[term.default].value : 0);
  return finite(v) ? v : 0;
}

const seconds = (x, lim) => (typeof x === 'number' ? x : lim[x].value);

// The budget's own seconds for payload p, before extra_s, the load wait and the cap
export function ownSeconds(budget, p, lim) {
  let s = budget.base ? lim[budget.base].value : 0;
  for (const name of budget.s || []) s += lim[name].value;
  for (const term of budget.plusMs || []) s += termMs(term, p, lim) / 1000;
  s += budget.plusS || 0;
  if (budget.transferIf === true || (typeof budget.transferIf === 'string' && p[budget.transferIf])) s += lim.TRANSFER_S.value;
  if (budget.perItem && Array.isArray(p[budget.perItem.key])) s += p[budget.perItem.key].length * seconds(budget.perItem.s, lim);
  if (budget.maxS) s = Math.min(s, lim[budget.maxS].value);
  return s;
}

// The effective IPC wait in seconds of `action` with payload p: its budget, plus extraS (a call site's addition), plus
// LOAD_WAIT_S unless its inPage is false, at most MAX_TIMEOUT_S. limits: resolveLimits' answer
export function budgetS(contract, limits, action, p = {}, extraS = 0) {
  const a = contract.actions[action];
  const load = a.inPage === false ? 0 : limits.LOAD_WAIT_S.value;
  return Math.min(ownSeconds(a.budget, p, limits) + extraS + load, limits.MAX_TIMEOUT_S.value);
}

// Payloads that exercise every term of an action's budget and worst case (absent, 0, the range ends, huge)
export function samplePayloads(a, lim) {
  const choices = {};
  const add = (k, vs) => { choices[k] = [...new Set([...(choices[k] || [undefined]), ...vs])]; };
  for (const b of [a.budget, a.worstCase]) {
    for (const t of b.plusMs || []) {
      const key = typeof t === 'string' ? t : t.key;
      const ref = typeof t === 'string' ? null : lim[t.limit || t.upTo];
      add(key, [0, -1, 1e9, ...(ref ? [ref.value, ref.max ?? ref.value] : [])]);
      for (const [k, v] of Object.entries((typeof t === 'object' && t.when) || {})) add(k, [v, `not-${v}`]);
    }
    if (typeof b.transferIf === 'string') add(b.transferIf, [true]);
    if (b.perItem) add(b.perItem.key, [[], Array(1000).fill(1)]);
  }
  let out = [{}];
  for (const [k, vs] of Object.entries(choices)) {
    out = out.flatMap(p => vs.map(v => (v === undefined ? p : { ...p, [k]: v })));
  }
  return out;
}
