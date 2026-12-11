"""Google Sheets cell writes in a tab (background works, no focus change), verified by reading every cell back."""

import asyncio
import csv
import io
import json
import re
from typing import Any

from ipc import ACTION_TIMEOUT_S, CDP_S, send_extension_command
from tools import tool, schema, text, fail, Failed, ext_error, tab_id_error, tab_list, TAB_ID

CELL_RE = re.compile(r"^\$?[A-Za-z]{1,3}\$?[0-9]{1,7}$")
SHEET_RE = re.compile(r"/spreadsheets/d/([A-Za-z0-9_-]+)")
GID_RE = re.compile(r"[#&?]gid=([0-9]+)")
SAVE_WAIT_S = 1.5
# The gviz read-back script's own limit (ms), and its IPC wait (that plus an attach and slack)
READ_SCRIPT_MS = 30000
READ_TIMEOUT_S = READ_SCRIPT_MS / 1000 + CDP_S + 2
# After a cell write: is a Sheets dialog up (protected range, invalid input)? Report it and close it so the next
# cells aren't blocked; a warning-only protection ("edit anyway?") is accepted only when the caller allows it
DIALOG_JS = """const d = [...document.querySelectorAll('.modal-dialog')].find(x => x.offsetParent);
if (!d) return null;
const text = d.innerText.replace(/\\s+/g, ' ').trim().slice(0, 300);
const warning = /shouldn.t be changed accidentally|edit anyway/i.test(text);
const accept = %s && warning;
const btn = n => d.querySelector('button[name=' + n + ']');
const b = (accept && btn('ok')) || btn('cancel') || btn('ok') || d.querySelector('.modal-dialog-title-close');
if (b) for (const t of ['mousedown', 'mouseup', 'click']) b.dispatchEvent(new MouseEvent(t, { bubbles: true, view: window }));
return { text, warning, accepted: !!accept };"""
# Put a value into the open cell editor as one paste: any characters (an em dash has no key; keystroke typing
# fell back to insertText, which doesn't open Sheets' editor) and line breaks inside the cell. Returns what
# the editor then holds, so it can be checked before Enter commits it
PASTE_JS = """const ed = document.querySelector('#waffle-rich-text-editor');
ed.focus();
document.execCommand('selectAll');
const dt = new DataTransfer();
dt.setData('text/plain', %s);
ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
return ed.innerText;"""


def _act(tab_id: int, profile: str | None, **p: Any) -> tuple[str | None, str | None]:
    """One type/key step in the tab: (its 'Error: ...' text or None, its warning or None)."""
    # report=false: the read-back checks every cell, so the per-step change report would only cost time
    r = send_extension_command("action", {"tabId": tab_id, "wait": 200, "report": False, **p}, timeout=2 * ACTION_TIMEOUT_S, profile=profile)
    if (err := ext_error(r, dict)):
        return err, None
    return None, r.get("warning")


def _dialog(tab_id: int, profile: str | None, accept_warning: bool) -> dict | None:
    """A Sheets dialog that came up (closed or accepted here), as {text, warning, accepted}, else None."""
    r = send_extension_command("runScript", {"tabId": tab_id, "code": DIALOG_JS % ("true" if accept_warning else "false")}, timeout=ACTION_TIMEOUT_S, profile=profile)
    return r.get("result") if isinstance(r, dict) and isinstance(r.get("result"), dict) else None


def _js(tab_id: int, profile: str | None, code: str) -> Any:
    """Run a small read-only snippet in the tab; its result, else None."""
    r = send_extension_command("runScript", {"tabId": tab_id, "code": code}, timeout=ACTION_TIMEOUT_S, profile=profile)
    return r.get("result") if isinstance(r, dict) else None


def _norm(ref: object) -> str:
    """Cell ref as the name box shows it (F3 for $f$3)."""
    return str(ref or "").replace("$", "").upper()


def _write_cell(tab_id: int, profile: str | None, ref: str, value: str, accept: bool) -> dict | None:
    """Select ref via the name box, verified before and after Enter, then type value; why it stopped (dict), else None."""
    def name_box() -> str:
        return _norm(_js(tab_id, profile, "return document.querySelector('#t-name-box').value"))
    # Cancel any cell edit left open (it would carry its text into the next cell)
    if (err := _act(tab_id, profile, action="key", key="Escape")[0]):
        return {"failed": f"Escape (to close any open edit) failed: {err}; nothing typed"}
    if (err := _act(tab_id, profile, action="type", selector="#t-name-box", clear=True, text=ref)[0]):
        return {"failed": f"typing {ref} into the name box failed: {err}; nothing typed"}
    if name_box() != _norm(ref):
        # The keys went somewhere else (an open cell editor took them): cancel that edit, write nothing
        _act(tab_id, profile, action="key", key="Escape")
        return {"aborted": f"the name box didn't take {ref} (keys went elsewhere); nothing typed"}
    if (err := _act(tab_id, profile, action="key", key="Enter")[0]):
        return {"failed": f"Enter in the name box failed: {err}; nothing typed"}
    if (d := _dialog(tab_id, profile, False)):
        return {"dialog": d}
    if (now := name_box()) != _norm(ref):
        # Sheets picked another cell (a filter hides the row, or a merge): typing now would write the wrong cell
        if not CELL_RE.match(now):
            # The name box names a range instead of showing an address: a named range covers this cell
            return {"aborted": f"the name box shows {now!r} instead of {ref}: a named range covers the selected cell (Data > Named ranges), so the selection can't be confirmed; nothing typed"}
        return {"aborted": f"Sheets selected {now} instead of {ref} (its row or column is hidden, by a filter or manually, or it is inside a merged cell); nothing typed"}
    # One real keystroke opens the cell's editor (replacing its content); the value itself goes in as a paste
    err, note = _act(tab_id, profile, action="type", selector="#waffle-rich-text-editor", text="x")
    if err:
        _act(tab_id, profile, action="key", key="Escape")
        return {"failed": f"opening the cell editor failed: {err}; edit cancelled, cell unchanged"}
    held = _js(tab_id, profile, PASTE_JS % json.dumps(value))
    if not isinstance(held, str) or held.rstrip("\n") != value:
        # The editor doesn't hold exactly the value: cancel the edit so the cell keeps what it had
        _act(tab_id, profile, action="key", key="Escape")
        return {"aborted": f"the cell editor held {held!r} instead of the value; edit cancelled, cell unchanged"}
    if (err := _act(tab_id, profile, action="key", key="Enter")[0]):
        # The read-back tells whether the value landed anyway; the cell may still be in edit mode
        return {"failed": f"Enter to commit the cell failed: {err}"}
    if (d := _dialog(tab_id, profile, accept)):
        return None if d.get("accepted") else {"dialog": d}
    return {"note": note} if note else None


def _first_cell(csv_text: str) -> str:
    """The single value in a one-cell gviz CSV answer ('' for an empty cell or a gviz error answer)."""
    if (csv_text or "").lstrip().startswith(("{", "/*", "google.visualization")):
        return ""
    rows = list(csv.reader(io.StringIO(csv_text or "")))
    return rows[0][0] if rows and rows[0] else ""


def _read(tab_id: int, profile: str | None, sheet_id: str, gid: str | None, refs: list) -> dict | str:
    """Current values of refs via the gviz CSV endpoint, fetched inside the tab so it uses the user's session."""
    gid_q = f"&gid={gid}" if gid else ""
    code = (f"const out = {{}}; for (const ref of {json.dumps(refs)}) {{ const r = await fetch('/spreadsheets/d/{sheet_id}/gviz/tq?tqx=out:csv&headers=0{gid_q}"
            f"&range=' + encodeURIComponent(ref) + '&t=' + Date.now(), {{cache: 'no-store'}}); out[ref] = await r.text(); }} return out;")
    r = send_extension_command("runScript", {"tabId": tab_id, "code": code, "timeoutMs": READ_SCRIPT_MS}, timeout=READ_TIMEOUT_S, profile=profile)
    if (err := ext_error(r, dict)) or not isinstance(r.get("result"), dict):
        return err or f"Error: read-back failed: {r}"
    return {ref: _first_cell(v if isinstance(v, str) else "") for ref, v in r["result"].items()}


def _landed(expected: str, got: str) -> bool:
    """Whether a read-back value is what was written (formulas: any non-error result; numbers compared as numbers)."""
    if expected.startswith("="):
        return got != "" and not got.startswith("#")
    # A leading ' only tells Sheets to keep the rest as text; it isn't stored
    if expected.startswith("'"):
        return got == expected[1:]
    if got == expected:
        return True
    try:
        return float(got.replace(",", "")) == float(expected.replace(",", ""))
    except ValueError:
        return False


@tool("browser_sheets_write", "Write values into Google Sheets cells of the sheet open in a tab "
      "(a background tab works; no focus change), then read every cell back via gviz and report per cell whether it landed. "
      "Cells that didn't land are retried once. ok is true only when every read-back matches. "
      "Values starting with = are formulas (landed = a non-error result); "
      "start a value with ' to store it as literal text. A Sheets dialog (protected range, rejected input) "
      "is reported per cell as `dialog` and closed; warning-only protection is accepted only with "
      "accept_protection_warning=true.", schema({
    **TAB_ID,
    "cells": {"type": "object", "additionalProperties": {"type": "string"},
              "description": "Cell ref -> value on the sheet tab currently shown, e.g. {\"F25\": \"Asked infra\", \"H25\": \"done\"}; "
                             "any text: line breaks stay inside the cell"},
    "accept_protection_warning": {"type": "boolean", "default": False,
                                  "description": "Click OK on Sheets' 'edit anyway?' warning for a warning-only protected range "
                                                 "(the owner set it on purpose; only when the user asked)"},
}, ["tab_id", "cells"]))
async def browser_sheets_write(args: dict) -> list:
    if (err := tab_id_error(args)):
        return fail(err)
    tab_id, profile, cells = args["tab_id"], args.get("profile"), args.get("cells") or {}
    if not isinstance(cells, dict) or not cells:
        return fail("Error: cells must be a non-empty object of cell ref -> value")
    bad = [k for k, v in cells.items() if not CELL_RE.match(str(k)) or not isinstance(v, str)]
    if bad:
        return fail(f"Error: bad cells {bad}: refs like F25, values strings")
    tabs = send_extension_command("getTabs", {}, profile=profile)
    if (err := ext_error(tabs, list)):
        return fail(err, tabs)
    url = next((t["url"] for t in tab_list(tabs) if t["id"] == tab_id), "")
    m = SHEET_RE.search(url)
    if "docs.google.com" not in url or not m:
        return fail(f"Error: tab {tab_id} isn't a Google Sheet ({url[:80]})")
    gid = (GID_RE.search(url) or [None, None])[1]

    # A basic filter hides rows; the name box can't select a hidden cell (it jumps to the next visible one)
    filter_on = _js(tab_id, profile, "const t = document.querySelector('#t-autofilter-toggle'); return !!t && t.getAttribute('aria-pressed') === 'true'") is True
    pending, got, stops = list(cells), {}, {}
    accept = bool(args.get("accept_protection_warning"))
    for _ in range(2):
        for ref in pending:
            if (stop := _write_cell(tab_id, profile, ref, cells[ref], accept)):
                stops[ref] = stop
            else:
                stops.pop(ref, None)
        await asyncio.sleep(SAVE_WAIT_S)
        read = _read(tab_id, profile, m[1], gid, pending)
        if isinstance(read, str):
            return fail(read)
        got.update(read)
        pending = [ref for ref in pending if not _landed(cells[ref], got.get(ref, ""))]
        # Aborted cells and refusals would only repeat (and an abort must never turn into a guess): retry the rest
        if not [ref for ref in pending if "aborted" not in stops.get(ref, {}) and "dialog" not in stops.get(ref, {})]:
            break
    report = {ref: {"value": cells[ref], "read_back": got.get(ref, ""), "landed": ref not in pending,
                    **(stops[ref] if ref in stops and ref in pending else {})} for ref in cells}
    summary = f"{len(cells) - len(pending)}/{len(cells)} cells landed" + (f"; NOT landed: {pending}" if pending else "")
    if aborted := [ref for ref in pending if "aborted" in stops.get(ref, {})]:
        summary += f"; aborted (nothing written) {aborted}: {stops[aborted[0]]['aborted']}"
    if failed := [ref for ref in pending if "failed" in stops.get(ref, {})]:
        summary += f"; a step failed for {failed}: {stops[failed[0]]['failed']}"
    if blocked := [ref for ref in pending if "dialog" in stops.get(ref, {})]:
        summary += f"; Sheets refused {blocked} with a dialog: {stops[blocked[0]]['dialog']['text'][:160]}"
    if filter_on:
        summary += "; a filter is on in this sheet tab: rows it hides can't be selected (filtered rows are also missing from the read-back)"
    content = [text(summary), text(json.dumps({"ok": not pending, "filter_on": filter_on, "cells": report}))]
    # A cell that didn't land fails the call (batch stops on it, MCP isError); the report stays the same
    return Failed([text(f"Error: {summary}"), content[1]]) if pending else content
