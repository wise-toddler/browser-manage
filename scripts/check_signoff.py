#!/usr/bin/env python3
"""Refuse a release while a golden change in CHANGES.md lacks the owner's approval (a cell not saying approved)."""

# Usage: python3 scripts/check_signoff.py [mcp-server/tests/golden/CHANGES.md]
# Reads only each table row's last cell (the Approved column), so a row whose case text mentions "pending" (a pending
# TTL) never blocks; exit 0 when every row says approved, 1 when one doesn't (empty, pending, TBD, not approved, or
# approved beside text this script doesn't know) or a table has no Approved column, 2 when the file is missing,
# unreadable or has no table with an Approved column at all (fail closed: release.yml publishes only on 0)
import re
import sys

DEFAULT = "mcp-server/tests/golden/CHANGES.md"
# Where a row came from, which may stand before the approval: any other text there could take the approval back
ORIGIN = (r"Round \d+(?: (?:WS-[A-Z]|fix|js|py|proc|browsers))?|Coordinator decision|Crop follow-up"
          r"|Deliberate per (?:the spec|D\d+)|Accepted \(D\d+\)|\w+'s PR #\d+")
# The one note that may follow it (docs/releasing.md: how a delegated sign-off counts)
DELEGATED = r"\(the owner delegated the call to [\w-]+\)"
# A whole Approved cell: nothing else may be in it
APPROVED = re.compile(rf"(?:(?:{ORIGIN}); )?approved(?: by the owner)?(?: \d{{4}}-\d\d-\d\d)?(?: {DELEGATED})?",
                      re.IGNORECASE)
# A table cell boundary: a pipe not escaped with a backslash
CELL = re.compile(r"(?<!\\)\|")
SEPARATOR = re.compile(r"^[\s|:-]+$")


def cells(line: str) -> list[str]:
    """The cells of a markdown table row, outer pipes dropped."""
    parts = [p.strip() for p in CELL.split(line.strip())]
    if len(parts) < 2:
        return []
    return parts[parts[0] == "" : len(parts) - (parts[-1] == "")]


def approved(cell: str) -> bool:
    """Whether an Approved cell says so: ['Round 7 WS-A; '] approved [by the owner] [date] [(delegation note)]."""
    return bool(APPROVED.fullmatch(cell))


def unapproved(text: str) -> tuple[list[tuple[int, str]], bool]:
    """(line number, case) of every row whose Approved cell doesn't say approved, and whether a table was found."""
    bad = []
    # Every row needs an approval: under a header whose last column is Approved, and in the rest of such a table split
    # by a blank or comment line (rows with no header of their own). A row's Approved cell is everything from the
    # header's last column on (a short row reads empty, a stray pipe can't hide a pending). A table under any other
    # header can't be read for approvals, so its header blocks. Only the first header, repeated as it is, is one again,
    # and a separator line stands only under a header: a row can't pass for a header by having one below it
    inside = False
    head: list[str] = []
    under = 0  # the line of the last header's separator
    lines = text.split("\n")
    for n, line in enumerate(lines, 1):
        row = cells(line)
        starts, inside = bool(row) and not inside, bool(row)
        header = starts and n < len(lines) and cells(lines[n]) and SEPARATOR.match(lines[n])
        if header and row[-1].lower() == "approved" and row == (head or row):
            head, under = row, n + 1
            continue
        if row and n != under and not approved(" | ".join(row[max(len(head), 1) - 1 :])):
            bad.append((n, row[0][:100]))
    return bad, bool(head)


def main(argv: list[str]) -> int:
    """Check the file; print the rows that block the release."""
    path = argv[1] if len(argv) > 1 else DEFAULT
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read()
    except (OSError, UnicodeDecodeError) as e:
        print(f"::error::{path}: can't read it ({e}), so the golden changes' sign-offs are unchecked")
        return 2
    bad, found = unapproved(text)
    if not found:
        print(f"::error::{path}: no table with an Approved column, so the golden changes' sign-offs are unchecked")
        return 2
    for n, case in bad:
        print(f"::error::{path}:{n}: no approval this check knows in an Approved column (docs/releasing.md): {case}")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
