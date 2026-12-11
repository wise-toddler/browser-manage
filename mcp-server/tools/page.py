"""Read pages (role/name tree with refs, find, text), wait for page conditions, upload files to file inputs."""

import base64
import json
import mimetypes
import os
import re

from ipc import ACTION_TIMEOUT_S, CDP_S, DEFAULT_TIMEOUT_S, send_extension_command
from tools import tool, schema, text, fail, ext_error, tab_id_error, as_list, path_policy_error, observe_payload, OBSERVE_PROPS, TAB_ID, REF_PROP

# Native messaging caps host→extension messages at 1MB (ipc.MAX_REQUEST_BYTES) and base64 adds a third, so the
# in-page upload fallback (debugger blocked) only gets file bytes up to this much in total (~930KB once encoded;
# test_page_tools checks a full one still fits)
UPLOAD_FALLBACK_MAX = 700 * 1024
# Defaults and caps the extension applies too (read.js; test_extension_drift checks they agree)
READ_PAGE_MAX_CHARS = 30000
PAGE_TEXT_MAX_CHARS = 8000
WAIT_TIMEOUT_MS = 10000
WAIT_MAX_MS = 60000
# Page text: max_chars range, and the in-page script's time limit (default and range)
PAGE_TEXT_CHARS_RANGE = (100, 100000)
PAGE_TEXT_TIMEOUT_MS = 15000
TIMEOUT_RANGE_MS = (1000, 60000)
# wait_for may wait this long in all; Python sends it as fresh waitFor calls of at most WAIT_SLICE_MS (each within WAIT_MAX_MS),
# so no single IPC wait outgrows the host's request bookkeeping
WAIT_TOTAL_MAX_MS = 600000
WAIT_SLICE_MS = 50000


def _clamp(value: object, default: int, lo: int, hi: int) -> int:
    """An int argument within [lo, hi]; default when it is missing."""
    return min(max(int(value) if isinstance(value, (int, float)) else default, lo), hi)


@tool("browser_read_page", "Accessibility-style tree of a tab: one line per element, "
      "`role \"name\" [ref=N]` plus value/checked/href. Use refs with browser_action(ref=...), "
      "browser_upload and browser_wait_for. filter=interactive (default) lists only things you can act on; "
      "all adds headings, landmarks and text. Works on background tabs; no focus change.", schema({
    **TAB_ID,
    "filter": {"type": "string", "enum": ["interactive", "all"], "default": "interactive"},
    "max_chars": {"type": "integer", "default": READ_PAGE_MAX_CHARS, "description": "Truncate the tree at a line boundary past this size"},
    "ref": {**REF_PROP["ref"], "description": "Only read this element's subtree"},
}, ["tab_id"]))
async def browser_read_page(args: dict) -> list:
    if (err := tab_id_error(args)):
        return fail(err)
    r = send_extension_command("readPage", {"tabId": args["tab_id"], "filter": args.get("filter", "interactive"),
                                            "maxChars": args.get("max_chars", READ_PAGE_MAX_CHARS), "ref": args.get("ref")}, profile=args.get("profile"))
    if (err := ext_error(r, dict)):
        return fail(err, r)
    s = r.get("scroll") if isinstance(r.get("scroll"), dict) else {}
    head = (f"url: {r.get('url')}\ntitle: {r.get('title')}\n"
            f"scroll: y={s.get('y')} of {s.get('height')} (viewport {s.get('viewport')}) · {r.get('nodes')} nodes")
    body = r.get("tree") or "(no matching elements)"
    tail = f"\n[truncated: showing {args.get('max_chars', READ_PAGE_MAX_CHARS)} of {r.get('chars')} chars; narrow with ref= or filter=interactive]" if r.get("truncated") else ""
    return [text(f"{head}\n{body}{tail}")]


@tool("browser_find", "Find elements by words (\"login button\", \"search box\", \"email\"): matches role, name, "
      "value and placeholder, returns up to 20 lines with refs. No LLM involved; works on background tabs.", schema({
    **TAB_ID,
    "query": {"type": "string"},
}, ["tab_id", "query"]))
async def browser_find(args: dict) -> list:
    if (err := tab_id_error(args)):
        return fail(err)
    if not args.get("query"):
        return fail("Error: query is required")
    r = send_extension_command("findInPage", {"tabId": args["tab_id"], "query": args["query"]}, profile=args.get("profile"))
    if (err := ext_error(r, dict)):
        return fail(err, r)
    lines = [str(line) for line in as_list(r.get("lines"))]
    if not lines:
        return [text(f"No elements match {args['query']!r} on {r.get('url')}")]
    matches = r.get("matches")
    more = f" (showing top 20 of {matches})" if isinstance(matches, int) and matches > len(lines) else ""
    return [text(f"{len(lines)} matches{more} on {r.get('url')}\n" + "\n".join(lines))]


@tool("browser_get_page_text", f"Readable text of a tab: the article/main content (else the body), or the element selector/ref names; "
      f"{PAGE_TEXT_MAX_CHARS} chars at a time, and the last line says the offset for the rest. Works on background tabs.", schema({
    **TAB_ID,
    "selector": {"type": "string", "description": "Only this element's text (open shadow roots included)"},
    "ref": {**REF_PROP["ref"], "description": "Only this element's text (ref from browser_read_page / browser_find)"},
    "offset": {"type": "integer", "default": 0, "description": "First char to return (the previous call's last line says it)"},
    "max_chars": {"type": "integer", "default": PAGE_TEXT_MAX_CHARS, "description": "%d-%d" % PAGE_TEXT_CHARS_RANGE},
    "timeout_ms": {"type": "integer", "default": PAGE_TEXT_TIMEOUT_MS, "description": "%d-%d" % TIMEOUT_RANGE_MS},
}, ["tab_id"]))
async def browser_get_page_text(args: dict) -> list:
    if (err := tab_id_error(args)):
        return fail(err)
    if args.get("selector") and args.get("ref") is not None:
        return fail("Error: give selector or ref, not both")
    offset = _clamp(args.get("offset"), 0, 0, 1 << 31)
    max_chars = _clamp(args.get("max_chars"), PAGE_TEXT_MAX_CHARS, *PAGE_TEXT_CHARS_RANGE)
    timeout_ms = _clamp(args.get("timeout_ms"), PAGE_TEXT_TIMEOUT_MS, *TIMEOUT_RANGE_MS)
    payload = {"tabId": args["tab_id"], "selector": args.get("selector"), "ref": args.get("ref"), "offset": offset,
               "maxChars": max_chars, "timeoutMs": timeout_ms}
    r = send_extension_command("getPageText", payload, timeout=DEFAULT_TIMEOUT_S + timeout_ms / 1000, profile=args.get("profile"))
    if (err := ext_error(r, dict)):
        return fail(err, r)
    return [text(_page_text(r, offset))]


def _page_text(r: dict, offset: int) -> str:
    """The page text answer as header lines, the text, and a last line saying where the rest starts (or that offset is past the end)."""
    def num(key: str) -> int | None:
        """An int field of the answer, else None."""
        v = r.get(key)
        return v if isinstance(v, int) and not isinstance(v, bool) else None
    body = r["text"] if isinstance(r.get("text"), str) else ""
    total = num("chars")
    start = num("offset")
    start = offset if start is None else start
    returned = num("returned")
    returned = len(body) if returned is None else returned
    # 'div#results (selector)' -> '<div#results> (selector)'; 'main' -> '<main>'
    name, _, how = str(r.get("source") or "").partition(" (")
    head = (f"url: {r.get('url')}\ntitle: {r.get('title')}\nsource: <{name.strip('<>')}>{f' ({how}' if how else ''}"
            f" · chars {start}-{start + returned} of {total if total is not None else '?'}")
    if total is not None and start > 0 and start >= total and not body:
        return f"{head}\n\n[offset {start} is past the end: {total} chars]"
    more = num("more")
    if more is None:
        # more=true, or an older extension's truncated=true: what's left after this part
        more = total - start - returned if (r.get("more") is True or r.get("truncated")) and total is not None else 0
    tail = f"\n\n[{more} more chars: offset={start + returned}]" if more > 0 else ""
    return f"{head}\n\n{body}{tail}"


@tool("browser_wait_for", "Use instead of sleep. Wait until a tab satisfies a condition: an element (selector or ref) "
      "or text appears — or disappears with gone=true — and/or the URL contains a string. All given conditions must hold. "
      f"Polls every 200ms; works on background tabs (hidden ones get frames unless paint=false). Up to {WAIT_TOTAL_MAX_MS // 1000}s; "
      "waits over 100s need a longer shell/tool timeout.", schema({
    **TAB_ID,
    "selector": {"type": "string"},
    **REF_PROP,
    "text": {"type": "string", "description": "Text that must appear in the page's visible text"},
    "url_contains": {"type": "string"},
    "gone": {"type": "boolean", "default": False, "description": "Wait for the selector/ref/text to disappear instead"},
    "timeout_ms": {"type": "integer", "default": WAIT_TIMEOUT_MS, "description": f"Max {WAIT_TOTAL_MAX_MS}"},
    "paint": {"type": "boolean", "default": True, "description": "Give a hidden tab frames while waiting, so lazy content renders"},
}, ["tab_id"]))
async def browser_wait_for(args: dict) -> list:
    if (err := tab_id_error(args)):
        return fail(err)
    if not any(args.get(k) is not None for k in ("selector", "ref", "text", "url_contains")):
        return fail("Error: give at least one of selector, ref, text, url_contains")
    timeout_ms = _clamp(args.get("timeout_ms"), WAIT_TIMEOUT_MS, 0, WAIT_TOTAL_MAX_MS)
    payload = {"tabId": args["tab_id"], "selector": args.get("selector"), "ref": args.get("ref"), "text": args.get("text"),
               "urlContains": args.get("url_contains"), "gone": bool(args.get("gone")), "paint": args.get("paint", True) is not False}
    waited = 0
    while True:
        slice_ms = min(timeout_ms - waited, WAIT_SLICE_MS)
        # The extension's last probe can start just before its deadline and take CDP_S
        r = send_extension_command("waitFor", {**payload, "timeoutMs": slice_ms}, timeout=slice_ms / 1000 + CDP_S + 2, profile=args.get("profile"))
        timed_out = isinstance(r, dict) and "error" in r and ("last" in r or str(r["error"]).startswith("timed out"))
        if not timed_out or waited + slice_ms >= timeout_ms:
            break
        waited += slice_ms
    if isinstance(r, dict) and waited:
        # Times over the whole wait, not the last slice
        r = {**r, "elapsedMs": waited + (r["elapsedMs"] if isinstance(r.get("elapsedMs"), (int, float)) else 0)}
        if timed_out:
            r["error"] = re.sub(r"^timed out after \d+ms", f"timed out after {timeout_ms}ms", str(r["error"]))
    if (err := ext_error(r, dict)):
        return fail(err, r)
    return [text(json.dumps(r))]


def _upload_files(paths: list) -> tuple[list[str], list[dict] | None]:
    """Validated absolute paths plus base64 payloads for the in-page fallback (None when over the size cap)."""
    resolved = []
    for p in paths:
        full = os.path.expanduser(p) if isinstance(p, str) else ""
        if not os.path.isabs(full):
            raise ValueError(f"path must be absolute (~ allowed): {p}")
        # Before isfile: a refused path's existence isn't revealed either
        if (why := path_policy_error(full)):
            raise ValueError(f"refusing to read {p}: {why}")
        if not os.path.isfile(full):
            raise ValueError(f"not a file: {p}")
        resolved.append(full)
    if sum(os.path.getsize(p) for p in resolved) > UPLOAD_FALLBACK_MAX:
        return resolved, None
    files = []
    for p in resolved:
        with open(p, "rb") as f:
            files.append({"name": os.path.basename(p), "type": mimetypes.guess_type(p)[0] or "application/octet-stream",
                          "b64": base64.b64encode(f.read()).decode("ascii")})
    return resolved, files


@tool("browser_upload", "Put local files into a page's <input type=file> (like the user picking them; "
      "fires input/change). Target it by ref from browser_read_page/browser_find, or a CSS selector. "
      "Don't click file inputs: that opens a native picker you can't see. expect_* waits for the page's reaction; "
      "`changed` reports it.", schema({
    **TAB_ID,
    "paths": {"type": "array", "items": {"type": "string"}, "description": "Local file paths (~ allowed; not hidden files or folders, nothing under ~/Library)"},
    **REF_PROP,
    "selector": {"type": "string"},
    **OBSERVE_PROPS,
}, ["tab_id", "paths"]))
async def browser_upload(args: dict) -> list:
    if (err := tab_id_error(args)):
        return fail(err)
    paths = args.get("paths")
    if not isinstance(paths, list) or not paths:
        return fail("Error: paths must be a non-empty list")
    if args.get("ref") is None and not args.get("selector"):
        return fail("Error: give ref or selector of the file input")
    try:
        resolved, files = _upload_files(paths)
    except ValueError as e:
        return fail(f"Error: {e}")
    payload = {"tabId": args["tab_id"], "paths": resolved, "ref": args.get("ref"), "selector": args.get("selector"), **observe_payload(args, wait_until=False)}
    if files:
        payload["files"] = files
    r = send_extension_command("uploadFiles", payload, timeout=ACTION_TIMEOUT_S + payload["timeoutMs"] / 1000, profile=args.get("profile"))
    if (err := ext_error(r, dict)):
        return fail(err, r)
    return [text(json.dumps(r))]
