"""Tool registry: each module registers its tools with @tool; server.py lists and dispatches from REGISTRY."""

import contextlib
import json
import os
import pwd
import stat
import tempfile
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from mcp.types import Tool, TextContent

from ipc import BASE_DIR, private_dir

# profile param of extension-backed tools: not in `required`, but ipc refuses a call without it
PROFILE_PROP = {
    "profile": {
        "type": "string",
        "description": "Target browser profile, e.g. 'edge-54f24d93' (browser_list_profiles lists them). Required: there is no default",
    }
}
# List-of-tab-IDs schema shared by tab tools
TAB_IDS = {"type": "array", "items": {"type": "integer"}}
# Schema entries shared by in-tab tools: spread with **TAB_ID / **REF_PROP
TAB_ID = {"tab_id": {"type": "integer", "description": "Chrome tab ID"}}
REF_PROP = {"ref": {"type": ["string", "integer"], "description": "Element ref from browser_read_page / browser_find (e.g. 12 or 'ref_12')"}}

# A tool handler: args -> content list (a Failed list when the call failed)
Handler = Callable[[dict], Awaitable[list]]


class Failed(list):
    """Content of a failed tool call: server.py sends it with MCP isError set, browser_batch counts the step as failed."""


@dataclass
class Entry:
    tool: Tool
    handler: Handler


# Insertion order = order tools are listed to clients
REGISTRY: dict[str, Entry] = {}


def tool(name: str, description: str, input_schema: dict) -> Callable[[Handler], Handler]:
    """Register an async handler(args) -> list[content] under `name`."""
    def register(fn: Handler) -> Handler:
        REGISTRY[name] = Entry(Tool(name=name, description=description, input_schema=input_schema), fn)
        return fn
    return register


def schema(properties: dict | None = None, required: list | None = None, profile: bool = True) -> dict:
    """JSON schema for a tool's input; extension-backed tools also take `profile`."""
    s = {"type": "object", "properties": {**(properties or {}), **(PROFILE_PROP if profile else {})}}
    if required:
        s["required"] = required
    return s


async def dispatch(name: str, arguments: dict) -> list:
    """Run a registered tool (also used by tools that compose others)."""
    entry = REGISTRY.get(name)
    if not entry:
        return fail(f"Error: unknown tool: {name}")
    return await entry.handler(arguments or {})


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
            if (label := ids.get((st.st_dev, st.st_ino))):
                return f"it is inside {label}"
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
