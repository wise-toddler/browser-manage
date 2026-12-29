#!/usr/bin/env python3
"""Refuse a change to a golden file that no new or changed row of CHANGES.md names (ci.yml's lint job, on PRs)."""

# Usage: python3 scripts/check_golden_rows.py <base commit>
# The replays compare the code with the golden files as they are, so editing both together passes them; this asks for
# the row that tells the owner, with the golden's file name in it: a new one, or an old one whose Approved cell changed
# too (else the new output would go out under the old approval). A new golden file changes nothing an agent saw, so it
# needs none. Exit 0 when fine, 1 when a row is missing, 2 when git
# can't tell
# Only the replay goldens (GOLDENS), not tools_list.golden.json: it holds the tools' descriptions, not their output, and
# an edit there is reviewed in README's tool table
import os
import re
import subprocess
import sys
from difflib import SequenceMatcher

from check_signoff import cells

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CHANGES = "mcp-server/tests/golden/CHANGES.md"
# From this much alike on (0..1, their Approved cells left out), an added row is a removed one edited, not a new one
SAME_ROW = 0.5
JSON_NAME = re.compile(r"[\w-]+\.json\b")
GOLDENS = ("extension/test/golden", "mcp-server/tests/golden/tools")


def git(root: str, *args: str) -> str:
    """A git command's output in the checkout at root."""
    return subprocess.run(["git", *args], cwd=root, check=True, capture_output=True, text=True).stdout


def asking_rows(table: str) -> list[list[str]]:
    """The rows a diff of CHANGES.md adds, less the ones that are an old row edited with its Approved cell as it was."""
    lines = table.splitlines()
    before, rows = ([cells(line[1:]) for line in lines if line.startswith(sign)] for sign in ("-|", "+|"))

    def alike(a: list[str], b: list[str]) -> float:
        """How much two rows' text before the Approved cell is the same."""
        return SequenceMatcher(None, " | ".join(a[:-1]), " | ".join(b[:-1]), autojunk=False).ratio()

    for old in before:
        # However much of it was rewritten: a row on the same golden under the same approval is the old one
        files = set(JSON_NAME.findall(" | ".join(old)))
        rows = [row for row in rows if row[-1:] != old[-1:] or files.isdisjoint(JSON_NAME.findall(" | ".join(row)))]
        edited = max(rows, key=lambda row: alike(old, row), default=None)
        if edited is not None and edited[-1:] == old[-1:] and alike(old, edited) >= SAME_ROW:
            rows.remove(edited)
    return rows


def unnamed(changed: list[str], table: str) -> list[str]:
    """The changed goldens whose file name is in no row the diff of CHANGES.md adds, or changes with its approval."""
    rows = [" | ".join(row) for row in asking_rows(table)]
    names = {path: re.compile(rf"(?<![\w.-]){re.escape(os.path.basename(path))}(?!\w)") for path in changed}
    return [path for path, name in names.items() if not any(name.search(row) for row in rows)]


def main(argv: list[str], root: str = ROOT) -> int:
    """Check what changed since the tree forked from the base; print the goldens left without a row."""
    if len(argv) != 2:
        print("usage: check_golden_rows.py <base commit>", file=sys.stderr)
        return 2
    try:
        fork = git(root, "merge-base", argv[1], "HEAD").strip()
        # --no-renames: a moved golden is its old path deleted; filter a: not the added ones
        changed = git(root, "diff", "--name-only", "--no-renames", "--diff-filter=a", fork, "HEAD", "--", *GOLDENS)
        table = git(root, "diff", "-U0", "--no-renames", fork, "HEAD", "--", CHANGES)
    except (OSError, subprocess.CalledProcessError) as e:
        print(f"::error::git can't tell what changed since {argv[1]}: {getattr(e, 'stderr', '') or e}")
        return 2
    missing = unnamed(changed.splitlines(), table)
    for path in missing:
        print(f"::error file={path}::this golden changed, but no added or changed row of {CHANGES} names "
              f"{os.path.basename(path)}")
    return 1 if missing else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
