"""Run JavaScript in a tab's page context, and inspect the script allowlist/log."""

import base64
import binascii
import json

from ipc import CDP_S, TRANSFER_S, send_extension_command
from tools import tool, schema, text, fail, as_json, ext_result, out_path_error, write_out, TAB_ID

# Default and range of a script's run time; the extension clamps the same way (script.js)
SCRIPT_TIMEOUT_MS = 20000
SCRIPT_TIMEOUT_MIN_MS = 1000
SCRIPT_TIMEOUT_MAX_MS = 60000


@tool("browser_run_script", "Run JavaScript in a tab's page context (like the DevTools console) "
      "and return the result. Plain code returns its last expression; top-level `await` works; "
      "code with a top-level `return` runs as an async function body and returns that value. "
      "A sleeping (frozen) background tab is woken first, or you get a clear 'tab is frozen' error. "
      "Results over 20,000 characters come back cut (`truncated`, with the full `length`); "
      "pass out_path to get the whole result written to a file instead (up to 64 MB; "
      "out_encoding=base64 decodes a base64 string result into bytes, e.g. a PDF fetched in the page). "
      "In a background tab that never painted, innerText can be empty: use textContent. "
      "Allowed on all sites by default; the allowlist can be narrowed from the extension popup. Every run is logged.", schema({
    **TAB_ID,
    "code": {"type": "string", "description": "JS: last expression is the result; top-level await and return both work"},
    "timeout_ms": {"type": "integer", "description": f"Max run time, {SCRIPT_TIMEOUT_MIN_MS}-{SCRIPT_TIMEOUT_MAX_MS}", "default": SCRIPT_TIMEOUT_MS},
    "out_path": {"type": "string", "description": "Absolute file path: write the full result there (a string result as-is, anything else as JSON) and return only a summary. "
                 "Not a hidden path or under ~/Library"},
    "overwrite": {"type": "boolean", "description": "With out_path: replace an existing file (refused otherwise)", "default": False},
    "out_encoding": {"type": "string", "enum": ["text", "base64"], "description": "With out_path: base64 decodes a base64 string result into bytes", "default": "text"},
}, ["tab_id", "code"]))
async def run_script(args: dict) -> list:
    tab_id, code = args.get("tab_id"), args.get("code")
    if not isinstance(tab_id, int) or not isinstance(code, str) or not code:
        return fail("Error: tab_id (integer) and code (non-empty string) are required")
    # Allowlist is enforced inside the extension against the tab's real hostname
    timeout_ms = min(max(int(args.get("timeout_ms") or SCRIPT_TIMEOUT_MS), SCRIPT_TIMEOUT_MIN_MS), SCRIPT_TIMEOUT_MAX_MS)
    out_path, overwrite = args.get("out_path"), bool(args.get("overwrite"))
    if out_path and (err := out_path_error(out_path, overwrite)):
        return fail(err)
    # IPC wait outlives the script timeout (plus a debugger attach and the frozen-tab probe) so the extension's own
    # timeout/frozen error comes back, not ours; plus time to move a big result when it goes to a file
    result = send_extension_command("runScript", {"tabId": tab_id, "code": code, "timeoutMs": timeout_ms, "full": bool(out_path)},
                                    timeout=timeout_ms / 1000 + CDP_S + 2 + (TRANSFER_S if out_path else 0), profile=args.get("profile"))
    if isinstance(result, dict) and "error" in result:
        return fail(f"Error: {result['error']}", result)
    if not out_path or not isinstance(result, dict):
        return as_json(result)
    return _write_result(result, out_path, args.get("out_encoding") or "text", overwrite)


def _write_result(result: dict, path: str, encoding: str, overwrite: bool) -> list:
    """Write a run_script result to `path`; a one-line JSON summary back (or the error)."""
    value = result.get("result")
    if encoding == "base64":
        if not isinstance(value, str):
            return fail(f"Error: out_encoding=base64 needs a string result, got {result.get('type')}")
        try:
            data = base64.b64decode(value.split(",", 1)[1] if value.startswith("data:") else value, validate=True)
        except (binascii.Error, ValueError) as e:
            return fail(f"Error: result is not valid base64: {e}")
    else:
        data = (value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)).encode("utf-8")
    if (err := write_out(path, data, overwrite)):
        return fail(err)
    extra = {k: v for k, v in result.items() if k in ("woke", "truncated", "length", "mode")}
    return [text(json.dumps({"path": path, "bytes": len(data), "type": result.get("type"), **extra}))]


@tool("browser_script_info", "Read-only: the script allowlist and the last 20 script runs (url, code, ok/error).", schema())
async def script_info(args: dict) -> list:
    return ext_result(send_extension_command("getScriptInfo", {}, profile=args.get("profile")))
