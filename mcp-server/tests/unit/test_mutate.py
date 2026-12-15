"""[R6-TP-T5] scripts/mutate.py --only-touched: which curated mutants a change touches. Run: cd mcp-server && uv run python3 tests/unit/test_mutate.py"""

# The PR mutation gate (ci.yml `mutants`) runs only the mutants a PR touches, so the rule that picks them must not miss
# one: a mutant is touched by a change to its file (or its `more` files), its tests, its mutants.json entry, the
# generator that writes from its sources, or its target's harness; the selection is a pure function of the changed
# paths and the base entries (why_touched), checked here on the real mutants.json.
import os
import sys
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
sys.path.insert(0, os.path.join(ROOT, "scripts"))

import mutate  # noqa: E402

MUTANTS = mutate.load(ROOT)
BEFORE = {m["id"]: m for m in MUTANTS}


def picked(changed: set[str], before: dict[str, dict[str, object]] = BEFORE) -> list[str]:
    """The ids why_touched picks for these changed paths."""
    return [m["id"] for m in MUTANTS if mutate.why_touched(m, changed, before)]


def check_own_files_and_tests() -> None:
    """[R6-TP-T5] a mutant is touched by its file, a `more` file and its test files, and by nothing unrelated."""
    assert picked(set()) == [] and picked({"README.md", "docs/architecture.md"}) == []
    for m in MUTANTS:
        for path, _, _ in mutate.edits(m):
            assert m["id"] in picked({path}), (m["id"], path)
        for t in m["tests"]:
            assert m["id"] in picked({t}), (m["id"], t)
    print(f"PASS [R6-TP-T5] each of the {len(MUTANTS)} mutants is touched by its files and its tests; unrelated files touch none")


def check_entry_generator_harness() -> None:
    """[R6-TP-T5] a new or changed mutants.json entry, its sources' generator and its target's harness touch a mutant."""
    first = MUTANTS[0]
    assert picked(set(), {k: v for k, v in BEFORE.items() if k != first["id"]}) == [first["id"]]
    assert picked(set(), {**BEFORE, first["id"]: {**first, "replace": "x"}}) == [first["id"]]
    page = [m["id"] for m in MUTANTS if m["file"].startswith("extension/page-src/")]
    assert page and set(page) <= set(picked({"scripts/gen/page.mjs"})), page
    js = {m["id"] for m in MUTANTS if m["target"] in ("js", "chrome")}
    py = {m["id"] for m in MUTANTS if m["target"] in ("py", "py39")}
    assert set(picked({"extension/test/harness/fake-chrome.mjs"})) == js
    assert set(picked({"mcp-server/tests/fakes.py"})) == py
    assert set(mutate.RUNS_ALL) == {"scripts/mutate.py", "scripts/test.sh"}
    print("PASS [R6-TP-T5] a changed entry, the page generator, a JS or Python harness touch their mutants; "
          "mutate.py and test.sh touch all")


def main() -> None:
    """Run every check; list the failures at the end."""
    failed = []
    for check in (check_own_files_and_tests, check_entry_generator_harness):
        try:
            check()
        except Exception:
            failed.append(check.__name__)
            print(f"FAIL {check.__name__}\n{traceback.format_exc()}")
    assert not failed, f"failed: {failed}"


if __name__ == "__main__":
    main()
