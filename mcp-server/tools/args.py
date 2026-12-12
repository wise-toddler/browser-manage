"""Argument checks before a tool runs: unknown tools and arguments (with did-you-mean), and shell-typed values coerced to the schema."""

import contextlib
import difflib
import json
import math
import re
from typing import Any

from tools.registry import REGISTRY, listed

# Argument names agents guess, and the real ones (prepare's did-you-mean, before difflib)
ARG_SYNONYMS = {"script": "code", "ids": "tab_ids", "timeout": "timeout_ms"}
# A tool-specific way to do what an unknown argument meant
ARG_HINTS = {("browser_close_by_ids", "url_contains"): "use browser_get_tabs_ext url_contains=… first, then close its tab_ids"}
# Tool names agents guess (browser_ prefix optional), and the real ones (without it)
TOOL_SYNONYMS = {"list_tabs": "get_tabs_ext", "tabs": "get_tabs_ext", "get_tabs": "get_tabs_ext", "close_tabs": "close_by_ids",
                 "snapshot": "read_page", "navigate": "action", "click": "action",
                 "eval": "run_script", "evaluate": "run_script", "execute": "run_script", "download": "download"}
NUMBER_RE = re.compile(r"[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?")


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


def _unknown_args_error(name: str, unknown: list[str], s: dict[str, Any]) -> str:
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


def _types(prop: Any) -> set[str]:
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
        # Python refuses int() past 4300 digits: such a string stays one, for the schema check to name
        with contextlib.suppress(ValueError):
            return int(s)
        return None
    if integer or not NUMBER_RE.fullmatch(s):
        return None
    f = float(s)
    return f if math.isfinite(f) else None


def coerce(value: Any, prop: dict[str, Any]) -> Any:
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


def prepare(name: str, args: dict[str, Any]) -> tuple[dict[str, Any], str | None]:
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
