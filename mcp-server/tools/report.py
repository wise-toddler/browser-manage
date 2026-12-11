"""browser_tab_report: the read-only tab-hygiene and learning reports in one tool, each run by its (hidden) old tool."""

import json
from typing import Any

import tools.learning  # noqa: F401  (registers the learning reports this tool runs)
from tools import Failed, tool, schema, dispatch, fail, as_json
from tools.tabs import STALE_HOURS

# kind -> the hidden tool that makes that report (its result is returned with tab rows keyed tab_id)
KINDS = {
    "cleanup": "browser_smart_cleanup",
    "stale": "browser_get_stale_tabs",
    "activity": "browser_get_tab_activity",
    "memory": "browser_get_memory",
    "predictions": "browser_get_predictions",
    "decisions": "browser_get_decision_log",
    "domains": "browser_get_domain_stats",
}
# Arguments that only one kind takes
KIND_OPTIONS = {"check_prs": "cleanup", "threshold_hours": "stale"}


def tab_ids(value: Any) -> Any:
    """value with every tab row ({id, url or title, ...}) keyed tab_id instead of id, tab_id first; the rest unchanged."""
    if isinstance(value, list):
        return [tab_ids(v) for v in value]
    if not isinstance(value, dict):
        return value
    out = {k: tab_ids(v) for k, v in value.items()}
    if isinstance(value.get("id"), int) and not isinstance(value.get("id"), bool) and ("url" in value or "title" in value):
        out = {"tab_id": out.pop("id"), **out}
    return out


@tool("browser_tab_report", "Read-only tab reports, kind: cleanup (merged/closed PRs, duplicates, sign-in/search/new-tab "
      "pages; safe_to_close_ids), stale (idle over threshold_hours), activity, memory (JS heap, hogs), predictions, "
      "decisions (close/keep log), domains.", schema({
    "kind": {"type": "string", "enum": list(KINDS)},
    "check_prs": {"type": "boolean", "default": True, "description": "cleanup only: PR status via gh"},
    "threshold_hours": {"type": "number", "default": STALE_HOURS, "description": "stale only"},
}, ["kind"]))
async def tab_report(args: dict) -> list:
    kind = args.get("kind")
    if kind not in KINDS:
        return fail(f"Error: kind must be one of {', '.join(KINDS)}")
    for option, only in KIND_OPTIONS.items():
        if option in args and kind != only:
            return fail(f"Error: {option} only applies to kind={only}")
    out = await dispatch(KINDS[kind], {k: v for k, v in args.items() if k != "kind"})
    if isinstance(out, Failed):
        return out
    try:
        return as_json(tab_ids(json.loads(out[0].text)))
    except (ValueError, AttributeError, IndexError):
        return out
