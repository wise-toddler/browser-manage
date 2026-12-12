// In-page functions for screenshots (capture.js)
import { deepQuery } from './lib/dom.js';

// Remember every non-zero scroll position, and put them back
export function saveScroll() {
  const s = [];
  // Every scrollable box, including ones at 0: a crop scrolls containers into view, and those must go back to 0
  for (const e of document.querySelectorAll('*')) {
    const scrolls = e.scrollTop || e.scrollLeft || e.scrollHeight > e.clientHeight || e.scrollWidth > e.clientWidth;
    if (scrolls) s.push([e, e.scrollTop, e.scrollLeft]);
  }
  window.__bmScroll = { s, x: scrollX, y: scrollY };
}
export function restoreScroll() {
  const b = window.__bmScroll;
  if (!b) return;
  for (const [e, t, l] of b.s) { e.scrollTop = t; e.scrollLeft = l; }
  scrollTo(b.x, b.y);
  delete window.__bmScroll;
}

// Self-contained (serialized into the page): the crop box in viewport CSS px plus the scroll offsets to turn it
// into page coordinates. With scroll=true an element hidden by a scrolling ancestor (app-shell containers) is
// scrolled into view first; window-level offscreen positions don't need it, captureBeyondViewport reaches them
export function cropBox(sel, clip, scroll) {
  let r;
  if (sel) {
    const e = deepQuery(sel);
    if (!e) return { error: 'not found' };
    const clipped = () => {
      const b = e.getBoundingClientRect();
      for (let p = e.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
        const cs = getComputedStyle(p);
        if (!/(auto|scroll|hidden|clip)/.test(cs.overflowX + cs.overflowY)) continue;
        const pb = p.getBoundingClientRect();
        if (b.top < pb.top || b.bottom > pb.bottom || b.left < pb.left || b.right > pb.right) return true;
      }
      return false;
    };
    if (scroll && clipped()) e.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const b = e.getBoundingClientRect();
    r = { x: b.x, y: b.y, width: b.width, height: b.height };
  } else {
    r = { x: +clip.x || 0, y: +clip.y || 0, width: +clip.width, height: +clip.height };
  }
  if (!(r.width > 0 && r.height > 0)) return { error: 'empty box' };
  const inView = r.x >= 0 && r.y >= 0 && r.x + r.width <= innerWidth && r.y + r.height <= innerHeight;
  return { ...r, sx: scrollX, sy: scrollY, inView };
}
