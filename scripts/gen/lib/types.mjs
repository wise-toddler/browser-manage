// The contract's files and value shapes, and its type mini-language (scripts/gen/contract.mjs's helpers): parsing a type,
// and writing one as a Python annotation, a JSON Schema or a JSDoc type.

export const SOURCES = {
  actions: 'contract/actions.json', subActions: 'contract/sub_actions.json', limits: 'contract/limits.json', rules: 'contract/rules.json',
};
export const BASIC_TYPES = ['int', 'num', 'str', 'bool', 'obj', 'any', 'null'];

export const isPlainObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
export const isName = s => typeof s === 'string' && /^[a-z][A-Za-z0-9]*$/.test(s);
export const finite = v => typeof v === 'number' && Number.isFinite(v);

// ---------- the type mini-language: int num str bool obj any null, list<T>, a|b, a trailing ? = optional ----------
// Optional means "may be absent, or null" in a payload (BASE sends null for keys it leaves unset) and "may be absent" in a
// reply (a reply field that can be null says so: T|null), as BASE's typed_fields drops a null its shapes don't allow

// A type spec as { optional, alts: [{ kind, item? }] }; throws on a malformed one
export function parseType(spec) {
  if (typeof spec !== 'string' || !spec.trim()) throw new Error(`bad type ${JSON.stringify(spec)}: a non-empty string`);
  const s = spec.trim();
  const optional = s.endsWith('?');
  return { optional, alts: parseUnion(optional ? s.slice(0, -1) : s, spec) };
}

function parseUnion(s, whole) {
  const parts = [];
  let depth = 0, start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '<') depth++;
    else if (s[i] === '>') depth--;
    else if (s[i] === '|' && depth === 0) { parts.push(s.slice(start, i)); start = i + 1; }
    if (depth < 0) throw new Error(`bad type ${JSON.stringify(whole)}: unbalanced <>`);
  }
  if (depth) throw new Error(`bad type ${JSON.stringify(whole)}: unbalanced <>`);
  parts.push(s.slice(start));
  return parts.map(p => parseAlt(p.trim(), whole));
}

function parseAlt(p, whole) {
  if (BASIC_TYPES.includes(p)) return { kind: p };
  const m = /^list<(.+)>$/.exec(p);
  if (m) return { kind: 'list', item: parseUnion(m[1], whole) };
  throw new Error(`bad type ${JSON.stringify(whole)}: unknown part ${JSON.stringify(p)} (int num str bool obj any null list<T>, a|b, ?)`);
}

// A parsed type as a Python annotation (the typing names it needs go into `used`)
export function pyType({ alts }, used, optional = false) {
  const one = a => {
    switch (a.kind) {
      case 'int': return 'int';
      case 'num': return 'float';
      case 'str': return 'str';
      case 'bool': return 'bool';
      case 'obj': used.add('Any'); return 'dict[str, Any]';
      case 'any': used.add('Any'); return 'Any';
      case 'null': return 'None';
      default: return `list[${pyType({ alts: a.item }, used)}]`;
    }
  };
  const types = [...new Set(alts.map(one))];
  if (types.includes('Any')) return 'Any';
  if (optional && !types.includes('None')) types.push('None');
  if (types.length === 1) return types[0];
  if (types.length === 2 && types.includes('None')) { used.add('Optional'); return `Optional[${types.find(t => t !== 'None')}]`; }
  used.add('Union');
  return `Union[${types.join(', ')}]`;
}

// A parsed type as a JSON Schema (FakeExtension checks payloads with these, additionalProperties false)
function jsonSchema({ alts, optional }) {
  const one = a => {
    switch (a.kind) {
      case 'int': return { type: 'integer' };
      case 'num': return { type: 'number' };
      case 'str': return { type: 'string' };
      case 'bool': return { type: 'boolean' };
      case 'obj': return { type: 'object' };
      case 'any': return {};
      case 'null': return { type: 'null' };
      default: return { type: 'array', items: jsonSchema({ alts: a.item, optional: false }) };
    }
  };
  const all = alts.map(one);
  if (optional && !alts.some(a => a.kind === 'null' || a.kind === 'any')) all.push({ type: 'null' });
  return all.length === 1 ? all[0] : { anyOf: all };
}

export function payloadSchema(payload) {
  const props = {}, required = [];
  for (const [k, t] of Object.entries(payload)) {
    const parsed = parseType(t);
    props[k] = jsonSchema(parsed);
    if (!parsed.optional) required.push(k);
  }
  return { type: 'object', properties: props, ...(required.length ? { required } : {}), additionalProperties: false };
}
