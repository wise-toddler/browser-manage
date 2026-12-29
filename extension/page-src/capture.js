// In-page functions for screenshots (capture.js)
import { clipBox, elementBox, inViewport, keepScroll, pageScale, scrollsTold } from './lib/geometry.js';

// Remember every scroll position, and put them back
export function saveScroll() {
  keepScroll();
}
export function restoreScroll() {
  const b = window.__bmScroll;
  if (!b) return;
  // instant: back now, whatever the page's scroll-behavior (a hidden tab renders no frames to animate in)
  for (const [e, top, left] of b.s) e.scrollTo({ top, left, behavior: 'instant' });
  scrollTo({ top: b.y, left: b.x, behavior: 'instant' });
  delete window.__bmScroll;
}

// Self-contained (serialized into the page): the crop box in viewport CSS px plus the scroll offsets to turn it
// into page coordinates. With scroll=true (an offscreen capture) an element hidden by a scrolling ancestor (app-shell
// containers) is scrolled into view first, and the page is told of every scroll before the box is read (scrollsTold);
// window-level offscreen positions don't need it, captureBeyondViewport reaches them. A page nothing was saved in (it
// replaced the one saveScroll ran in a moment ago) has its positions saved first: a scroll is always undone
export function cropBox(sel, clip, scroll) {
  if (scroll && !window.__bmScroll) keepScroll();
  if (scroll && !sel) scrollsTold();
  const r = sel ? elementBox(sel, scroll) : clipBox(clip);
  if (r.error) return r;
  if (!(r.width > 0 && r.height > 0)) return { error: 'empty box' };
  const inView = inViewport(r);
  return { ...r, sx: scrollX, sy: scrollY, inView, scale: pageScale() };
}
