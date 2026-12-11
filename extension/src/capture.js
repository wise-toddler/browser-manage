// --- Screenshots via the debugger, so background tabs work without activating them ---
import { withDebugger, inPage, evalValue, isDebuggerUnavailable, isDebuggerMissing } from './cdp.js';
import { saveScroll, restoreScroll, cropBox } from './page.js';
import { sleep, withTimeout, CDP_TIMEOUT_MS } from './util.js';
import { targetSelector, notFound } from './read.js';
import { getViewportOverride } from './viewport.js';
import { isVisibleMode } from './visible.js';

const OFFSCREEN_SHOT_TIMEOUT_MS = 20000;
// Past ~8k CSS px (16k device px at 2x) the GPU texture limit makes capture fail, and the image is 10MB+ anyway;
// taller pages are captured in tiles via tileY
const FULL_PAGE_MAX_HEIGHT = 8000;

const rounded = b => ({ x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) });
// A crop box (viewport CSS px plus the scroll offsets) as a capture clip in page coordinates
const pageClip = b => ({ x: b.x + b.sx, y: b.y + b.sy, width: b.width, height: b.height, scale: 1 });

export async function screenshotTab(tabId, p = {}) {
  if (typeof tabId !== 'number') return { error: 'tabId (number) required' };
  const { fullPage = false, format = 'jpeg', quality = 85 } = p;
  const target = captureTarget(p);
  if (target.error) return target;
  const shot = { ...target, fullPage, format, q: format === 'jpeg' ? { quality } : {}, crop: !fullPage && !!(target.selector || target.clip) };
  const viewport = getViewportOverride(tabId);
  try {
    return await withDebugger(tabId, async (cmd) => {
      // dpr: image px per CSS px, so callers (recordings) can map viewport coordinates onto the image
      const { vis, dpr } = await evalValue(cmd, '({ vis: document.visibilityState, dpr: devicePixelRatio })');
      // Emulated focus (hidden-tab input, paint) makes a background page report visible for the rest of the session,
      // and a plain capture of a tab that paints no frames hangs: trust 'visible' only for the active tab, or one
      // whose frames visible mode streams
      const painting = isVisibleMode(tabId) || (await chrome.tabs.get(tabId)).active;
      const onScreen = vis === 'visible' && painting && !fullPage ? await captureOnScreen(cmd, shot) : null;
      const out = onScreen || await captureOffscreen(cmd, shot, p.tileY);
      return out.error ? out : { ...out, format, dpr, ...(viewport ? { viewport } : {}) };
    });
  } catch (e) {
    if (!isDebuggerUnavailable(e)) return { error: e.message };
    return captureVisibleWindow(tabId, shot, isDebuggerMissing(e));
  }
}

// What to crop to: the element (selector or ref) or the clip rectangle; both null for the whole view
function captureTarget(p) {
  const selector = targetSelector(p);
  if (p.ref != null && !selector) return { error: `bad ref: ${p.ref}` };
  return { selector, clip: p.clip && typeof p.clip === 'object' ? p.clip : null, notFound: notFound(p) };
}

// The crop box, measured in the page (scroll=true first scrolls a clipped element into view), or { error }
async function cropArea(cmd, shot, scroll) {
  const b = await evalValue(cmd, `(${cropBox})(${JSON.stringify(shot.selector || null)}, ${JSON.stringify(shot.clip)}, ${scroll})`);
  if (!b.error) return b;
  return { error: b.error === 'not found' ? shot.notFound : b.error === 'empty box' ? 'crop area is empty (zero-size element or clip)' : b.error };
}

// A tab that paints: grab the composited frame as-is. No clip/captureBeyondViewport means no viewport
// emulation, so it's fast on long pages and never touches scroll positions. A crop already on screen also comes
// straight off the frame, no scrolling; null for an off-screen crop (captureOffscreen takes it)
async function captureOnScreen(cmd, shot) {
  if (!shot.crop) {
    const { data } = await cmd('Page.captureScreenshot', { format: shot.format, ...shot.q });
    return { data, fullPage: false };
  }
  const b = await cropArea(cmd, shot, false);
  if (b.error) return b;
  if (!b.inView) return null;
  const { data } = await cmd('Page.captureScreenshot', { format: shot.format, clip: pageClip(b), ...shot.q });
  return { data, fullPage: false, crop: rounded(b) };
}

// Hidden tab (it never produces a frame, so a plain capture hangs), full page, or an off-screen crop:
// render offscreen. That temporarily resizes the viewport, which clamps 100vh app-shell scrollers
// (Grafana, GCP) to the top, so every scroll position is saved first and put back afterwards
async function captureOffscreen(cmd, shot, tileY) {
  await cmd('Runtime.evaluate', { expression: `(${saveScroll})()` });
  let out, restored;
  try {
    out = await offscreenShot(cmd, shot, tileY);
  } finally {
    // Let the viewport return to its real size first, or the restore lands on the enlarged layout
    await sleep(150);
    restored = await cmd('Runtime.evaluate', { expression: `(${restoreScroll})()` }).then(() => true, () => false);
  }
  return out.error || restored ? out : { ...out, warning: "the page's scroll positions may not have been put back after the capture" };
}

async function offscreenShot(cmd, shot, tileY) {
  let clip, extra = {};
  if (shot.crop) {
    const b = await cropArea(cmd, shot, true);
    if (b.error) return b;
    clip = pageClip(b);
    extra = { crop: rounded(b) };
  } else {
    const { cssContentSize: c, cssVisualViewport: v } = await cmd('Page.getLayoutMetrics');
    if (shot.fullPage) {
      const tile = fullPageTile(c, tileY);
      if (tile.error) return tile;
      ({ clip, extra } = tile);
    } else {
      clip = { x: v.pageX, y: v.pageY, width: v.clientWidth, height: v.clientHeight, scale: 1 };
    }
  }
  // Offscreen capture renders the whole page even with a viewport clip, so long pages need more time
  const { data } = await cmd('Page.captureScreenshot', { format: shot.format, clip, captureBeyondViewport: true, ...shot.q }, OFFSCREEN_SHOT_TIMEOUT_MS);
  return { data, fullPage: shot.fullPage, ...extra };
}

// The full-page tile starting at tileY (pure): its clip and the tile facts for the result, or { error }
function fullPageTile(content, tileY) {
  const pageHeight = Math.round(content.height);
  const y = Math.max(0, Math.round(+tileY || 0));
  if (y >= pageHeight) return { error: `tileY ${y} is past the page height ${pageHeight}` };
  const h = Math.min(pageHeight - y, FULL_PAGE_MAX_HEIGHT);
  const truncated = pageHeight > FULL_PAGE_MAX_HEIGHT ? { truncated: y + h < pageHeight } : {};
  return { clip: { x: 0, y, width: content.width, height: h, scale: 1 }, extra: { pageHeight, tileY: y, tileHeight: h, ...truncated } };
}

// Debugger refused (or missing): capture what the window shows. Only works for the visible active tab, viewport only
async function captureVisibleWindow(tabId, shot, missing) {
  const tab = await chrome.tabs.get(tabId);
  const win = await chrome.windows.get(tab.windowId);
  if (!tab.active || win.state === 'minimized') {
    const why = missing ? 'This browser has no debugger' : "Debugger blocked by another extension's frame in this tab";
    return { error: `${why}, so the only capture path is the visible window. The tab must be visible; bringing it to front takes focus of the user's window and needs browser_action action=activate with allow_focus=true.`, ...(missing ? { unsupported: true } : {}) };
  }
  const url = await withTimeout(chrome.tabs.captureVisibleTab(tab.windowId, { format: shot.format, ...shot.q }), CDP_TIMEOUT_MS, 'captureVisibleTab');
  const dpr = await inPage(tabId, () => devicePixelRatio).catch(() => undefined);
  const unsupported = shot.fullPage ? ' (full_page unsupported here, viewport only)' : shot.crop ? ' (crop unsupported here, whole viewport)' : '';
  return { data: url.split(',')[1], format: shot.format, fullPage: false, dpr, mode: `captureVisibleTab${unsupported}` };
}
