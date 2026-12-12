// In-page functions for change reports and settle waits (observe.js)
import { clean, deepActive, shadowRoots } from './lib/dom.js';

// The change report's snapshot (browser_action, upload): url, title, open dialogs, notices (alerts, status and live
// regions, invalid-field messages, h1-h3), the target element's state, the focused element, how many interactive
// elements are shown and the text length; open shadow roots included. Shown means rendered (checkVisibility), not
// aria-hidden: a modal hides the page behind it that way, and that page didn't disappear
export function pageState(targetSel) {
  try {
    const roots = shadowRoots();
    const all = q => roots.flatMap(r => [...r.querySelectorAll(q)]);
    const shown = e => !e.checkVisibility || e.checkVisibility({ visibilityProperty: true });
    const textOf = e => clean(e.innerText || e.textContent);
    const byIds = (e, attr) => clean((e.getAttribute(attr) || '').split(/\s+/).filter(Boolean)
      .map(id => {
        const root = e.getRootNode();
        const x = (root.getElementById && root.getElementById(id)) || document.getElementById(id);
        return x ? x.textContent : '';
      }).join(' '));
    const fieldName = e => clean(e.getAttribute('aria-label')) || (e.labels && e.labels[0] ? clean(e.labels[0].textContent) : '')
      || clean(e.getAttribute('placeholder')) || e.getAttribute('name') || e.tagName.toLowerCase();
    const describe = e => {
      const n = clean(e.getAttribute('aria-label') || e.getAttribute('placeholder') || e.innerText || '').slice(0, 40);
      return e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (n ? ` "${n}"` : '');
    };
    const heading = e => e.querySelector('h1,h2,h3,h4,h5,h6,[role=heading]');
    const dialogs = all('dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]').filter(shown)
      .map(e => clean(e.getAttribute('aria-label')) || byIds(e, 'aria-labelledby') || (heading(e) ? textOf(heading(e)) : '')
        || textOf(e).slice(0, 80) || e.tagName.toLowerCase());
    // Notices most worth hearing first: alerts and status messages, invalid fields, then headings (capped: a feed
    // can have hundreds of h3)
    const notes = [];
    const add = (kind, t) => { t = clean(t); if (t && notes.length < 100) notes.push(`${kind} "${t.slice(0, 200)}"`); };
    for (const e of all('[role=alert],[role=status],[aria-live]:not([aria-live=off])')) {
      if (shown(e)) add(e.getAttribute('role') === 'alert' ? 'alert' : 'status', textOf(e));
    }
    for (const e of all('[aria-invalid=true]')) {
      if (!shown(e)) continue;
      const message = byIds(e, 'aria-errormessage') || byIds(e, 'aria-describedby');
      add('invalid', [fieldName(e), message].filter(Boolean).join(': '));
    }
    for (const e of all('h1,h2,h3,[role=heading][aria-level="1"],[role=heading][aria-level="2"],[role=heading][aria-level="3"]')) {
      if (shown(e)) add('heading', textOf(e));
    }
    let target = null, targetEl = null;
    if (targetSel) {
      try { for (const r of roots) if ((targetEl = r.querySelector(targetSel))) break; } catch { targetEl = null; }
      const el = targetEl;
      if (el) {
        target = {};
        for (const a of ['aria-expanded', 'aria-pressed', 'aria-checked', 'aria-selected']) {
          if (el.hasAttribute(a)) target[a] = el.getAttribute(a);
        }
        if (/^(checkbox|radio)$/.test(el.type) && typeof el.checked === 'boolean') target.checked = el.checked;
        else if (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) target.value_length = String(el.value).length;
      }
    }
    // Focus on the target itself (the clicked button, the field typed into) is no news
    let a = deepActive();
    if (a && a === targetEl) a = null;
    const INTERACTIVE = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=menuitem],'
      + '[role=menuitemcheckbox],[role=menuitemradio],[role=tab],[role=option],[role=checkbox],[role=radio],[role=switch],[role=textbox],'
      + '[role=combobox],[contenteditable=""],[contenteditable=true]';
    return {
      url: location.href, title: document.title, dialogs, notes, target,
      focus: a && a !== document.body && a !== document.documentElement ? describe(a) : null,
      elements: all(INTERACTIVE).filter(shown).length, text: document.body ? document.body.innerText.length : 0,
    };
  } catch (e) {
    return { error: `page snapshot failed: ${e && e.message}` };
  }
}

// settle's probe, cheap enough to poll: element count and text length
export function domSize() {
  return [document.getElementsByTagName('*').length, document.body ? document.body.textContent.length : 0];
}
