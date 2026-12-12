// snapshotPage's units (read_page / find): the role and name tables, the walk, the line format, find's scoring and the
// tree's budget. Plain functions of their inputs, so each can be read on its own; gen-page.mjs copies them into it
import { CLICKABLE, clean } from './dom.js';

// The stable ref an element gets, and the next free ref number (on <html>, so refs stay unique across reads)
export const REF_ATTR = 'data-bm-ref';
export const REF_NEXT_ATTR = 'data-bm-ref-next';
export const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'HEAD', 'SLOT', 'BR', 'WBR']);
export const INTERACTIVE_ROLES = new Set(['link', 'button', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox',
  'option', 'slider', 'spinbutton', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem', 'fileinput',
  'clickable']);
export const NAME_FROM_CONTENT = new Set(['link', 'button', 'heading', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option',
  'treeitem', 'cell', 'columnheader', 'rowheader', 'clickable', 'switch', 'listitem', 'paragraph']);
export const INPUT_ROLES = {
  checkbox: 'checkbox', radio: 'radio', range: 'slider', button: 'button', submit: 'button', reset: 'button',
  image: 'button', file: 'fileinput', search: 'searchbox', number: 'spinbutton'
};
export const TAG_ROLES = {
  BUTTON: 'button', TEXTAREA: 'textbox', OPTION: 'option', NAV: 'navigation', MAIN: 'main', HEADER: 'banner',
  FOOTER: 'contentinfo', ASIDE: 'complementary', FORM: 'form', DIALOG: 'dialog', TABLE: 'table', TR: 'row', TH: 'columnheader',
  TD: 'cell', UL: 'list', OL: 'list', LI: 'listitem', SUMMARY: 'button', DETAILS: 'group', IFRAME: 'iframe', VIDEO: 'video',
  P: 'paragraph', H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading'
};

export const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

export const isHidden = el => {
  if (el.hidden || el.getAttribute('aria-hidden') === 'true') return true;
  if (el.checkVisibility) return !el.checkVisibility({ visibilityProperty: true });
  const cs = getComputedStyle(el);
  return cs.display === 'none' || cs.visibility === 'hidden';
};

export const roleOf = el => {
  const explicit = el.getAttribute('role');
  if (explicit) return explicit.split(/\s+/)[0];
  const tag = el.tagName;
  if (tag === 'A') return el.hasAttribute('href') ? 'link' : null;
  if (tag === 'INPUT') return INPUT_ROLES[(el.type || '').toLowerCase()] || 'textbox';
  if (tag === 'SELECT') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
  if (tag === 'IMG') return el.getAttribute('alt') === '' ? null : 'img';
  if (tag === 'svg' || tag === 'SVG') return el.getAttribute('aria-label') || el.querySelector('title') ? 'img' : null;
  if (TAG_ROLES[tag]) return TAG_ROLES[tag];
  if (el.isContentEditable && el.hasAttribute('contenteditable')) return 'textbox';
  // div/span "buttons" in app UIs (Grafana, GCP): pointer cursor not inherited from a pointer parent
  if (el.hasAttribute('onclick') || (el.hasAttribute('tabindex') && el.tabIndex >= 0)) return 'clickable';
  const parent = el.parentElement;
  if (getComputedStyle(el).cursor === 'pointer' && (!parent || getComputedStyle(parent).cursor !== 'pointer')) return 'clickable';
  return null;
};

export const nameOf = (el, role) => {
  const al = el.getAttribute('aria-label');
  if (al && clean(al)) return clean(al);
  const lb = el.getAttribute('aria-labelledby');
  if (lb) {
    const root = el.getRootNode();
    const t = lb.split(/\s+/).map(id => (root.getElementById ? root.getElementById(id) : null) || document.getElementById(id))
      .filter(Boolean).map(e => e.textContent).join(' ');
    if (clean(t)) return clean(t);
  }
  if (el.labels && el.labels.length) {
    const t = clean([...el.labels].map(l => l.innerText || l.textContent).join(' '));
    if (t) return t;
  }
  if (el.tagName === 'IMG' && el.alt) return clean(el.alt);
  if (role === 'img' && el.querySelector && el.querySelector('title')) return clean(el.querySelector('title').textContent);
  if (role === 'button' && el.tagName === 'INPUT' && el.value) return clean(el.value);
  if (NAME_FROM_CONTENT.has(role)) {
    const t = clean(el.innerText || el.textContent);
    if (t) return t;
  }
  return clean(el.getAttribute('title') || '');
};

export const directText = el => clean([...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join(' '));

export const childrenOf = el => [...(el.shadowRoot ? el.shadowRoot.children : []), ...el.children];

// The candidate nodes under start in document order: {el, depth, role, interactive, text}; mode and filter as
// snapshotPage's options
export const collectNodes = (start, mode, filter) => {
  const nodes = [];
  // named: inside a node whose name comes from its content, so plain text below it is already shown
  const walk = (el, depth, named) => {
    if (!el || SKIP_TAGS.has(el.tagName) || isHidden(el)) return;
    const role = roleOf(el);
    const interactive = INTERACTIVE_ROLES.has(role);
    let include = false, text = '';
    if (interactive) include = true;
    else if (mode === 'find' || filter === 'all') {
      if (role && !['list', 'row', 'group'].includes(role)) include = !named;
      else if (!named) { text = directText(el); include = text.length > 0; }
    }
    if (include) nodes.push({ el, depth, role, interactive, text });
    if (role === 'iframe' || role === 'img') return;
    const nowNamed = named || (include && NAME_FROM_CONTENT.has(role));
    for (const c of childrenOf(el)) walk(c, include ? depth + 1 : depth, nowNamed);
  };
  walk(start, 0, false);
  return nodes;
};

// Refs for this read: of(el) gives an element its ref (a new number when it has none); save() stores the next free
// number for the next read
export const refCounter = () => {
  const root = document.documentElement;
  let next = parseInt(root.getAttribute(REF_NEXT_ATTR) || '1', 10) || 1;
  return {
    of(el) {
      let r = el.getAttribute(REF_ATTR);
      if (!r) { r = String(next++); el.setAttribute(REF_ATTR, r); }
      return r;
    },
    save() { root.setAttribute(REF_NEXT_ATTR, String(next)); },
  };
};

// One node's line: role, name, ref (from refOf) and the states worth knowing, after indent
export const snapshotLine = (n, indent, refOf) => {
  const el = n.el;
  if (!n.role) return `${indent}text "${cut(n.text, 120)}"`;
  const name = cut(n.name || nameOf(el, n.role), 100);
  const bits = [`${indent}${n.role}${name ? ` "${name.replace(/"/g, "'")}"` : ''} [ref=${refOf(el)}]`];
  if (n.role === 'heading') bits.push(`level=${el.getAttribute('aria-level') || el.tagName.slice(1)}`);
  const valued = ['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider', 'listbox'].includes(n.role);
  if ('value' in el && valued && el.value) bits.push(`value="${cut(String(el.value), 60)}"`);
  if (el.placeholder) bits.push(`placeholder="${cut(el.placeholder, name ? 40 : 60)}"`);
  if (el.checked || el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-selected') === 'true') bits.push('checked');
  if (el.disabled || el.getAttribute('aria-disabled') === 'true') bits.push('disabled');
  if (el.getAttribute('aria-expanded')) bits.push(`expanded=${el.getAttribute('aria-expanded')}`);
  if (n.role === 'link') {
    const href = el.getAttribute('href') || '';
    let h = href;
    try { const u = new URL(href, location.href); h = u.origin === location.origin ? u.pathname + u.search : u.href; } catch {}
    bits.push(`href="${cut(h, 80)}"`);
  }
  if (n.role === 'iframe' && el.src) bits.push(`src="${cut(el.src, 80)}"`);
  return bits.join(' ');
};

// find's query words (q: the cleaned, lower-cased query)
export const queryTokens = q => q.split(/[^\p{L}\p{N}]+/u).filter(t => t.length > 1);

// Nothing matched by role and name: plain text the walk skipped (inside a named node, or reported hidden in
// a tab that never painted), listed as its nearest clickable ancestor so the ref can be clicked
export const textFallback = (q, tokens) => {
  const found = [], seen = new Set();
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let t; (t = w.nextNode()) && found.length < 20;) {
    const txt = clean(t.textContent), low = txt.toLowerCase();
    const el = t.parentElement;
    if (!el || SKIP_TAGS.has(el.tagName) || !(low.includes(q) || tokens.every(k => low.includes(k)))) continue;
    let target = el.closest(CLICKABLE);
    if (!target) {
      for (let x = el, up = 0; x && x !== document.body && up < 6; x = x.parentElement, up++) {
        if (getComputedStyle(x).cursor === 'pointer') target = x;
      }
    }
    target ||= el;
    if (seen.has(target)) continue;
    seen.add(target);
    found.push({ n: { el: target, role: roleOf(target) || 'text', name: txt, interactive: false }, score: 0, i: found.length });
  }
  return found;
};

// find: nodes scored by how many query words their role, name and attributes hold; the best 20, as lines (line(n, indent))
export const findResult = (nodes, q, tokens, line) => {
  const scored = [];
  nodes.forEach((n, i) => {
    const name = n.role ? nameOf(n.el, n.role) : n.text;
    const extra = [n.el.getAttribute && n.el.getAttribute('placeholder'), n.el.getAttribute && n.el.getAttribute('title'),
      'value' in n.el && typeof n.el.value === 'string' ? n.el.value : '', n.el.id].filter(Boolean).join(' ');
    const hay = `${n.role || 'text'} ${name} ${extra}`.toLowerCase();
    const squash = hay.replace(/\s+/g, '');
    let hit = 0;
    for (const t of tokens) if (hay.includes(t) || squash.includes(t)) hit++;
    if (!hit) return;
    let score = hit / tokens.length;
    if (hay.includes(q) || squash.includes(q.replace(/\s+/g, ''))) score += 0.5;
    if (n.interactive) score += 0.2;
    scored.push({ n, score, i });
  });
  if (!scored.length) scored.push(...textFallback(q, tokens));
  scored.sort((a, b) => b.score - a.score || a.i - b.i);
  return { matches: scored.length, lines: scored.slice(0, 20).map(s => line(s.n, '')) };
};

// tree: one indented line per node, whole lines up to maxChars
export const treeResult = (nodes, maxChars, line) => {
  const lines = nodes.map(n => line(n, '  '.repeat(n.depth)));
  const total = lines.reduce((sum, l) => sum + l.length + 1, 0);
  const kept = [];
  let used = 0;
  for (const l of lines) {
    if (used + l.length + 1 > maxChars) break;
    kept.push(l);
    used += l.length + 1;
  }
  return { nodes: lines.length, chars: total, truncated: kept.length < lines.length, tree: kept.join('\n') };
};

// The page's url, title and scroll position, in every read_page/find answer
export const pageMeta = () => {
  return {
    url: location.href, title: document.title,
    scroll: {
      y: Math.round(scrollY), height: document.scrollingElement ? document.scrollingElement.scrollHeight : 0, viewport: innerHeight,
    },
  };
};
