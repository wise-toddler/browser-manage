"""Rules that pick tabs to close: smart_cleanup categories and browser_close_duplicates. Run: cd mcp-server && uv run python3 tests/test_analysis.py"""

import asyncio
import copy
import json
import os
import re
import sys
import tempfile

# Must be set before ipc/tools import: default screenshot and recording files land here, never in the live dir
os.environ["TAB_MANAGER_DIR"] = tempfile.mkdtemp(prefix="tm-tools-")
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import analysis  # noqa: E402
import server  # noqa: E402,F401  (registers every tool)
import tools.learning as learning  # noqa: E402
import tools.tabs as tabs  # noqa: E402
from tools import dispatch  # noqa: E402

GCP = "https://console.cloud.google.com/logs/query?project="
TABS = [
    {"id": 1, "url": GCP + "alpha", "title": "Logs", "groupId": -1},
    {"id": 2, "url": GCP + "beta", "title": "Logs", "groupId": -1},  # another project: a different page
    {"id": 3, "url": GCP + "alpha", "title": "Logs", "groupId": -1},  # exact repeat of 1
    {"id": 4, "url": "https://example.com/a#x", "title": "A", "groupId": -1},
    {"id": 5, "url": "https://example.com/a#y", "title": "A", "groupId": -1},  # other fragment: a different page
    {"id": 6, "url": "https://github.com/o/r/issues/9", "title": "Sign in fails on Safari · Issue #9", "groupId": -1},  # not a sign-in page
    {"id": 7, "url": "https://accounts.google.com/v3/signin/identifier", "title": "Sign in - Google Accounts", "groupId": -1},
    {"id": 14, "url": "https://app.example.com/oauth/callback?code=1", "title": "", "groupId": -1},
    {"id": 15, "url": "https://app.example.com/signin?next=%2Fhome", "title": "Sign in", "groupId": -1},
    # /signing... is a word, not the /signin page: never safe to close
    {"id": 16, "url": "https://docs.github.com/en/authentication/managing-commit-signature-verification/signing-commits", "title": "Signing commits", "groupId": -1},
    {"id": 17, "url": "https://example.com/blog/signing-day", "title": "Signing day", "groupId": -1},
    {"id": 8, "url": "edge://newtab/", "title": "New tab", "groupId": -1},
    {"id": 9, "url": "about:newtab", "title": "", "groupId": -1},
    {"id": 10, "url": "https://github.com/o/r/pull/1", "title": "PR 1", "groupId": -1},
    {"id": 11, "url": "https://github.com/o/r/pull/2", "title": "PR 2", "groupId": -1},
    {"id": 12, "url": GCP + "alpha", "title": "Logs", "groupId": 5},  # grouped: smart_cleanup never offers it
    {"id": 13, "url": "https://www.google.com/search?q=x", "title": "x - Google Search", "groupId": -1},
]
# No gh calls: PR 1 is merged, the rest open
analysis.check_pr_status = lambda url: "merged" if url.endswith("/pull/1") else "open"
analysis.prefetch_pr_statuses = lambda urls: None


def ids(cats, name):
    """Tab ids in one category."""
    return [t["id"] for t in cats[name]]


SENT = []


def fake_send(action, payload, timeout=10, profile=None):
    """The extension for tab listing, closing and the (empty) learning data."""
    SENT.append((action, payload))
    if action == "getTabs":
        return copy.deepcopy(TABS)
    if action == "closeTabs":
        return {"closed": len(payload["tabIds"])}
    return {"data": []}


tabs.send_extension_command = learning.send_extension_command = fake_send


def main():
    assert analysis.NEW_TAB_URLS == ["edge://newtab/", "chrome://newtab/", "about:newtab", "about:blank"]
    # Drift check: the extension's popup and worker read the same list from extension/src/shared.js
    with open(os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "extension", "src", "shared.js")) as f:
        shared = f.read()
    js_list = json.loads(re.search(r"^export const NEW_TAB_URLS = (\[.*?\]);$", shared, re.M).group(1))
    assert js_list == analysis.NEW_TAB_URLS, f"NEW_TAB_URLS drifted: shared.js {js_list} vs analysis.py {analysis.NEW_TAB_URLS}"
    cats = analysis.categorize_tabs(copy.deepcopy(TABS))
    assert ids(cats, "duplicates") == [3], ids(cats, "duplicates")
    assert ids(cats, "keep") == [1, 2, 4, 5, 6, 16, 17], ids(cats, "keep")
    assert ids(cats, "new_tabs") == [8, 9] and ids(cats, "signin_pages") == [7, 14, 15] and ids(cats, "search_results") == [13]
    assert ids(cats, "merged_prs") == [10] and ids(cats, "open_prs") == [11] and ids(cats, "grouped") == [12]
    print("PASS categories: exact-URL duplicates only (other ?project= or #fragment is kept), sign-in by URL path segment (not title, "
          "not /signing-...), new tabs, PRs, grouped")

    report = json.loads(asyncio.run(dispatch("browser_smart_cleanup", {"profile": "p"}))[0].text)
    assert sorted(report["safe_to_close_ids"]) == [3, 7, 8, 9, 10, 13, 14, 15], report["safe_to_close_ids"]
    print("PASS smart_cleanup: grouped tabs, open PRs, other GCP projects and a 'Sign in fails' issue are never safe to close")

    SENT.clear()
    out = asyncio.run(dispatch("browser_close_duplicates", {"profile": "p"}))[0].text
    closed = [p["tabIds"] for a, p in SENT if a == "closeTabs"]
    # Exact-URL repeats in any group (12 repeats 1), and every new-tab page
    assert closed and sorted(closed[0]) == [3, 8, 9, 12] and out == "Closed 4 duplicate tabs", (closed, out)
    print("PASS close_duplicates: exact URL in any group plus new tabs; other GCP projects stay open")


if __name__ == "__main__":
    main()
