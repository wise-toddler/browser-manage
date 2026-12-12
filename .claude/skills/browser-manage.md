---
name: browser-manage
description: Manage browser tabs across Chrome and Edge profiles. Clean stale tabs, check memory, group tabs, detect duplicates. Trigger on "clean tabs", "browser tabs", "tab cleanup", "stale tabs", "memory hogs".
---

# Browser Manager

Manage tabs across all connected Chrome and Edge profiles via the `browser-manage` MCP server.

## Available Tools (24)

### Tabs
- `browser_get_tabs_ext` — list tabs (`tab_id`, title, url, group, `handle`); filter `group` / `url_contains` / `title_contains`; `fields=tab_id,url,title`
- `browser_open_tabs` — open URLs in the background (optional `group`), waits for them to load; `wait_until=none` returns at once
- `browser_close_by_ids` — close tabs by id or handle name (`--tab_ids=1,2,3`); ids already gone are reported, not an error
- `browser_create_group` / `browser_close_group` — group tabs by title / close a whole group
- `browser_tab` — named tab handle: find the tab a name points to (also after a browser restart) or open it
- `browser_search_all_tabs`, `browser_list_profiles` — across profiles (`--profile` narrows them)
- `browser_tab_report kind=cleanup|stale|activity|memory|predictions|decisions|domains` — read-only reports
- `browser_reload_extension` — after extension code changes

### Page automation (background tabs, never takes focus)
- `browser_action` (click/type/key/scroll/navigate/back/forward/reload/dialog/paint/visible/activate), `browser_run_script`, `browser_get_page_text`
- `browser_read_page` / `browser_find` → refs for `browser_action ref=…`, `browser_upload ref=…`, `browser_wait_for ref=…`
- `browser_wait_for`, `browser_screenshot`, `browser_upload`, `browser_download`, `browser_set_viewport`, `browser_sheets_write`
- `browser_debug` + `browser_read_console` / `browser_read_network` for debugging

Every `tab_id` takes an id or a handle name. Failed calls exit 1 (MCP isError), so `&&` chains stop; the second block of a
failure is JSON with the details (`retryable`, `gone`, `changed`, ...).

## One-call patterns (no sleep, no tab-id files)

```bash
# 1. Name the tab once; it survives restarts (re-found by URL). Then use the name everywhere
mcp-call browser-manage browser_tab --profile=personal --name=stmt --url=https://bank.example.com/statements
# 2. Navigate: waits for load + settle, returns url/title/ready and what changed
mcp-call browser-manage browser_action --profile=personal --tab_id=stmt --action=navigate --url=https://bank.example.com/statements
# 3. Read: 8000 chars per call; the last line says the offset of the rest; scope with --selector
mcp-call browser-manage browser_get_page_text --profile=personal --tab_id=stmt --selector='#results'

# Click and wait for the result in the same call (exit 1 if it doesn't come; the click was still sent: check before retrying)
mcp-call browser-manage browser_action --profile=personal --tab_id=stmt --action=click --text='Download' --expect_text='Choose a format'

# Script output without the {"result": ...} envelope: raw=true (JSON.stringify(rows) arrives as-is); big results to a file
mcp-call browser-manage browser_run_script --profile=personal --tab_id=stmt --raw=true --code='JSON.stringify([...document.querySelectorAll("tr")].map(r => r.innerText))'
mcp-call browser-manage browser_run_script --profile=personal --tab_id=stmt --code='document.body.innerHTML' --out_path=/Users/me/Documents/page.html

# Download a file with the tab's cookies: a link by text/selector, or a URL; out_path can be a folder (name from the server)
mcp-call browser-manage browser_download --profile=personal --tab_id=stmt --text='Statement PDF' --out_path=/Users/me/Documents

# Wait instead of sleep (up to 600s; over 100s needs a longer shell timeout)
mcp-call browser-manage browser_wait_for --profile=personal --tab_id=stmt --text='Ready' --timeout_ms=120000
```

Notes:
- `screenshot=true` is opt-in on `browser_action`; `report=false` skips the change report; `wait_until=none` skips the load wait.
- mcp-call turns `1.10` into `1.1` before the server sees it: quote exact text as JSON (`--text='"1.10"'`).
- Unknown arguments are errors that name the right one (`script` → `code`, `timeout` → `timeout_ms`).
- Never pass `allow_focus=true` unless the user asked for a visible tab.
- Hidden but still callable (old scripts): `browser_smart_cleanup`, `browser_get_stale_tabs`, `browser_get_memory`, ... (use
  `browser_tab_report`), `browser_script_info` (use `browser_run_script info=true`), `browser_batch`, `browser_record`, `browser_record_cleanup`, `browser_close_duplicates`.

## Site tips
- Google Sheets: prefer `browser_sheets_write(tab_id, cells={"F25": "value"})`: writes in a background tab and reads every cell back
  (ok only when all landed, misses retried once); any text incl. non-ASCII and line breaks inside a cell. With `browser_action`, a line
  break inside a cell is `key Alt+Enter`
- Background tabs: `type`/`key` are real keystrokes (work in Google Sheets/Docs); click/scroll are synthetic and return a `warning`
  (`real=true` sends real mouse input). Google Sheets cell write, no focus needed: `browser_action type clear=true selector='#t-name-box' text='F8\n'`
  then `browser_action type selector='#waffle-rich-text-editor' text='value\n'`; verify with a gviz read-back
  (`run_script` fetch of `/spreadsheets/d/<id>/gviz/tq?tqx=out:csv&range=F8`), never with ok:true alone
- A multi-step flow that runs across frames in a hidden tab (image crop/upload): `browser_action action=paint ms=5000` right after the
  click that starts it; chats and lazy lists that ignore synthetic input: `action=visible`

## Usage via mcp-call

```bash
mcp-call browser-manage browser_list_profiles
mcp-call browser-manage browser_get_tabs_ext --profile=work --fields=tab_id,url,title
mcp-call browser-manage browser_tab_report --profile=personal --kind=memory
mcp-call browser-manage browser_tab_report --profile=work --kind=stale --threshold_hours=1
mcp-call browser-manage browser_search_all_tabs --query=github
```

## Cleanup Workflow

1. `browser_list_profiles` — see connected profiles
2. `browser_tab_report kind=stale` — find idle tabs
3. `browser_tab_report kind=cleanup` — get suggestions (`safe_to_close_ids`)
4. Confirm with user before closing, then `browser_close_by_ids`
5. `browser_tab_report kind=memory` — check memory hogs

## Rules
- Always ask before closing tabs
- Never close grouped tabs without asking
- Keep research/GCP/Cloud console tabs unless asked
- Close: search results, OAuth pages, new tabs, login redirects
- Use `--profile=work` / `--profile=personal` (names set in the popup; IDs work too). It's required: no default
