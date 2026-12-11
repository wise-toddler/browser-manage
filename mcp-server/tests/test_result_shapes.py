"""Every tool survives odd extension results (wrong type, missing or null fields): text back, never an exception. Run: cd mcp-server && uv run python3 tests/test_result_shapes.py"""

import asyncio
import os
import sys
import tempfile
import traceback

TMP = tempfile.mkdtemp(prefix="tm-shapes-")
# Must be set before ipc/tools import: they read it once
os.environ["TAB_MANAGER_DIR"] = TMP
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import server  # noqa: E402,F401  (registers every tool)
import tools.actions  # noqa: E402
import tools.capture  # noqa: E402
import tools.debug  # noqa: E402
import tools.learning  # noqa: E402
import tools.page  # noqa: E402
import tools.profiles  # noqa: E402
import tools.record  # noqa: E402
import tools.script  # noqa: E402
import tools.sheets  # noqa: E402
import tools.tabs  # noqa: E402
from tools import REGISTRY, dispatch  # noqa: E402

ODD = [None, "oops", 5, [1, "x", None], [{"id": "a", "url": None, "title": None, "groupInfo": "g", "groupId": None}],
       {"ok": True}, {"error": "boom"},
       {"tabs": "x", "tabIds": "x", "opened": None, "lines": "x", "scroll": None, "matches": None, "messages": None,
        "requests": [None, 1], "result": None, "data": "x", "viewport": "x", "crop": None, "truncated": True}]
ARGS = {
    "browser_create_group": {"name": "G", "tab_ids": [1]}, "browser_close_group": {"name": "G"},
    "browser_search_all_tabs": {"query": "example"}, "browser_smart_cleanup": {"check_prs": False},
    "browser_close_by_ids": {"tab_ids": [1]}, "browser_open_tabs": {"urls": ["https://example.com/"], "group": "G"},
    "browser_run_script": {"tab_id": 1, "code": "1"}, "browser_screenshot": {"tab_id": 1, "full_page": True, "tile": True},
    "browser_action": {"tab_id": 1, "action": "click", "x": 1, "y": 1},
    "browser_debug": {"tab_id": 1}, "browser_read_console": {"tab_id": 1}, "browser_read_network": {"tab_id": 1},
    "browser_batch": {"actions": [{"tool": "browser_get_tabs_ext", "args": {}}]}, "browser_record": {"tab_id": 1, "action": "start"},
    "browser_read_page": {"tab_id": 1}, "browser_find": {"tab_id": 1, "query": "more"}, "browser_get_page_text": {"tab_id": 1},
    "browser_wait_for": {"tab_id": 1, "selector": "a"}, "browser_upload": {"tab_id": 1, "selector": "input", "paths": [__file__]},
    "browser_set_viewport": {"tab_id": 1, "width": 390, "height": 844}, "browser_sheets_write": {"tab_id": 1, "cells": {"B2": "hi"}},
}
current = [None]


def fake_send(action, payload, timeout=10, profile=None):
    """The extension answering every call with the current odd value."""
    return current[0]


for mod in (tools.tabs, tools.profiles, tools.learning, tools.script, tools.page, tools.capture, tools.actions, tools.debug, tools.sheets):
    mod.send_extension_command = fake_send  # type: ignore[attr-defined]
tools.profiles.send_to_entry = lambda entry, action, payload, timeout=10: current[0]
tools.profiles.get_active_profiles = lambda: [{"browser": "edge", "profile": "p", "last_seen": 0}]
tools.sheets.SAVE_WAIT_S = 0


def main():
    failures = []
    for value in ODD:
        current[0] = value
        for name in REGISTRY:
            try:
                out = asyncio.run(dispatch(name, {"profile": "p", **ARGS.get(name, {})}))
                assert isinstance(out, list) and out and all(getattr(c, "type", None) in ("text", "image") for c in out), out
            except Exception:
                failures.append(f"{name} with {value!r:.60}: {traceback.format_exc().strip().splitlines()[-1]}")
        tools.record._discard_all()
    assert not failures, "\n".join(failures)
    print(f"PASS all {len(REGISTRY)} tools return content for {len(ODD)} odd extension results (wrong types, null fields)")

    # Wrong top-level types are named as errors, not passed on as if they were the answer
    for name, args, value in (("browser_open_tabs", {"urls": ["https://e.com/"]}, [1, 2]), ("browser_close_duplicates", {}, {"ok": True}),
                              ("browser_smart_cleanup", {"check_prs": False}, {"ok": True}), ("browser_get_predictions", {}, "oops"),
                              ("browser_read_page", {"tab_id": 1}, [1]), ("browser_sheets_write", {"tab_id": 1, "cells": {"B2": "x"}}, {"ok": True})):
        current[0] = value
        text = asyncio.run(dispatch(name, {"profile": "p", **args}))[0].text
        assert text.startswith("Error: unexpected result"), (name, text)
    print("PASS a list where a dict is due (and the reverse) is reported as 'Error: unexpected result'")


if __name__ == "__main__":
    main()
