// cropBox's units (screenshots): an element's box, scrolled into view when a scrolling ancestor clips it
import { deepQuery } from './dom.js';

// Whether a scrolling (or clipping) ancestor of e hides part of it
export const scrollClipped = e => {
  const b = e.getBoundingClientRect();
  for (let p = e.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
    const cs = getComputedStyle(p);
    if (!/(auto|scroll|hidden|clip)/.test(cs.overflowX + cs.overflowY)) continue;
    const pb = p.getBoundingClientRect();
    if (b.top < pb.top || b.bottom > pb.bottom || b.left < pb.left || b.right > pb.right) return true;
  }
  return false;
};

// Tell the page now where its boxes are scrolled: a scroll event on every scrollable box, and on the document for the
// window. A hidden tab renders no frames, so a scroll made since its last one (ours into view, or an agent's script)
// is not told to the page until the capture renders one, and there the resize event the capture itself causes runs
// first (resize steps come before scroll steps): a pane that keeps itself pinned to the bottom (a chat's message list)
// snaps back before it hears of the scroll, and the box measured here shows its neighbour
export const scrollsTold = () => {
  const { body, documentElement: root } = document;
  for (const e of document.querySelectorAll('*')) {
    const scrolls = e.scrollHeight > e.clientHeight || e.scrollWidth > e.clientWidth;
    if (scrolls && e !== body && e !== root) e.dispatchEvent(new Event('scroll'));
  }
  document.dispatchEvent(new Event('scroll', { bubbles: true }));
};

// The box of sel's element in viewport CSS px ({ error } when there is none). With scroll=true (an offscreen capture)
// an element hidden by a scrolling ancestor (app-shell containers) is scrolled into view first, and the page told of
// every scroll; window-level offscreen positions don't need it, captureBeyondViewport reaches them
export const elementBox = (sel, scroll) => {
  const e = deepQuery(sel);
  if (!e) return { error: 'not found' };
  if (scroll && scrollClipped(e)) e.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (scroll) scrollsTold();
  const b = e.getBoundingClientRect();
  return { x: b.x, y: b.y, width: b.width, height: b.height };
};

// A caller's clip as a box, x and y defaulting to 0
export const clipBox = clip => ({ x: +clip.x || 0, y: +clip.y || 0, width: +clip.width, height: +clip.height });
