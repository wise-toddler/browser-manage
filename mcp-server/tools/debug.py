"""Console + network capture for a tab (CDP Runtime/Log/Network over a pinned debugger session)."""

import base64
import binascii
import json
import time

from ipc import ACTION_TIMEOUT_S, TRANSFER_S, send_extension_command
from tools import tool, schema, text, fail, ext_error, tab_id_error, out_path_error, write_out, as_list, TAB_ID

INFOBAR = "While capture is on, the browser shows its 'debugging this browser' infobar."
# Console/network reads return this many of the most recent matches by default
READ_LIMIT = 100
# A one-shot capture runs at most this long (debug.js DURATION_MAX_MS)
DURATION_MAX_MS = 60000


def _clock(ms: float | None) -> str:
    """HH:MM:SS.mmm for an epoch-ms timestamp."""
    if not ms:
        return "--:--:--"
    return time.strftime("%H:%M:%S", time.localtime(ms / 1000)) + f".{int(ms) % 1000:03d}"


def _size(n: int | None) -> str:
    """Compact byte count."""
    if n is None:
        return "-"
    return f"{n}B" if n < 1024 else f"{n / 1024:.1f}KB" if n < 1 << 20 else f"{n / (1 << 20):.1f}MB"


def _header(r: dict, noun: str) -> str:
    """Counts line shared by both readers."""
    h = f"{r.get('matched', 0)} of {r.get('total', 0)} {noun}"
    if r.get("dropped"):
        h += f" ({r['dropped']} older dropped, buffer keeps the last 500)"
    if r.get("hiddenNoise"):
        h += f" ({r['hiddenNoise']} extension/browser-noise messages hidden; page_only=false shows them)"
    return h + (f"\nNote: {r['note']}" if r.get("note") else "")


@tool("browser_debug", "Start, stop or check console + network capture on a tab. "
      "start pins a debugger session and records console logs, exceptions, "
      "browser log entries and network requests (last 500 each); reload=true reloads after enabling to capture from "
      "page load; duration_ms makes it one-shot (capture that long, then stop so the infobar goes away; "
      f"reads still work). {INFOBAR} Tabs where another extension has a frame refuse the debugger.", schema({
    **TAB_ID,
    "action": {"type": "string", "enum": ["start", "stop", "status"], "default": "status"},
    "reload": {"type": "boolean", "description": "start only: reload the tab after enabling capture", "default": False},
    "duration_ms": {"type": "integer", "description": f"start only: stop automatically after this long (max {DURATION_MAX_MS})"},
}, ["tab_id"]))
async def browser_debug(args: dict) -> list:
    tab_id = args.get("tab_id")
    if (err := tab_id_error(args)):
        return fail(err)
    duration_ms = max(0, min(int(args.get("duration_ms") or 0), DURATION_MAX_MS))
    result = send_extension_command("debugCapture", {"tabId": tab_id, "mode": args.get("action", "status"), "reload": args.get("reload", False),
                                                     "durationMs": duration_ms}, timeout=ACTION_TIMEOUT_S + duration_ms / 1000, profile=args.get("profile"))
    if (err := ext_error(result, dict)):
        return fail(err, result)
    return [text(json.dumps(result))]


@tool("browser_read_console", "Read a tab's console: console.* calls, uncaught exceptions and browser log entries "
      "(failed loads, violations). Starts capture if it isn't on (that first read only has messages logged so far). "
      f"{INFOBAR}", schema({
    **TAB_ID,
    "pattern": {"type": "string", "description": "Regex (case-insensitive) matched against message text and source URL; plain substring if not a valid regex"},
    "only_errors": {"type": "boolean", "default": False},
    "page_only": {"type": "boolean", "description": "Hide other extensions' messages, DevTools hook banners and browser intervention/tracking-prevention notices", "default": True},
    "limit": {"type": "integer", "description": "Most recent N matches", "default": READ_LIMIT},
    "clear": {"type": "boolean", "description": "Empty the console buffer after reading", "default": False},
}, ["tab_id"]))
async def browser_read_console(args: dict) -> list:
    tab_id = args.get("tab_id")
    if (err := tab_id_error(args)):
        return fail(err)
    payload = {"tabId": tab_id, "pattern": args.get("pattern"), "onlyErrors": args.get("only_errors", False),
               "limit": args.get("limit", READ_LIMIT), "clear": args.get("clear", False), "pageOnly": args.get("page_only", True)}
    r = send_extension_command("readConsole", payload, timeout=ACTION_TIMEOUT_S, profile=args.get("profile"))
    if (err := ext_error(r, dict)):
        return fail(err, r)
    lines = [_header(r, "console messages")]
    for m in (m for m in as_list(r.get("messages")) if isinstance(m, dict)):
        where = f"  ({m['url']}:{m['line']})" if m.get("url") and m.get("line") else f"  ({m['url']})" if m.get("url") else ""
        src = "" if m.get("source") == "console" else f"[{m.get('source')}] "
        lines.append(f"{_clock(m.get('ts'))} {m.get('level', ''):<7} {src}{m.get('text', '')}{where}")
    return [text("\n".join(lines))]


@tool("browser_read_network", "Read a tab's network requests (method, status, type, size, duration, failure). "
      "Pass request_id to get that response body (text decoded, capped 20KB; "
      "with out_path the whole body is written to that file, binary bodies as bytes). "
      "Starts capture if it isn't on; requests made before that aren't recorded (use browser_debug start with "
      f"reload=true). {INFOBAR}", schema({
    **TAB_ID,
    "url_pattern": {"type": "string", "description": "Substring the request URL must contain"},
    "only_failed": {"type": "boolean", "description": "Only network errors and HTTP status >= 400", "default": False},
    "limit": {"type": "integer", "description": "Most recent N matches", "default": READ_LIMIT},
    "clear": {"type": "boolean", "description": "Empty the network buffer after reading", "default": False},
    "request_id": {"type": "string", "description": "Return this request's response body instead of the list"},
    "out_path": {"type": "string", "description": "With request_id: absolute file path to write the full body to (no 20KB cap); not a hidden path or under ~/Library"},
    "overwrite": {"type": "boolean", "description": "With out_path: replace an existing file (refused otherwise)", "default": False},
}, ["tab_id"]))
async def browser_read_network(args: dict) -> list:
    tab_id = args.get("tab_id")
    if (err := tab_id_error(args)):
        return fail(err)
    payload = {"tabId": tab_id, "urlPattern": args.get("url_pattern"), "onlyFailed": args.get("only_failed", False),
               "limit": args.get("limit", READ_LIMIT), "clear": args.get("clear", False), "requestId": args.get("request_id")}
    out_path, overwrite = (args.get("out_path") if args.get("request_id") else None), bool(args.get("overwrite"))
    if out_path and (err := out_path_error(out_path, overwrite)):
        return fail(err)
    r = send_extension_command("readNetwork", {**payload, "full": bool(out_path)}, timeout=ACTION_TIMEOUT_S + (TRANSFER_S if out_path else 0), profile=args.get("profile"))
    if (err := ext_error(r, dict)):
        return fail(err, r)
    if out_path:
        body = r.get("body") or ""
        if not isinstance(body, str):
            return fail(f"Error: unexpected response body: {body!r:.200}")
        try:
            data = base64.b64decode(body, validate=True) if r.get("base64") else body.encode("utf-8")
        except (binascii.Error, ValueError) as e:
            return fail(f"Error: response body is not valid base64: {e}")
        if (err := write_out(out_path, data, overwrite)):
            return fail(err)
        return [text(f"{r.get('status')} {r.get('mime')} {r.get('url')}: wrote {len(data)} bytes to {out_path}" + (" (cut at 64 MB)" if r.get("truncated") else ""))]
    if args.get("request_id"):
        head = f"{r.get('status')} {r.get('mime')} {r.get('url')} ({r.get('length')} chars{', truncated to 20000' if r.get('truncated') else ''}{', base64' if r.get('base64') else ''})"
        return [text(head + "\n\n" + str(r.get("body") or ""))]
    lines = [_header(r, "requests")]
    for q in (q for q in as_list(r.get("requests")) if isinstance(q, dict)):
        status = q.get("error") or q.get("status") or "pending"
        extra = (" cached" if q.get("cached") else "") + (f" redirects={q['redirects']}" if q.get("redirects") else "")
        dur = f"{q['durationMs']}ms" if q.get("durationMs") is not None else "-"
        lines.append(f"{q.get('requestId')}  {q.get('method', '?'):<6} {status!s:<6} {(q.get('type') or '-'):<10} {_size(q.get('size')):>8} {dur:>7}  {q.get('url', '')}{extra}")
    return [text("\n".join(lines))]
