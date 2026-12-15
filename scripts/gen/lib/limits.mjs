// limits.json's values (scripts/gen/contract.mjs's helpers): a value, min or max may be an expression over other limits
// (+ - * / and parentheses).
import { SOURCES, isPlainObject } from './types.mjs';

const TOKEN = /\s*(\d+(?:\.\d+)?|[A-Z][A-Z0-9_]*|[-+*/()])/y;

function tokenize(expr) {
  const tokens = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < expr.length) {
    const at = TOKEN.lastIndex;
    const m = TOKEN.exec(expr);
    if (!m) {
      if (!expr.slice(at).trim()) break;
      throw new Error(`bad expression ${JSON.stringify(expr)} at ${JSON.stringify(expr.slice(at))}`);
    }
    tokens.push(m[1]);
  }
  return tokens;
}

// The value of an expression; lookup(name) gives another limit's value
export function evalExpression(expr, lookup) {
  const tokens = tokenize(expr);
  let i = 0;
  const peek = () => tokens[i];
  const factor = () => {
    const t = tokens[i++];
    if (t === undefined) throw new Error(`bad expression ${JSON.stringify(expr)}: it ends too early`);
    if (t === '-') return -factor();
    if (t === '(') {
      const v = sum();
      if (tokens[i++] !== ')') throw new Error(`bad expression ${JSON.stringify(expr)}: missing )`);
      return v;
    }
    if (/^\d/.test(t)) return Number(t);
    if (/^[A-Z]/.test(t)) return lookup(t);
    throw new Error(`bad expression ${JSON.stringify(expr)}: unexpected ${JSON.stringify(t)}`);
  };
  const product = () => {
    let v = factor();
    while (peek() === '*' || peek() === '/') v = tokens[i++] === '*' ? v * factor() : v / factor();
    return v;
  };
  const sum = () => {
    let v = product();
    while (peek() === '+' || peek() === '-') v = tokens[i++] === '+' ? v + product() : v - product();
    return v;
  };
  const v = sum();
  if (i !== tokens.length) throw new Error(`bad expression ${JSON.stringify(expr)}: unexpected ${JSON.stringify(tokens[i])}`);
  return v;
}

// limits.json with every value, min and max as a number: { NAME: { value, min?, max?, doc } }; throws on a bad entry or a cycle
export function resolveLimits(limits) {
  if (!isPlainObject(limits)) throw new Error(`${SOURCES.limits}: not an object of limits`);
  const done = {}, visiting = new Set();
  const value = name => {
    if (name in done) return done[name].value;
    const entry = limits[name];
    if (!isPlainObject(entry)) throw new Error(`limit ${name}: unknown`);
    if (visiting.has(name)) throw new Error(`limit ${name}: its value refers to itself`);
    visiting.add(name);
    const num = (v, what) => {
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      if (typeof v === 'string') {
        const n = evalExpression(v, value);
        if (!Number.isFinite(n)) throw new Error(`limit ${name}: ${what} ${JSON.stringify(v)} is not a finite number`);
        return n;
      }
      throw new Error(`limit ${name}: ${what} must be a number or an expression over other limits`);
    };
    const out = { value: num(entry.value, 'value') };
    for (const k of ['min', 'max']) if (k in entry) out[k] = num(entry[k], k);
    out.doc = entry.doc;
    visiting.delete(name);
    done[name] = out;
    return out.value;
  };
  for (const name of Object.keys(limits)) value(name);
  return Object.fromEntries(Object.keys(limits).map(n => [n, done[n]]));
}
