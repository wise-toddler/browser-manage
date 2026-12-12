// browser_action's caller-facing defaults and ranges, one `export const NAME = <int>;` per line: the server mirrors
// them (its schema texts and clamps), and tests/test_extension_drift.py reads them here as text to compare
import { clampNumber } from './util.js';

// timeout_ms: the budget for a navigation's load (and settle) plus an expectation
export const ACTION_TIMEOUT_MS = 15000;
export const ACTION_TIMEOUT_MIN_MS = 1000;
export const ACTION_TIMEOUT_MAX_MS = 60000;
// Caller numbers that reach CDP input events or hold the call open: absurd ones are refused before anything is sent
export const MAX_COORD = 100000; // CSS px: x/y of a click, scroll deltas
export const MAX_WAIT_MS = 30000; // the settle wait after an action
// The settle wait after an input action (wait), and a scroll's default distance (deltaY, CSS px)
export const SETTLE_MS = 400;
export const SCROLL_DELTA_Y = 600;
// action=paint: how long a hidden tab is kept painting
export const PAINT_MS = 3000;
export const PAINT_MIN_MS = 100;
export const PAINT_MAX_MS = 15000;
// browser_upload: the page's moment to react (a preview, a status line) before the second snapshot
export const UPLOAD_PAUSE_MS = 400;

export const actionTimeout = p => clampNumber(p.timeoutMs, ACTION_TIMEOUT_MIN_MS, ACTION_TIMEOUT_MAX_MS, ACTION_TIMEOUT_MS);
