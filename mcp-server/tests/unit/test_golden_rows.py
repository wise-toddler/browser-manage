"""[R8-P-1] scripts/check_golden_rows.py: a changed golden needs a CHANGES.md row. Run: cd mcp-server && uv run python3 tests/unit/test_golden_rows.py"""

# The replays compare the code with the golden files as they are, so a change that edits both passes them: CI's lint job
# runs this check on a pull request. Here on a throwaway git repo
import contextlib
import io
import os
import subprocess
import sys
import tempfile
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
sys.path.insert(0, os.path.join(ROOT, "scripts"))

import check_golden_rows as gate  # noqa: E402

TABLE = "# Golden changes\n\n| Case | Approved |\n|---|---|\n| old | approved |\n"
JS, PY = "extension/test/golden/ping.json", "mcp-server/tests/golden/tools/browser_tab.json"
BASE = {JS: "1\n", PY: "1\n", gate.CHANGES: TABLE, "README.md": "x\n"}
ROW = TABLE + "| `ping.json` \"b\" | pending |\n"


def git(root: str, *args: str) -> str:
    """A git command in the throwaway repo (its own author, no hooks)."""
    return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", *args],
                          cwd=root, check=True, capture_output=True, text=True).stdout.strip()


def commit(root: str, files: dict[str, str | None]) -> str:
    """Write (None: delete) the files and commit them; the commit."""
    for rel, text in files.items():
        path = os.path.join(root, rel)
        if text is None:
            os.unlink(path)
            continue
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "c")
    return git(root, "rev-parse", "HEAD")


def run(change: dict[str, str | None], base: str | None = None, first: dict[str, str | None] | None = None) -> int:
    """The check's exit status for a branch that makes this change on BASE (with the files of first over it)."""
    with tempfile.TemporaryDirectory() as root:
        git(root, "init", "-q")
        start = commit(root, {**BASE, **(first or {})})
        commit(root, change)
        with contextlib.redirect_stdout(io.StringIO()):
            return gate.main(["check_golden_rows.py", base or start], root)


def check_change_needs_a_row() -> None:
    """[R8-P-1] a changed or deleted golden without an added or changed row fails, on either side; with one it passes."""
    for change in ({JS: "2\n"}, {PY: "2\n"}, {JS: None}, {JS: "2\n", gate.CHANGES: TABLE + "\nprose\n"},
                   {JS: "2\n", gate.CHANGES: TABLE.replace("| old | approved |\n", "")},
                   # A row about something else, one for the other of two goldens, a name inside a longer one
                   {JS: "2\n", gate.CHANGES: TABLE + "| new | pending |\n"}, {JS: "2\n", PY: "2\n", gate.CHANGES: ROW},
                   {JS: "2\n", gate.CHANGES: TABLE + "| mapping.json | pending |\n"}):
        assert run(change) == 1, change
    assert run({JS: "2\n", gate.CHANGES: ROW}) == 0
    assert run({PY: "2\n", gate.CHANGES: TABLE.replace("| old | approved |", "| old, browser_tab.json | pending |")}) == 0
    # A row that already named the golden, only spaced anew, tells the owner nothing
    assert run({JS: "3\n", gate.CHANGES: ROW.replace("| pending", "|  pending")}, first={gate.CHANGES: ROW}) == 1
    print("PASS [R8-P-1] a changed or deleted golden needs an added or changed CHANGES.md row that names it")


def check_an_old_approval_covers_nothing_new() -> None:
    """[R8-P-1] a golden changed again under an approved row edited in place fails; a new row, or a new Approved cell, passes."""
    signed = TABLE + "| `ping.json` \"b\" answers x | approved 2026-12-22 |\n"
    other = "| `browser_tab.json` a wholly different case | approved 2026-12-22 |\n"
    edited = signed.replace("answers x", "answers y")
    assert run({JS: "3\n", gate.CHANGES: edited}, first={gate.CHANGES: signed}) == 1
    assert run({PY: "3\n", gate.CHANGES: signed.replace("answers x", "answers x, browser_tab.json")}, first={gate.CHANGES: signed}) == 1
    assert run({JS: "3\n", gate.CHANGES: edited.replace("2026-12-22", "2026-12-29")}, first={gate.CHANGES: signed}) == 0
    # An approved row that named no golden, given a name
    unnamed = TABLE + "| The unknown-tool text of every tool | approved 2026-12-22 |\n"
    named = unnamed.replace("every tool", "every tool, `ping.json`")
    assert run({JS: "3\n", gate.CHANGES: named}, first={gate.CHANGES: unnamed}) == 1
    # Rewritten from end to end, still on that golden under that approval; with an approval of its own it passes
    rewritten = TABLE + "| Something else altogether, now in `ping.json`: every word of this row is another one | approved 2026-12-22 |\n"
    assert run({JS: "3\n", gate.CHANGES: rewritten}, first={gate.CHANGES: signed}) == 1
    assert run({JS: "3\n", gate.CHANGES: rewritten + other}, first={gate.CHANGES: signed}) == 1
    assert run({JS: "3\n", gate.CHANGES: rewritten.replace("2026-12-22", "2026-12-29")}, first={gate.CHANGES: signed}) == 0
    # A new row that says the same approval as the edited one is still new
    assert run({PY: "3\n", gate.CHANGES: edited + other}, first={gate.CHANGES: signed}) == 0
    assert run({JS: "3\n", PY: "3\n", gate.CHANGES: edited + other}, first={gate.CHANGES: signed}) == 1
    print("PASS [R8-P-1] an approved row edited in place covers no new golden change unless its Approved cell changed too")


def check_the_rest_passes() -> None:
    """[R8-P-1] no golden touched, or only new ones, needs no row; an unknown base fails closed (2)."""
    assert run({"README.md": "y\n"}) == 0
    assert run({"extension/test/golden/new.json": "1\n"}) == 0
    assert run({"README.md": "y\n"}, base="0" * 40) == 2
    print("PASS [R8-P-1] other changes and new goldens need no row; a base git doesn't know exits 2")


def check_merge_parent_is_the_base() -> None:
    """[R8-P-1] on a pull request's merge commit, HEAD^1 leaves out what main gained since: another PR's row doesn't count for this one."""
    with tempfile.TemporaryDirectory() as root:
        git(root, "init", "-q", "-b", "main")
        fork = commit(root, dict(BASE))
        git(root, "checkout", "-q", "-b", "pr")
        commit(root, {JS: "2\n"})
        git(root, "checkout", "-q", "main")
        commit(root, {PY: "2\n", gate.CHANGES: ROW + "| browser_tab.json | pending |\n"})
        git(root, "merge", "-q", "--no-edit", "pr")
        with contextlib.redirect_stdout(io.StringIO()) as out:
            assert gate.main(["check_golden_rows.py", "HEAD^1"], root) == 1
        assert JS in out.getvalue() and PY not in out.getvalue(), out.getvalue()
        # Why ci.yml doesn't pass the event's base commit: one main has moved past lets main's row through
        with contextlib.redirect_stdout(io.StringIO()):
            assert gate.main(["check_golden_rows.py", fork], root) == 0
    print("PASS [R8-P-1] against the merge commit's first parent, a row from main doesn't cover this PR's golden")


def check_ci_runs_it() -> None:
    """[R8-P-1] ci.yml's lint job runs the check on a pull request's merge commit, against its first parent (main)."""
    with open(os.path.join(ROOT, ".github", "workflows", "ci.yml"), encoding="utf-8") as f:
        lint = f.read().split("\n  lint:\n", 1)[1].split("\n  node-unit:\n", 1)[0]
    for line in ("if: github.event_name == 'pull_request'", "run: python3 scripts/check_golden_rows.py HEAD^1\n", "fetch-depth: 0"):
        assert line in lint, line
    print("PASS [R8-P-1] ci.yml's lint job runs the check on a pull request")


def main() -> None:
    """Run every check; list the failures at the end."""
    failed = []
    for check in (check_change_needs_a_row, check_an_old_approval_covers_nothing_new, check_the_rest_passes, check_merge_parent_is_the_base, check_ci_runs_it):
        try:
            check()
        except Exception:
            failed.append(check.__name__)
            print(f"FAIL {check.__name__}\n{traceback.format_exc()}")
    assert not failed, f"failed: {failed}"


if __name__ == "__main__":
    main()
