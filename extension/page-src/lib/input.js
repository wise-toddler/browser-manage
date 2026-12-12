// domAction's units: the DOM-level (synthetic event) form of each input sub-action, one helper each
import { DIALOG_SEL, pick } from './dom.js';

// domAction's element: the selector's best match, else the element at x,y, else the focused one
export const domTarget = p => {
  if (p.selector) return pick(p.selector);
  return p.x != null ? document.elementFromPoint(p.x, p.y) : document.activeElement;
};

// scroll: the element (selector), else the window, else the page's largest scrollable box
export const domScroll = (p, el) => {
  const dx = p.deltaX || 0, dy = p.deltaY ?? 600;
  if (p.selector && el) { el.scrollBy(dx, dy); return 'ok'; }
  const se = document.scrollingElement, before = se.scrollTop;
  se.scrollBy(dx, dy);
  if (se.scrollTop !== before || !dy) return 'ok';
  // App-shell pages (Grafana, GCP console) scroll an inner container, not the window: use the largest scrollable box
  const box = [...document.querySelectorAll('*')]
    .filter(e => e.scrollHeight > e.clientHeight + 10 && /(auto|scroll)/.test(getComputedStyle(e).overflowY))
    .sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
  // Page fits the viewport: a no-op, same as a wheel event would be
  if (box) box.scrollBy(dx, dy);
  return 'ok';
};

// No target (activeElement is <body>) or a point over nothing: a click there does nothing, so say so instead of ok
// (null: the click has a target, or the caller aimed at body/html on purpose)
export const missedClick = (p, el) => {
  if (p.action !== 'click' || (el !== document.body && el !== document.documentElement)) return null;
  if (/^\s*(body|html)\s*$/i.test(p.selector || '')) return null;
  return `nothing clickable there: the click would land on <${el.tagName.toLowerCase()}> `
    + '(pass a selector, ref, text or x/y on the element itself)';
};

// Which element took a click, so a caller can tell when a selector matched something else
export const clickedName = el => {
  const tid = el.getAttribute('data-testid');
  const inDialog = el.closest(DIALOG_SEL) ? ' (in dialog)' : '';
  return el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (tid ? `[data-testid="${tid}"]` : '') + inDialog;
};

// click: the sequence a mouse sends, not a bare click(): widgets that act on press never see click() alone
// (react-select opens its menu on mousedown). Untrusted, but React and most libraries don't check
export const domClick = (el, double) => {
  el.scrollIntoView({block:'center'});
  const r = el.getBoundingClientRect();
  const base = {
    bubbles: true, cancelable: true, composed: true, view: window, clientX: r.x + r.width / 2,
    clientY: r.y + r.height / 2, button: 0,
  };
  const fire = (type, buttons) => el.dispatchEvent(type.startsWith('pointer')
    ? new PointerEvent(type, { ...base, buttons, pointerType: 'mouse', isPrimary: true, pointerId: 1 })
    : new MouseEvent(type, { ...base, buttons }));
  fire('pointerover', 0); fire('mouseover', 0); fire('pointerdown', 1); fire('mousedown', 1);
  el.focus?.();
  fire('pointerup', 0); fire('mouseup', 0);
  el.click(); if (double) el.dispatchEvent(new MouseEvent('dblclick', {bubbles:true}));
  return { ok: true, hit: clickedName(el) };
};

// type: insertText into the focused element
export const domType = (el, p) => {
  el.focus?.();
  // clear=true: what the field holds is selected first, so the text replaces it (the CDP path sends Cmd/Ctrl+A)
  if (p.clear) {
    if (el.isContentEditable) document.execCommand('selectAll');
    else el.select?.();
  }
  return document.execCommand('insertText', false, p.text) ? 'ok' : 'insertText failed';
};

// key: keydown + keyup with the key as key and code; Enter submits the element's form unless keydown was cancelled
export const domKey = (el, key) => {
  const o = { key, code: key, bubbles: true, cancelable: true };
  const go = el.dispatchEvent(new KeyboardEvent('keydown', o)); el.dispatchEvent(new KeyboardEvent('keyup', o));
  if (go && key === 'Enter' && el.form) el.form.requestSubmit();
  return 'ok';
};

// The element at x,y, followed into open shadow roots
export const deepPoint = (x, y) => {
  let top = document.elementFromPoint(x, y);
  while (top && top.shadowRoot) {
    const inner = top.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === top) break;
    top = inner;
  }
  return top;
};

// An element as selectorCenter names what covers its target: tag, data-testid and the start of its text
export const topName = n => {
  const tid = n.getAttribute('data-testid');
  const text = (n.innerText || '').trim();
  return n.tagName.toLowerCase() + (tid ? `[data-testid="${tid}"]` : '') + (text ? ` "${text.slice(0, 30)}"` : '');
};
