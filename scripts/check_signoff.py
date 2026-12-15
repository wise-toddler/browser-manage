#!/usr/bin/env python3
"""Refuse a release while a golden change in CHANGES.md lacks the owner's approval (its Approved cell says pending)."""

# Usage: python3 scripts/check_signoff.py [mcp-server/tests/golden/CHANGES.md]
# Reads only each table row's last cell (the Approved column), so a row whose case text mentions "pending" (a pending
# TTL) never blocks; exit 0 when every row is approved, 1 when a row is pending or empty, 2 when the file is missing,
# unreadable or has no table with an Approved column (fail closed: release.yml publishes only on 0)
import re
import sys

DEFAULT = "mcp-server/tests/golden/CHANGES.md"
PENDING = re.compile(r"\bpending\b", re.IGNORECASE)
# A table cell boundary: a pipe not escaped with a backslash
CELL = re.compile(r"(?<!\\)\|")
SEPARATOR = re.compile(r"^[\s|:-]+$")


def cells(line: str) -> list[str]:
    """The cells of a markdown table row, outer pipes dropped."""
    parts = [p.strip() for p in CELL.split(line.strip())]
    return parts[1:-1] if len(parts) >= 3 else []


def unapproved(text: str) -> tuple[list[tuple[int, str]], bool]:
    """(line number, case) of every row whose Approved cell is empty or says pending, and whether a table was found."""
    found, bad = False, []
    # None outside a table; inside one, whether its header's last column is Approved (only those rows are checked)
    approvals: bool | None = None
    for n, line in enumerate(text.splitlines(), 1):
        row = cells(line) if line.lstrip().startswith("|") else []
        if not row:
            approvals = None
        elif approvals is None:
            approvals = row[-1].lower() == "approved"
            found = found or approvals
        elif approvals and not SEPARATOR.match(line) and (not row[-1] or PENDING.search(row[-1])):
            bad.append((n, row[0][:100]))
    return bad, found


def main(argv: list[str]) -> int:
    """Check the file; print the rows that block the release."""
    path = argv[1] if len(argv) > 1 else DEFAULT
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read()
    except OSError as e:
        print(f"::error::{path}: can't read it ({e}), so the golden changes' sign-offs are unchecked")
        return 2
    bad, found = unapproved(text)
    if not found:
        print(f"::error::{path}: no table with an Approved column, so the golden changes' sign-offs are unchecked")
        return 2
    for n, case in bad:
        print(f"::error::{path}:{n}: awaits the owner's sign-off: {case}")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
