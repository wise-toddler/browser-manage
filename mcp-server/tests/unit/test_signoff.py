"""[R6-SIGNOFF] scripts/check_signoff.py: the release's golden sign-off check. Run: cd mcp-server && uv run python3 tests/unit/test_signoff.py"""

# release.yml publishes only when every row of CHANGES.md has the owner's approval: the check reads each row's
# Approved cell alone (a case that mentions a "pending TTL" must not block a signed row), and fails closed on a
# missing file or a table without an Approved column
import os
import sys
import tempfile
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
sys.path.insert(0, os.path.join(ROOT, "scripts"))

import check_signoff  # noqa: E402

HEAD = "# Golden changes\n\n| Case | Old | New | Why | Approved |\n|---|---|---|---|---|\n"


def run(text: str | None) -> int:
    """The check's exit status on a CHANGES.md with this text (None: no file at all)."""
    d = tempfile.mkdtemp()
    path = os.path.join(d, "CHANGES.md")
    if text is not None:
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
    return check_signoff.main(["check_signoff.py", path])


def check_signed_rows_pass() -> None:
    """[R6-SIGNOFF] signed rows pass, also when the case text says pending (the host's pending TTL) or holds `a | b`."""
    rows = ("| A reply in flight past the host's pending TTL | x | y | z | Approved by the owner 2026-12-16 |\n"
            "| `a \\| b` in code | x | y | z | Approved |\n")
    assert run(HEAD + rows) == 0
    print("PASS [R6-SIGNOFF] signed rows pass, a case that mentions a pending TTL or an escaped pipe included")


def check_pending_rows_fail() -> None:
    """[R6-SIGNOFF] a row whose Approved cell says pending (any case) or is empty blocks the release."""
    for approved in ("owner sign-off pending", "Pending", "PENDING (owner)", ""):
        assert run(HEAD + f"| case | x | y | z | {approved} |\n") == 1, approved
    assert run(HEAD + "  | indented case | x | y | z | sign-off pending |\n") == 1
    print("PASS [R6-SIGNOFF] a pending (any case) or empty Approved cell blocks the release, indented rows too")


def check_fails_closed() -> None:
    """[R6-SIGNOFF] a missing file, or one with no Approved table, is an error (2), never a pass."""
    assert run(None) == 2
    assert run("# Golden changes\n\nno table here\n") == 2
    assert run("| Case | Old |\n|---|---|\n| a | owner sign-off pending |\n") == 2
    print("PASS [R6-SIGNOFF] a missing file or a table without an Approved column fails closed (exit 2)")


def check_real_file_reads() -> None:
    """[R6-SIGNOFF] the repository's CHANGES.md parses: it has the Approved table (its rows' state is the owner's)."""
    path = os.path.join(ROOT, check_signoff.DEFAULT)
    with open(path, encoding="utf-8") as f:
        bad, found = check_signoff.unapproved(f.read())
    assert found, "the real CHANGES.md has no table with an Approved column"
    print(f"PASS [R6-SIGNOFF] the real CHANGES.md parses ({len(bad)} row(s) awaiting sign-off today)")


def main() -> None:
    """Run every check; list the failures at the end."""
    failed = []
    for check in (check_signed_rows_pass, check_pending_rows_fail, check_fails_closed, check_real_file_reads):
        try:
            check()
        except Exception:
            failed.append(check.__name__)
            print(f"FAIL {check.__name__}\n{traceback.format_exc()}")
    assert not failed, f"failed: {failed}"


if __name__ == "__main__":
    main()
