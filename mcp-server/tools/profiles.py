"""Multi-profile tools: list connected profiles, search across them, reload the extension."""

import json

from ipc import get_active_profiles, match_profiles, profile_key, profile_label, send_extension_command, send_to_entry
from tools import tool, schema, text, fail, as_json, ext_error, tab_list

# An optional filter here, not the target every other tool requires
PROFILE_FILTER = {"profile": {"type": "string", "description": "Only this profile (popup name or key)"}}


def _profiles(profile: str | None) -> list[dict] | str:
    """Active profiles, only those `profile` names when given; 'Error: ...' text when it names none."""
    active = get_active_profiles()
    if not profile:
        return active
    return match_profiles(profile, active) or f"Error: Profile '{profile}' not found. Active: {[profile_label(p) for p in active]}"


@tool("browser_list_profiles", "List all active browser profiles connected via extension.", schema(PROFILE_FILTER, profile=False))
async def list_profiles(args: dict) -> list:
    profiles = _profiles(args.get("profile"))
    return fail(profiles) if isinstance(profiles, str) else as_json(profiles)


@tool("browser_search_all_tabs", "Search tabs across all browsers and profiles by title or URL pattern.", schema({
    "query": {"type": "string", "description": "Search string to match against tab title or URL"},
    **PROFILE_FILTER,
}, ["query"], profile=False))
async def search_all_tabs(args: dict) -> list:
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
                    t['profile'] = profile_key(p)
                    all_results.append(t)
    return as_json(all_results)


@tool("browser_reload_extension", "Reload the extension from disk in one profile (what the edge://extensions "
      "refresh button does). Use after extension code changes.", schema())
async def reload_extension(args: dict) -> list:
    result = send_extension_command("reloadExtension", {}, profile=args.get("profile"))
    if (err := ext_error(result)):
        return fail(err, result)
    return [text(json.dumps(result))]
