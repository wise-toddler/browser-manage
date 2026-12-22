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
ROW = TABLE + "| new | pending |\n"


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


def run(change: dict[str, str | None], base: str | None = None) -> int:
    """The check's exit status for a branch that makes this change on BASE."""
    with tempfile.TemporaryDirectory() as root:
        git(root, "init", "-q")
        first = commit(root, dict(BASE))
        commit(root, change)
        with contextlib.redirect_stdout(io.StringIO()):
            return gate.main(["check_golden_rows.py", base or first], root)


def check_change_needs_a_row() -> None:
    """[R8-P-1] a changed or deleted golden without an added or changed row fails, on either side; with one it passes."""
    for change in ({JS: "2\n"}, {PY: "2\n"}, {JS: None}, {JS: "2\n", gate.CHANGES: TABLE + "\nprose\n"},
                   {JS: "2\n", gate.CHANGES: TABLE.replace("| old | approved |\n", "")}):
        assert run(change) == 1, change
    assert run({JS: "2\n", gate.CHANGES: ROW}) == 0
    assert run({PY: "2\n", gate.CHANGES: TABLE.replace("| old |", "| old, changed |")}) == 0
    print("PASS [R8-P-1] a changed or deleted golden needs an added or changed CHANGES.md row")


def check_the_rest_passes() -> None:
    """[R8-P-1] no golden touched, or only new ones, needs no row; an unknown base fails closed (2)."""
    assert run({"README.md": "y\n"}) == 0
    assert run({"extension/test/golden/new.json": "1\n"}) == 0
    assert run({"README.md": "y\n"}, base="0" * 40) == 2
    print("PASS [R8-P-1] other changes and new goldens need no row; a base git doesn't know exits 2")


def check_ci_runs_it() -> None:
    """[R8-P-1] ci.yml's lint job runs the check on a pull request's base."""
    with open(os.path.join(ROOT, ".github", "workflows", "ci.yml"), encoding="utf-8") as f:
        lint = f.read().split("\n  lint:\n", 1)[1].split("\n  node-unit:\n", 1)[0]
    for line in ("if: github.event_name == 'pull_request'", "BASE_SHA: ${{ github.event.pull_request.base.sha }}",
                 'run: python3 scripts/check_golden_rows.py "$BASE_SHA"', "fetch-depth: 0"):
        assert line in lint, line
    print("PASS [R8-P-1] ci.yml's lint job runs the check on a pull request")


def main() -> None:
    """Run every check; list the failures at the end."""
    failed = []
    for check in (check_change_needs_a_row, check_the_rest_passes, check_ci_runs_it):
        try:
            check()
        except Exception:
            failed.append(check.__name__)
            print(f"FAIL {check.__name__}\n{traceback.format_exc()}")
    assert not failed, f"failed: {failed}"


if __name__ == "__main__":
    main()
