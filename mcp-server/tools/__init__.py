"""Tool registry: each module registers its tools with @tool; server.py lists and dispatches from REGISTRY."""

import contextlib
import difflib
import json
import math
import os
import pwd
import re
import stat
import tempfile
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from mcp.types import Tool, TextContent

from ipc import BASE_DIR, private_dir, send_extension_command

# profile param of extension-backed tools: not in `required`, but ipc refuses a call without it
PROFILE_PROP = {
    "profile": {
        "type": "string",
        "description": "Required: popup name or key",
    }
}
# List-of-tab-IDs schema shared by tab tools (ids or handle names)
TAB_IDS = {"type": "array", "items": {"type": ["integer", "string"]}}
# Schema entries shared by in-tab tools: spread with **TAB_ID / **REF_PROP. A name is resolved in dispatch(), so handlers see an int
TAB_ID = {"tab_id": {"type": ["integer", "string"], "description": "Tab id or handle name"}}
REF_PROP = {"ref": {"type": ["string", "integer"]}}
# Tab handle names: a letter first, so a shell CLI can't turn one into a number
HANDLE_RE = re.compile(r"[a-z][a-z0-9_.-]{0,39}")

# A tool handler: args -> content list (a Failed list when the call failed)
Handler = Callable[[dict], Awaitable[list]]
# After an action (browser_action, browser_upload): settle, wait for an expected change, report what changed
OBSERVE_TIMEOUT_MS = 15000
OBSERVE_TIMEOUT_RANGE_MS = (1000, 60000)
OBSERVE_PROPS = {
    "expect_text": {"type": "string"},
    "expect_selector": {"type": "string"},
    "expect_url": {"type": "string"},
    "expect_gone": {"type": "boolean"},
    "timeout_ms": {"type": "integer", "default": OBSERVE_TIMEOUT_MS, "description": "Load+expect budget"},
    "paint": {"type": "boolean", "default": True, "description": "Paint hidden tab"},
    "report": {"type": "boolean", "default": True},
}
# Argument names agents guess, and the real ones (prepare's did-you-mean, before difflib)
ARG_SYNONYMS = {"script": "code", "ids": "tab_ids", "timeout": "timeout_ms"}
# A tool-specific way to do what an unknown argument meant
ARG_HINTS = {("browser_close_by_ids", "url_contains"): "use browser_get_tabs_ext url_contains=… first, then close its tab_ids"}
# Tool names agents guess (browser_ prefix optional), and the real ones (without it)
TOOL_SYNONYMS = {"list_tabs": "get_tabs_ext", "tabs": "get_tabs_ext", "get_tabs": "get_tabs_ext", "close_tabs": "close_by_ids",
                 "snapshot": "read_page", "navigate": "action", "click": "action",
                 "eval": "run_script", "evaluate": "run_script", "execute": "run_script", "download": "download"}
NUMBER_RE = re.compile(r"[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?")


class Failed(list):
    """Content of a failed tool call: server.py sends it with MCP isError set, browser_batch counts the step as failed."""


@dataclass
class Entry:
    tool: Tool
    handler: Handler
    # Left out of tools/list (and the README's table) but still callable, so old scripts keep working
    hidden: bool = False


# Insertion order = order tools are listed to clients
REGISTRY: dict[str, Entry] = {}


def tool(name: str, description: str, input_schema: dict, hidden: bool = False) -> Callable[[Handler], Handler]:
    """Register an async handler(args) -> list[content] under `name` (hidden: callable, not listed)."""
    def register(fn: Handler) -> Handler:
        REGISTRY[name] = Entry(Tool(name=name, description=description, input_schema=input_schema), fn, hidden)
        return fn
    return register


def listed() -> list[str]:
    """Names of the tools tools/list shows (not the hidden ones), in registration order."""
    return [n for n, e in REGISTRY.items() if not e.hidden]


def schema(properties: dict | None = None, required: list | None = None, profile: bool = True) -> dict:
    """JSON schema for a tool's input; extension-backed tools also take `profile`. Other arguments are refused."""
    # Flags are off unless given: `"default": false` on every boolean only made tools/list longer
    props = {k: {a: b for a, b in v.items() if not (a == "default" and b is False)} for k, v in {**(properties or {}), **(PROFILE_PROP if profile else {})}.items()}
    s = {"type": "object", "properties": props, "additionalProperties": False}
    if required:
        s["required"] = required
    return s


def unknown_tool_error(name: str) -> str:
    """'Error: unknown tool ...' with the tool the caller probably meant."""
    names = listed()
    bare = str(name).removeprefix("browser_")
    guess = f"browser_{TOOL_SYNONYMS.get(bare, bare)}"
    if guess not in names:
        close = difflib.get_close_matches(bare, [n.removeprefix("browser_") for n in names], n=1, cutoff=0.6)
        guess = f"browser_{close[0]}" if close else ""
    hint = f" Did you mean {guess}?" if guess else ""
    return f"Error: unknown tool {name}.{hint} (mcp-call browser-manage --tools lists all {len(names)})"


def _unknown_args_error(name: str, unknown: list[str], s: dict) -> str:
    """'Error: unknown argument ...' with a did-you-mean per argument and the valid ones."""
    props, required = s.get("properties", {}), s.get("required", [])
    hints = []
    for k in unknown:
        if (hint := ARG_HINTS.get((name, k))):
            hints.append(hint[0].upper() + hint[1:] + ".")
            continue
        target = ARG_SYNONYMS.get(k)
        if target not in props:
            target = next(iter(difflib.get_close_matches(k, list(props), n=1, cutoff=0.6)), None)
        if target:
            hints.append(f"Did you mean {target!r}{f' for {k!r}' if len(unknown) > 1 else ''}?")
    valid = ", ".join(p + ("*" if p in required else "") for p in props)
    return " ".join([f"Error: unknown argument{'s' if len(unknown) > 1 else ''} {', '.join(map(repr, unknown))} for {name}.",
                     *hints, f"Valid: {valid} (* = required)"])


def _types(prop: Any) -> set:
    """The JSON types a schema property allows."""
    t = prop.get("type") if isinstance(prop, dict) else None
    return {t} if isinstance(t, str) else set(t or ())


def _number(value: Any, integer: bool) -> int | float | None:
    """value as an int ('12', ' 12 ', 12.0) or, unless integer, a number ('1.5'); None when it isn't one."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return (int(value) if value.is_integer() else None) if integer else value
    if not isinstance(value, str):
        return None
    s = value.strip()
    if re.fullmatch(r"[+-]?\d+", s):
        return int(s)
    if integer or not NUMBER_RE.fullmatch(s):
        return None
    f = float(s)
    return f if math.isfinite(f) else None


def coerce(value: Any, prop: dict) -> Any:
    """value converted to the type a schema property asks for when that is unambiguous (what a shell CLI sends), else as is."""
    types = _types(prop)
    if "array" in types and "string" not in types and not isinstance(value, list) and value is not None:
        items = prop.get("items") or {}
        if isinstance(value, str) and value.strip().startswith("["):
            with contextlib.suppress(ValueError):
                value = json.loads(value)
        # "1,2,3" for a list of ids; a lone URL or path (which may hold commas) is a one-item list
        if isinstance(value, str) and "integer" in _types(items):
            value = [p.strip() for p in value.split(",") if p.strip()]
        elif not isinstance(value, list):
            value = [value]
    if isinstance(value, list):
        return [coerce(v, prop["items"]) for v in value] if "array" in types and isinstance(prop.get("items"), dict) else value
    if isinstance(value, dict):
        extra = prop.get("additionalProperties")
        return {k: coerce(v, extra) for k, v in value.items()} if "object" in types and isinstance(extra, dict) else value
    if value is None:
        return value
    if isinstance(value, bool):
        return ("true" if value else "false") if "string" in types and "boolean" not in types else value
    for kind in ("integer", "number"):
        if kind in types and (n := _number(value, kind == "integer")) is not None:
            return n
    if "boolean" in types and isinstance(value, (str, int)):
        flag = {"true": True, "1": True, "false": False, "0": False}.get(str(value).strip().lower())
        if flag is not None:
            return flag
    if "string" in types and isinstance(value, (int, float)):
        # repr: the shortest text that reads back as the same float (20530.62, not 20530.619999999999)
        return repr(value)
    return value


def prepare(name: str, args: dict) -> tuple[dict, str | None]:
    """A call's arguments checked against the tool's schema (unknown names refused) and coerced to its types: (args, error)."""
    entry = REGISTRY.get(name)
    if not entry:
        return args, unknown_tool_error(name)
    s = entry.tool.input_schema
    props = s.get("properties", {})
    if s.get("additionalProperties") is False and (unknown := [k for k in args if k not in props]):
        return args, _unknown_args_error(name, unknown, s)
    out = {}
    for k, v in args.items():
        # --tab_id=$T with T unset
        if k in ("tab_id", "tab_ids") and (v is None or (isinstance(v, str) and not v.strip())):
            return args, f"Error: {k} is empty (did a shell variable expand to nothing?)"
        out[k] = coerce(v, props[k]) if k in props else v
    return out, None


def _resolve_tab(key: str, value: Any, profile: Any, names: dict[str, int]) -> Any:
    """One tab reference as an int: a numeric string converted, a handle name resolved by the extension (Failed when it can't be)."""
    if not isinstance(value, str):
        return value
    s = value.strip()
    if re.fullmatch(r"[+-]?\d+", s):
        return int(s)
    if not s:
        return fail(f"Error: {key} is empty (did a shell variable expand to nothing?)")
    name = s.casefold()
    if not HANDLE_RE.fullmatch(name):
        return fail(f"Error: {key} {value!r} is neither a tab id nor a handle name (a letter, then letters, digits, _ . -; at most 40)")
    if name not in names:
        # Resolving never opens a tab: a handle without an open tab is an error naming browser_tab
        r = send_extension_command("resolveTab", {"name": name}, profile=profile)
        if (err := ext_error(r, dict)):
            return fail(err, r)
        if not isinstance(r.get("tabId"), int) or isinstance(r.get("tabId"), bool):
            return fail(f"Error: unexpected result: {r}")
        names[name] = r["tabId"]
    return names[name]


def resolve_handles(args: dict) -> dict | Failed:
    """args with handle names in tab_id / tab_ids replaced by tab ids (one resolveTab per name), or the Failed content."""
    out, names = dict(args), dict[str, int]()
    for key in ("tab_id", "tab_ids"):
        if key not in args:
            continue
        given = args[key]
        resolved = []
        for value in given if isinstance(given, list) else [given]:
            tab = _resolve_tab(key, value, args.get("profile"), names)
            if isinstance(tab, Failed):
                return tab
            resolved.append(tab)
        out[key] = resolved if isinstance(given, list) else resolved[0]
    return out


async def dispatch(name: str, arguments: dict) -> list:
    """Run a registered tool, its tab handle names resolved first (also used by tools that compose others)."""
    entry = REGISTRY.get(name)
    if not entry:
        return fail(unknown_tool_error(name))
    args = resolve_handles(arguments or {})
    return args if isinstance(args, Failed) else await entry.handler(args)


def observe_payload(args: dict, wait_until: bool = True) -> dict:
    """The extension's camelCase payload for OBSERVE_PROPS (and wait_until), defaults filled in so both sides agree."""
    lo, hi = OBSERVE_TIMEOUT_RANGE_MS
    timeout_ms = args.get("timeout_ms")
    p: dict[str, Any] = {"timeoutMs": min(max(int(timeout_ms) if isinstance(timeout_ms, (int, float)) else OBSERVE_TIMEOUT_MS, lo), hi),
         "paint": args.get("paint") is not False, "report": args.get("report") is not False, "expectGone": bool(args.get("expect_gone"))}
    if wait_until:
        p["waitUntil"] = args.get("wait_until") or "load"
    for key, camel in (("expect_text", "expectText"), ("expect_selector", "expectSelector"), ("expect_url", "expectUrl")):
        if args.get(key) is not None:
            p[camel] = args[key]
    return p


def text(s: str) -> TextContent:
    """Plain text content."""
    return TextContent(type="text", text=s)


def as_json(obj: Any, indent: int | None = 2) -> list:
    """Content list holding obj as JSON."""
    return [text(json.dumps(obj, indent=indent))]


def fail(message: str, result: Any = None) -> Failed:
    """A failed call's content: the 'Error: ...' text first, then the error's other fields (retryable, frozen...) as JSON."""
    out = Failed([text(message)])
    if isinstance(result, dict) and (extra := {k: v for k, v in result.items() if k != "error"}):
        out.append(text(json.dumps(extra)))
    return out


def ext_error(result: Any, expect: type | tuple[type, ...] = object) -> str | None:
    """'Error: ...' text when an extension call returned {error} or not an `expect` instance, else None."""
    if isinstance(result, dict) and "error" in result:
        return f"Error: {result['error']}"
    if not isinstance(result, expect):
        return f"Error: unexpected result: {result}"
    return None


def as_list(value: Any) -> list:
    """value when it is a list, else [] (extension fields that should hold a list)."""
    return value if isinstance(value, list) else []


def tab_list(result: Any) -> list[dict]:
    """A getTabs answer as tab dicts with an int id, string url and title, and groupInfo a dict or None (others dropped)."""
    return [{**t, "url": t.get("url") or "", "title": t.get("title") or "",
             "groupInfo": t.get("groupInfo") if isinstance(t.get("groupInfo"), dict) else None}
            for t in as_list(result) if isinstance(t, dict) and isinstance(t.get("id"), int)]


def tab_row(t: dict) -> dict:
    """A tab as the tools list it: tab_id first (id stays as an alias until v3.3), handle (its name or None) last."""
    return {"tab_id": t["id"], **{k: v for k, v in t.items() if k != "handle"}, "handle": t.get("handle")}


def tab_id_error(args: dict) -> str | None:
    """'Error: ...' text when args has no integer tab_id, else None."""
    return None if isinstance(args.get("tab_id"), int) else "Error: tab_id (integer) is required"


def guarded_dirs() -> list[tuple[str, str]]:
    """(folder, label) pairs no caller-given path may be in: ~/Library on macOS, the XDG config/data/state dirs on Linux."""
    # $HOME's Library and the account's real one: overriding HOME must not move the guard
    homes = {os.path.expanduser("~"), pwd.getpwuid(os.getuid()).pw_dir}
    dirs = [(os.path.join(h, "Library"), "~/Library") for h in homes]
    # Linux keeps app config, autostart entries and systemd user units there. The defaults (~/.config, ~/.local/...) are
    # hidden folders, refused anyway, but these variables can point anywhere (one set to the home itself is ignored)
    for var in ("XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"):
        v = os.environ.get(var, "")
        if os.path.isabs(v) and os.path.normpath(v) not in {*homes, os.sep}:
            dirs.append((os.path.normpath(v), f"${var}"))
    return dirs


def path_policy_error(path: str) -> str | None:
    """Why a caller-given path is off limits to read or write (hidden, ~/Library, XDG config/data/state), else None."""
    dirs = guarded_dirs()
    # The path as given (.. resolved) and where its symlinks lead: neither may be a dotfile/dotdir or in a guarded dir
    for p in {os.path.abspath(path), os.path.realpath(path)}:
        if any(part.startswith(".") for part in p.split(os.sep)):
            return "it is hidden or inside a hidden folder (a path part starts with '.')"
        for d, label in dirs:
            if p.casefold() == d.casefold() or p.casefold().startswith(d.casefold() + os.sep):
                return f"it is inside {label}"
    # The same folder under another name (macOS firmlinks: /System/Volumes/Data/Users/<u>/Library; bind mounts): compare
    # the identity of every existing ancestor with the guarded folders'
    ids = {}
    for d, label in dirs:
        with contextlib.suppress(OSError):
            st = os.stat(d)
            ids[(st.st_dev, st.st_ino)] = label
    a = os.path.realpath(path)
    while ids:
        with contextlib.suppress(OSError):
            st = os.stat(a)
            if (hit := ids.get((st.st_dev, st.st_ino))):
                return f"it is inside {hit}"
        if (parent := os.path.dirname(a)) == a:
            break
        a = parent
    return None


def out_path_error(path: str, overwrite: bool = False) -> str | None:
    """'Error: ...' text when an output path isn't allowed (see write_out), else None."""
    if os.path.isabs(path) and (why := path_policy_error(path)):
        return f"Error: refusing to write {path}: {why}"
    if not (os.path.isabs(path) and os.path.isdir(os.path.dirname(path))):
        return f"Error: out_path must be an absolute path in an existing directory: {path}"
    if os.path.lexists(path) and not overwrite:
        return f"Error: {path} already exists; pass overwrite=true to replace it"
    return None


def write_out(path: str, data: bytes, overwrite: bool = False, own: bool = False) -> str | None:
    """Write data to path (new files 0600); 'Error: ...' text or None. own: a file the server made in its run dir."""
    # Caller-given paths: never hidden, ~/Library or an XDG config/data/state path, never over an existing file unless overwrite
    if not own and (why := path_policy_error(path)):
        return f"Error: refusing to write {path}: {why}"
    # The bytes come from pages (run_script results, response bodies), so a planted link must not redirect them
    if os.path.islink(path):
        return f"Error: refusing to write {path}: it is a symlink"
    existed = os.path.lexists(path)
    try:
        # O_NOFOLLOW closes the race with the check above; O_NONBLOCK keeps a FIFO from hanging the open; O_EXCL: no overwrite
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK | (0 if overwrite or own else os.O_EXCL), 0o600)
        with os.fdopen(fd, "wb") as f:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_nlink > 1:
                return f"Error: refusing to write {path}: not a regular file, or it has other hard links"
            f.truncate()
            f.write(data)
    except FileExistsError:
        return f"Error: {path} already exists; pass overwrite=true to replace it"
    except OSError as e:
        # A file this call created doesn't stay behind empty or half-written
        if not existed:
            with contextlib.suppress(OSError):
                os.unlink(path)
        return f"Error: could not write {path}: {e.strerror or e}"
    return None


def new_tmp_file(prefix: str, suffix: str) -> str:
    """A new empty 0600 file named prefix<random>suffix in the private runtime dir (created if missing)."""
    fd, path = tempfile.mkstemp(prefix=prefix, suffix=suffix, dir=private_dir(BASE_DIR))
    os.close(fd)
    return path


def ext_result(result: Any) -> list:
    """Return extension result as JSON, or its error text."""
    err = ext_error(result)
    return fail(err, result) if err else as_json(result)


def unwrap(value: Any, kind: type) -> Any:
    """Extension learning endpoints answer {data: ...}; return the inner value, or an empty `kind` on error."""
    if isinstance(value, dict) and 'data' in value:
        value = value['data']
    if not isinstance(value, kind) or (isinstance(value, dict) and 'error' in value):
        return kind()
    return value
