"""browser_tab_report: the read-only tab-hygiene and learning reports in one tool, each made by a function in tabs.py or learning.py."""

import json
from collections.abc import Callable
from typing import Any

from tools.learning import cleanup_report, decisions_report, domains_report, predictions_report
from tools.registry import tool
from tools.results import Args, Content, Failed, as_json, fail, text_of
from tools.schemas import schema
from tools.tabs import STALE_HOURS, activity_report, memory_report, stale_report

# kind -> the function that makes that report (its result is returned with tab rows keyed tab_id). The old hidden tools
# (browser_smart_cleanup, browser_get_stale_tabs...) call the same functions, so they can go without touching this one
KINDS: dict[str, Callable[[Args], Content]] = {
    "cleanup": cleanup_report,
    "stale": stale_report,
    "activity": activity_report,
    "memory": memory_report,
    "predictions": predictions_report,
    "decisions": decisions_report,
    "domains": domains_report,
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
async def tab_report(args: Args) -> Content:
    kind = args.get("kind")
    if kind not in KINDS:
        return fail(f"Error: kind must be one of {', '.join(KINDS)}")
    for option, only in KIND_OPTIONS.items():
        if option in args and kind != only:
            return fail(f"Error: {option} only applies to kind={only}")
    out = KINDS[kind]({k: v for k, v in args.items() if k != "kind"})
    if isinstance(out, Failed):
        return out
    try:
        return as_json(tab_ids(json.loads(text_of(out))))
    except ValueError:
        return out
