"""Tab listing, closing, grouping, opening and memory/activity tools."""

import json

from analysis import find_duplicates
from ipc import DEFAULT_TIMEOUT_S, send_extension_command
from tools import tool, schema, dispatch, text, fail, as_json, ext_result, ext_error, as_list, tab_list, tab_row, HANDLE_RE, TAB_IDS


# Tabs not visited for this long are stale (the extension's getStaleTabs falls back to the same, main.js)
STALE_HOURS = 2
GROUP_COLOR = "blue"
# Keys browser_get_tabs_ext fields= can pick (group: the group's title)
TAB_FIELDS = ("tab_id", "id", "title", "url", "group", "groupId", "groupInfo", "windowId", "active", "pinned", "discarded", "status", "handle")
# open_tabs wait_until=load: all tabs load in parallel within this total (ms)
OPEN_TIMEOUT_MS = 20000
OPEN_TIMEOUT_MAX_MS = 60000
# browser_tab: load + settle wait for a tab it opens (ms)
HANDLE_TIMEOUT_MS = 15000
HANDLE_TIMEOUT_MAX_MS = 60000


def _close_timeout(n: int) -> float:
    """IPC wait for closing n tabs: Edge resolves one tabs.remove only after every tab is gone (50 took >10s)."""
    return min(DEFAULT_TIMEOUT_S + 0.5 * n, 120)


@tool("browser_create_group", "Create a tab group with specified tabs via extension.", schema({
    "name": {"type": "string", "description": "Name for the tab group"},
    "color": {"type": "string", "description": "Color: grey, blue, red, yellow, green, pink, purple, cyan, orange", "default": GROUP_COLOR},
    "tab_ids": {**TAB_IDS, "description": "Chrome tab IDs to group"},
}, ["name", "tab_ids"]))
async def create_group(args: dict) -> list:
    profile, group_name, tab_ids = args.get("profile"), args.get("name"), args.get("tab_ids", [])
    if not group_name or not tab_ids:
        return fail("Error: name and tab_ids are required")
    # Check for existing group with same name first
    existing = send_extension_command("getTabs", {}, profile=profile)
    if isinstance(existing, list):
        for t in tab_list(existing):
            gi = t['groupInfo']
            if gi and gi.get('title') == group_name:
                result = send_extension_command("addToGroup", {"groupId": t['groupId'], "tabIds": tab_ids}, profile=profile)
                if (err := ext_error(result)):
                    return fail(err, result)
                return [text(f"Added {len(tab_ids)} tabs to existing group '{group_name}'")]
    result = send_extension_command("createGroup", {"name": group_name, "color": args.get("color", GROUP_COLOR), "tabIds": tab_ids}, profile=profile)
    if (err := ext_error(result)):
        return fail(err, result)
    return [text(f"Created group '{group_name}' with {len(tab_ids)} tabs")]


@tool("browser_get_tabs_ext", "List tabs with their ids (tab_id; id is an alias until v3.3) and handle names. "
      "Filters: group title, url_contains, title_contains; fields= picks keys.", schema({
    "group": {"type": "string", "description": "Only tabs in groups with this exact title"},
    "url_contains": {"type": "string", "description": "Only tabs whose URL contains this substring"},
    "title_contains": {"type": "string", "description": "Only tabs whose title contains this (any case)"},
    "fields": {"type": ["string", "array"], "items": {"type": "string"}, "description": f"Keys per tab, e.g. tab_id,url,title; of {','.join(TAB_FIELDS)}"},
}))
async def get_tabs_ext(args: dict) -> list:
    fields = args.get("fields")
    fields = [f.strip() for f in (fields.split(",") if isinstance(fields, str) else as_list(fields)) if isinstance(f, str) and f.strip()]
    if bad := [f for f in fields if f not in TAB_FIELDS]:
        return fail(f"Error: unknown fields {bad}; valid: {', '.join(TAB_FIELDS)}")
    result = send_extension_command("getTabs", {}, profile=args.get("profile"))
    if (err := ext_error(result, list)):
        return fail(err, result)
    tabs = tab_list(result)
    group, needle, title = args.get("group"), args.get("url_contains"), (args.get("title_contains") or "").lower()
    if group is not None:
        tabs = [t for t in tabs if (t["groupInfo"] or {}).get("title") == group]
    if needle:
        tabs = [t for t in tabs if needle in t["url"]]
    if title:
        tabs = [t for t in tabs if title in t["title"].lower()]
    rows = [tab_row(t) for t in tabs]
    if fields:
        rows = [{f: (r["groupInfo"] or {}).get("title") if f == "group" else r.get(f) for f in fields} for r in rows]
    return as_json(rows)


@tool("browser_close_group", "Close every tab in the tab group(s) titled `name` "
      "(e.g. clean up the tabs an agent opened with browser_open_tabs group=...). Refuses a name that matches no group.", schema({
    "name": {"type": "string", "description": "Exact group title"},
}, ["name"]))
async def close_group(args: dict) -> list:
    profile, name = args.get("profile"), args.get("name")
    if not isinstance(name, str) or not name:
        return fail("Error: name (group title) is required")
    tabs = send_extension_command("getTabs", {}, profile=profile)
    if (err := ext_error(tabs, list)):
        return fail(err, tabs)
    tabs = tab_list(tabs)
    ids = [t["id"] for t in tabs if (t["groupInfo"] or {}).get("title") == name]
    if not ids:
        titles = sorted({t["groupInfo"].get("title") or "(untitled)" for t in tabs if t["groupInfo"]})
        return fail(f"Error: no tab group titled {name!r}. Groups: {titles}")
    result = send_extension_command("closeTabs", {"tabIds": ids}, timeout=_close_timeout(len(ids)), profile=profile)
    if (err := ext_error(result)):
        return fail(err, result)
    return [text(f"Closed {len(ids)} tabs in group {name!r}")]


@tool("browser_close_duplicates", "Find and close all duplicate tabs (same URL). Keeps one per URL.", schema())
async def close_duplicates(args: dict) -> list:
    profile = args.get("profile")
    tabs = send_extension_command("getTabs", {}, profile=profile)
    if (err := ext_error(tabs, list)):
        return fail(err, tabs)
    to_close = find_duplicates(tab_list(tabs))
    if not to_close:
        return [text("No duplicate tabs found")]
    result = send_extension_command("closeTabs", {"tabIds": to_close}, timeout=_close_timeout(len(to_close)), profile=profile)
    if (err := ext_error(result)):
        return fail(err, result)
    return [text(f"Closed {len(to_close)} duplicate tabs")]


@tool("browser_get_memory", "Get memory usage per tab with memory hog detection. Returns tabs sorted by memory.", schema())
async def get_memory(args: dict) -> list:
    result = send_extension_command("getTabsWithMemory", {}, profile=args.get("profile"))
    # A partial answer (some tabs measured, then an error) is still worth returning
    if (err := ext_error(result)) and not (isinstance(result, dict) and result.get("tabs")):
        return fail(err, result)
    return as_json(result)


@tool("browser_get_tab_activity", "Get tab activity data: open duration, last visited, idle time for each tab.", schema())
async def get_tab_activity(args: dict) -> list:
    return ext_result(send_extension_command("getTabActivity", {}, profile=args.get("profile")))


@tool("browser_get_stale_tabs", "Find tabs not visited in X hours. Default threshold is 2 hours.", schema({
    "threshold_hours": {"type": "number", "description": "Hours of inactivity to consider stale", "default": STALE_HOURS},
}))
async def get_stale_tabs(args: dict) -> list:
    return ext_result(send_extension_command("getStaleTabs", {"thresholdHours": args.get("threshold_hours", STALE_HOURS)}, profile=args.get("profile")))


@tool("browser_close_by_ids", "Close tabs by id or handle name. Ids already gone are reported, not an error.", schema({
    "tab_ids": {**TAB_IDS, "description": "Tab ids to close (a list, one id, or \"1,2,3\")"},
}, ["tab_ids"]))
async def close_by_ids(args: dict) -> list:
    tab_ids = args.get("tab_ids", [])
    if not tab_ids:
        return fail("Error: tab_ids is required (a non-empty list)")
    result = send_extension_command("closeTabs", {"tabIds": tab_ids}, timeout=_close_timeout(len(tab_ids)), profile=args.get("profile"))
    if (err := ext_error(result)):
        return fail(err, result)
    # The extension skips ids that no longer exist (closed meanwhile, or renumbered by a browser restart)
    info = result if isinstance(result, dict) else {}
    gone = [i for i in as_list(info.get("alreadyClosed")) if isinstance(i, int)]
    closed = info.get("closed")
    closed = len(closed) if isinstance(closed, list) else closed if isinstance(closed, int) else len(tab_ids) - len(gone)
    return [text(f"Closed {closed} tabs" + (f"; {len(gone)} {'was' if len(gone) == 1 else 'were'} already closed: {gone}" if gone else ""))]


@tool("browser_open_tabs", "Open URLs as new background tabs (any URL the browser accepts, incl. edge://, "
      "chrome:// and extension pages; the browser lets no extension read or click its own pages). "
      "Optionally add them to a named group (reuses an existing group with that name). Waits for them to load "
      "(wait_until=none returns at once). Returns the new tabs as JSON [{tab_id, url, group_id, ready, title}] after the summary line; "
      "refused URLs follow as {failed: [...]}.", schema({
    "urls": {"type": "array", "description": "URLs to open", "items": {"type": "string"}},
    "group": {"type": "string", "description": "Optional group name to put the new tabs in"},
    "color": {"type": "string", "description": "Group color if a new group is created", "default": GROUP_COLOR},
    "wait_until": {"type": "string", "enum": ["load", "none"], "default": "load", "description": "load: wait for all tabs to load (in parallel)"},
    "timeout_ms": {"type": "integer", "default": OPEN_TIMEOUT_MS, "description": f"Total load wait, max {OPEN_TIMEOUT_MAX_MS}"},
    "active": {"type": "boolean", "description": "Focus the first opened tab (also needs allow_focus)", "default": False},
    "allow_focus": {"type": "boolean", "description": "Permit stealing the user's window focus; refused by the extension otherwise", "default": False},
}, ["urls"]))
async def open_tabs(args: dict) -> list:
    profile, urls = args.get("profile"), args.get("urls", [])
    # Any scheme: an agent with a shell can open edge:// anyway (stealing focus, wrong profile); the browser rejects what it can't open
    if not urls or not all(isinstance(u, str) and u for u in urls):
        return fail("Error: urls must be a non-empty list of URL strings")
    wait_until = args.get("wait_until") or "load"
    timeout_ms = min(max(int(args.get("timeout_ms") or OPEN_TIMEOUT_MS), 1000), OPEN_TIMEOUT_MAX_MS)
    payload = {"urls": urls, "active": args.get("active", False), "allowFocus": args.get("allow_focus", False),
               "waitUntil": wait_until, "timeoutMs": timeout_ms}
    result = send_extension_command("openTabs", payload, timeout=DEFAULT_TIMEOUT_S + (timeout_ms / 1000 if wait_until == "load" else 0), profile=profile)
    if (err := ext_error(result, dict)):
        return fail(err, result)
    tab_ids = [i for i in as_list(result.get("tabIds")) if isinstance(i, int)]
    # URLs the browser refused; the tabs that did open are still listed
    failed = [{"url": f.get("url"), "error": f.get("error")} for f in as_list(result.get("failed")) if isinstance(f, dict)]
    msg = f"Opened {result.get('opened', 0)} tabs" + (f" ({len(failed)} refused)" if failed else "")
    # Older extensions return only tabIds; strict=False because a URL the browser refused has no id
    opened = [t for t in as_list(result.get("tabs")) if isinstance(t, dict) and isinstance(t.get("tabId"), int)] \
        or [{"tabId": i, "url": u} for i, u in zip(tab_ids, urls, strict=False)]
    group_ids = {}
    group = args.get("group")
    if group and tab_ids:
        grouped = await dispatch("browser_create_group", {"name": group, "color": args.get("color", GROUP_COLOR), "tab_ids": tab_ids, "profile": profile})
        msg += f"; {grouped[0].text}"
        group_ids = {t["id"]: t.get("groupId", -1) for t in tab_list(send_extension_command("getTabs", {}, profile=profile))}
    tabs = [{"tab_id": t["tabId"], "url": t.get("url"), "group_id": group_ids.get(t["tabId"], -1), "ready": t.get("ready"), "title": t.get("title")}
            for t in opened]
    return [text(msg), text(json.dumps(tabs))] + ([text(json.dumps({"failed": failed}))] if failed else [])


@tool("browser_tab", "Named tab handle: returns the tab a name points to (the tab bound to it, else an open tab matching url/match, "
      "also after a browser restart renumbered the tabs), else opens url in the background. Then pass the name as tab_id to any "
      "tool (--tab_id=stmt). list=true lists the handles, forget=true deletes one (the tab stays open). Never takes focus.", schema({
    "name": {"type": "string", "description": "A letter, then letters, digits, _ . - (at most 40; case-folded). Required unless list"},
    "url": {"type": "string", "description": "Opened when no tab matches; also the default match"},
    "match": {"type": "string", "description": "URL substring (any case, * is a glob); default: url's host+path"},
    "group": {"type": "string", "description": "A new tab joins this group (by title); matching prefers tabs in it"},
    "color": {"type": "string", "default": GROUP_COLOR, "description": "Color of a new group"},
    "tab_id": {"type": "integer", "description": "Name this tab instead of searching"},
    "open": {"type": "boolean", "default": True, "description": "false: fail rather than open a tab"},
    "wait_until": {"type": "string", "enum": ["load", "none"], "default": "load", "description": "For a newly opened tab: load, settle and paint"},
    "timeout_ms": {"type": "integer", "default": HANDLE_TIMEOUT_MS, "description": f"Max {HANDLE_TIMEOUT_MAX_MS}"},
    "forget": {"type": "boolean", "default": False, "description": "Delete the handle"},
    "list": {"type": "boolean", "default": False, "description": "List this profile's handles"},
}))
async def browser_tab(args: dict) -> list:
    given = args.get("name")
    name = given.strip().casefold() if isinstance(given, str) else ""
    op = "list" if args.get("list") else "forget" if args.get("forget") else "get"
    if op != "list" and not name:
        return fail("Error: name is required (or list=true)")
    if op != "list" and not HANDLE_RE.fullmatch(name):
        return fail(f"Error: bad handle name {given!r}: a letter, then letters, digits, _ . - (at most 40 chars)")
    timeout_ms = min(max(int(args.get("timeout_ms") or HANDLE_TIMEOUT_MS), 1000), HANDLE_TIMEOUT_MAX_MS)
    result = send_extension_command("tabHandle", {
        "op": op, "name": name or None, "url": args.get("url"), "match": args.get("match"), "group": args.get("group"),
        "color": args.get("color") or GROUP_COLOR, "tabId": args.get("tab_id"), "open": args.get("open") is not False,
        "waitUntil": args.get("wait_until") or "load", "timeoutMs": timeout_ms,
    }, timeout=DEFAULT_TIMEOUT_S + timeout_ms / 1000, profile=args.get("profile"))
    if (err := ext_error(result, dict)):
        return fail(err, result)
    return [text(json.dumps(result))]
