// --- Viewport / device emulation for a tab (works on background tabs, no focus change) ---
// Emulation lives in the debugger session: the override disappears the moment it detaches, so a tab
// with an override keeps its session pinned until reset (the debugging infobar stays up meanwhile)
import { withDebugger, pin, unpin, evalValue, onDebuggerDetach, isDebuggerUnavailable, debuggerRefusal } from './cdp.js';
import { serialByKey } from './util.js';

const overrides = new Map(); // tabId -> { width, height, dpr, mobile }
// One change at a time per tab: two first-time sets would both pin, and the single reset unpins once
const serial = serialByKey();

export const getViewportOverride = tabId => overrides.get(tabId) || null;

// Detach (tab closed, user cancelled the infobar) took the override with it
onDebuggerDetach(({ tabId }) => overrides.delete(tabId));

const MEASURE = '({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio, touch: navigator.maxTouchPoints > 0 })';

// Sane emulated viewports only, checked before any CDP call: the browser renders the whole emulated surface, and a
// 40000px one (with a screenshot after it) crashed the whole browser (a CHECK in its main process)
const SIZE_MIN = 100, SIZE_MAX = 7680, DPR_MIN = 0.5, DPR_MAX = 4;
// Device px per side (CSS px x dpr), the GPU texture limit
const DEVICE_MAX = 16384;

// What's wrong with a requested viewport, or null
function badViewport(width, height, dpr) {
  if (![width, height].every(n => Number.isInteger(n) && n >= SIZE_MIN && n <= SIZE_MAX)) {
    return `width and height must be whole CSS px in ${SIZE_MIN}..${SIZE_MAX}`;
  }
  if (!(typeof dpr === 'number' && dpr >= DPR_MIN && dpr <= DPR_MAX)) return `dpr must be ${DPR_MIN}..${DPR_MAX}`;
  if (width * dpr > DEVICE_MAX || height * dpr > DEVICE_MAX) return `width x dpr and height x dpr must stay within ${DEVICE_MAX} device px`;
  return null;
}

const measure = cmd => evalValue(cmd, MEASURE);

// p: { width, height, dpr=1, mobile=false } sets; { reset: true } clears; neither reports the current state
export async function setViewport(tabId, p = {}) {
  if (typeof tabId !== 'number') return { error: 'tabId (number) required' };
  return serial(tabId, () => applyViewport(tabId, p));
}

async function applyViewport(tabId, p) {
  const current = overrides.get(tabId) || null;
  try {
    if (p.reset) {
      if (!current) return { ok: true, viewport: null, note: 'no override was set' };
      const measured = await withDebugger(tabId, async cmd => {
        await cmd('Emulation.clearDeviceMetricsOverride');
        await cmd('Emulation.setTouchEmulationEnabled', { enabled: false });
        return measure(cmd);
      });
      overrides.delete(tabId);
      unpin(tabId, 'viewport');
      return { ok: true, viewport: null, measured };
    }
    if (p.width == null && p.height == null) {
      return { viewport: current, measured: await withDebugger(tabId, measure) };
    }
    const { width, height } = p, dpr = p.dpr ?? 1;
    const bad = badViewport(width, height, dpr);
    if (bad) return { error: bad };
    const v = { width, height, dpr, mobile: !!p.mobile };
    if (!current) await pin(tabId, 'viewport');
    try {
      const measured = await withDebugger(tabId, async cmd => {
        await cmd('Emulation.setDeviceMetricsOverride',
          { width, height, deviceScaleFactor: dpr, mobile: v.mobile, screenWidth: width, screenHeight: height });
        await cmd('Emulation.setTouchEmulationEnabled', v.mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
        return measure(cmd);
      });
      overrides.set(tabId, v);
      return { ok: true, viewport: v, measured, note: 'Override stays (debugging infobar visible) until browser_set_viewport reset=true' };
    } catch (e) {
      if (!current) unpin(tabId, 'viewport');
      throw e;
    }
  } catch (e) {
    return isDebuggerUnavailable(e) ? debuggerRefusal('Viewport emulation', e) : { error: e.message };
  }
}
