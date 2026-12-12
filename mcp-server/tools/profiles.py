"""Multi-profile tools: list connected profiles, search across them, reload the extension."""

import json
from typing import Any

from ipc import get_active_profiles, match_profiles, profile_key, profile_label, send_extension_command, send_to_entry
from tools.registry import tool
from tools.results import Args, Content, as_json, ext_error, fail, text
from tools.schemas import schema
from tools.shapes import tab_list, tab_row

# An optional filter here, not the target every other tool requires
PROFILE_FILTER = {"profile": {"type": "string", "description": "Only this profile"}}


def _profiles(profile: str | None) -> list[dict[str, Any]] | str:
    """Active profiles, only those `profile` names when given; 'Error: ...' text when it names none."""
    active = get_active_profiles()
    if not profile:
        return active
    return match_profiles(profile, active) or f"Error: Profile '{profile}' not found. Active: {[profile_label(p) for p in active]}"


@tool("browser_list_profiles", "List the connected browser profiles.", schema(PROFILE_FILTER, profile=False))
async def list_profiles(args: Args) -> Content:
    profiles = _profiles(args.get("profile"))
    return fail(profiles) if isinstance(profiles, str) else as_json(profiles)


@tool("browser_search_all_tabs", "Search tabs of every connected profile by title or URL substring.", schema({
    "query": {"type": "string"},
    **PROFILE_FILTER,
}, ["query"], profile=False))
async def search_all_tabs(args: Args) -> Content:
    query = args.get("query", "").lower()
    profiles = _profiles(args.get("profile"))
    if isinstance(profiles, str):
        return fail(profiles)
    all_results = []
    for p in profiles:
        tabs = send_to_entry(p, "getTabs", {})
        if isinstance(tabs, list):
            for t in tab_list(tabs):
                if query in t['title'].lower() or query in t['url'].lower():
                    all_results.append({**tab_row(t), 'profile': profile_key(p)})
    return as_json(all_results)


@tool("browser_reload_extension", "Reload the extension from disk in one profile (after extension code changes).", schema())
async def reload_extension(args: Args) -> Content:
    result = send_extension_command("reloadExtension", {}, profile=args.get("profile"))
    if (err := ext_error(result)):
        return fail(err, result)
    return [text(json.dumps(result))]
