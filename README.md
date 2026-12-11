# Browser Tab Manager - MCP Server + Extension

Control browser tabs across Chrome and Edge profiles from terminal/CLI via MCP.

## Architecture

```
┌─────────────┐     ┌─────────────┐     ┌──────────────┐     ┌─────────────┐
│  Claude /   │────▶│ MCP Server  │────▶│ Native Host  │────▶│  Browser    │
│  LLM        │     │ (Python)    │     │ (Python)     │     │  Extension  │
└─────────────┘     └─────────────┘     └──────────────┘     └─────────────┘
                          │                                         │
                 Unix socket (per-profile)                     Chrome APIs
                          ▼                                         ▼
              <run dir>/tab-manager-{browser}-{profile}.sock tabs, groups,
              <run dir>/tab-manager-registry.json            memory, debugger
```

## Available MCP Tools (34)

| Tool | Description | Backend |
|------|-------------|---------|
| **Tab Management** | | |
| `browser_get_tabs_ext` | Get tabs with Chrome IDs, filter by `group` / `url_contains` (supports `--profile`) | Extension |
| `browser_close_duplicates` | Close all duplicate tabs + new tab pages | Extension |
| `browser_create_group` | Create named/colored tab groups | Extension |
| `browser_close_by_ids` | Close specific tabs by ID | Extension |
| `browser_smart_cleanup` | Categorize tabs: merged/closed PRs, exact-URL duplicates, sign-in/search/new-tab pages; returns ids safe to close | Extension |
| `browser_close_group` | Close every tab in a named group | Extension |
| `browser_tab` | Named tab handle: find the tab a name points to (also after a restart) or open it; then `--tab_id=<name>` works in every tool | Extension |
| **Memory** | | |
| `browser_get_memory` | Per-tab JS heap via Debugger API + hog detection | Extension |
| **Time Tracking** | | |
| `browser_get_tab_activity` | Open duration, last visited, idle time per tab | Extension |
| `browser_get_stale_tabs` | Find tabs idle longer than threshold | Extension |
| **Learning** (what you close vs keep) | | |
| `browser_record_cleanup` | Record which suggested tabs were closed or kept, to train the predictions | Extension |
| `browser_get_predictions` | Dispose probability for every open tab | Extension |
| `browser_get_decision_log` | Last 500 close/keep decisions with their features | Extension |
| `browser_get_domain_stats` | Per-domain close rate, lifespan, activations | Extension |
| **Multi-Profile** | | |
| `browser_list_profiles` | List all connected browser profiles | Registry |
| `browser_search_all_tabs` | Search tabs across all profiles | Extension |
| **Page automation** (background tabs, no focus) | | |
| `browser_read_page` | Role/name tree with stable `[ref=N]` | Extension |
| `browser_find` | Elements matching words, with refs | Extension |
| `browser_get_page_text` | Readable text (article/main/body) | Extension |
| `browser_action` | click/type/key/scroll/navigate/back/forward by ref, selector or x,y (keys like `Shift+Tab` use real CDP input even on hidden tabs) | Extension |
| `browser_wait_for` | Wait for selector/ref/text/URL (or gone) | Extension |
| `browser_upload` | Set files on `<input type=file>` | Extension |
| `browser_download` | Fetch a URL or a link's file with the tab's session (cookies) and write it to a file or folder | Extension |
| `browser_sheets_write` | Write Google Sheets cells in a background tab, verified by read-back (ok only if every cell landed) | Server |
| `browser_run_script` | JS in page context, logged (`raw=true`: just the value; `info=true`: allowlist + last 20 runs): last expression, top-level `await`/`return`, promise results awaited, `timeout_ms` (20s default, 60s max), wakes sleeping tabs | Extension |
| `browser_screenshot` | Viewport, element crop (`selector`/`ref`), `clip` box, or full page in 8000px tiles; hidden tabs too | Extension |
| `browser_set_viewport` | Emulate width/height/dpr/mobile (stays until `reset=true`) | Extension |
| `browser_open_tabs` | Open URLs, optionally into a group; returns `[{tab_id, url, group_id}]` JSON | Extension |
| **Debugging** | | |
| `browser_debug` | Start/stop console + network capture (infobar shows while on); `duration_ms` = one-shot | Extension |
| `browser_read_console` / `browser_read_network` | Read captured logs / requests, response bodies; console hides extension/browser noise unless `page_only=false` | Extension |
| **Orchestration** | | |
| `browser_batch` | Run several tool calls in one round trip | Server |
| `browser_record` | Record screenshots of a tab's actions, export GIF | Server |
| `browser_reload_extension` | Reload extension code from disk | Extension |

Note: before #55 (2026-10-19), typing several refs into the Sheets name box could leave junk *named ranges* (e.g. `A1F25H25I25J25`) in sheets edited with `browser_action`; check Data > Named ranges there. `browser_sheets_write` only presses Enter once the name box holds exactly the requested ref.

Focus-changing calls (`activate`, `open_tabs active=true`) need `allow_focus=true`.

File paths the caller gives (`out_path` of `browser_run_script` / `browser_read_network`, `path` of `browser_screenshot` / `browser_record` export, `browser_upload` paths) may not be hidden (any path part starting with `.`, e.g. `~/.zshrc`, `~/.ssh/...`) or under `~/Library`, also after following symlinks. Writes never replace an existing file unless the call passes `overwrite=true`. The server's own default screenshot and recording files in its run dir are exempt.

Failed calls come back as MCP errors (`isError`): the `Error: ...` text first, then any extra fields the extension or transport reported (`retryable`, `extension_alive`, `frozen`, `unsupported`...) as a JSON line.

All extension-based tools take `--profile`: the name you gave the profile in the popup (e.g. `--profile=work`, set it in the field next to the profile badge) or its ID (`edge-54f24d93`). Leaving it out fails at once with the list of connected profiles.

## Setup

### 1. Install Extension
1. Open `edge://extensions` or `chrome://extensions`
2. Enable "Developer mode"
3. Click "Load unpacked" → select `extension/` folder
4. Repeat for each browser profile you want to manage

### 2. Install Native Host
```bash
cd native-host
./install.sh
```
This registers the native messaging host for Chrome and Edge (macOS paths under `~/Library/Application Support`; it asks for the extension ID).

The browser runs `native-host/host.py` directly, so the interpreter on its first line (`#!/opt/homebrew/bin/python3.13`) must exist on your machine; if it doesn't, point that line at a Python you have. host.py needs only the standard library and runs on Python 3.9+ (the macOS system Python is 3.9; CI checks 3.9).

### 3. Configure MCP Server
Add to Claude settings:
```bash
mcp-call --add browser-manage uv run --directory /path/to/browser-manage/mcp-server server.py
```

Or manually in `~/.claude/settings.json`:
```json
{
  "mcpServers": {
    "browser-manage": {
      "command": "uv",
      "args": ["run", "--directory", "/path/to/browser-manage/mcp-server", "server.py"]
    }
  }
}
```

## Multi-Profile Support

Each browser profile generates a unique ID (stored in `chrome.storage.local`) and registers itself in the registry. The native host listens on a per-profile socket. All of it lives in one private (0700, ownership-checked) per-user run dir:

```
~/Library/Application Support/tab-manager/   # macOS; elsewhere $XDG_RUNTIME_DIR/tab-manager or ~/.local/state/tab-manager
├── tab-manager-registry.json                # profiles with a live host (+ .lock)
├── tab-manager-edge-<profile-id>.sock       # one per browser profile
├── tab-manager-host.log                     # host log (+ .1 once it passes 5MB)
└── tab-manager-shot-*.jpg, tab-manager-rec-* # default screenshot / recording files, pruned after a day
```

A socket path that would pass the 104-byte AF_UNIX limit (a long home dir) goes to `/tmp/tab-manager-<uid>/` instead (also 0700 and ownership-checked); the registry records where. `TAB_MANAGER_DIR` overrides the run dir (the tests use it).

## Memory Hog Detection

Tabs are flagged as memory hogs via two methods:
- **URL patterns**: Known heavy sites (GCP Logs, BigQuery, Figma, IDEs, monitoring tools)
- **Actual memory**: Tabs using >100MB JS heap (measured via Chrome Debugger API)

## Files

```
browser-manage/
├── extension/                 # Edge/Chrome extension (MV3, module service worker)
│   ├── manifest.json          # the only place the version lives (pyproject reads it from here)
│   ├── src/main.js            # native port + the single action registry, ACTIONS (native + popup)
│   ├── src/cdp.js             # the only module touching chrome.debugger: shared sessions (refcounted, idle detach, pin)
│   ├── src/page.js            # self-contained in-page functions (serialized into tabs)
│   ├── src/shared.js          # pure, shared by popup and worker: hog list, new-tab URLs, duplicate rule, classifier maths
│   ├── src/keys.js            # pure key tables for CDP keyboard input
│   ├── src/actions.js         # click/type/key/scroll/navigate with real CDP input, the focus gate
│   ├── src/read.js            # read_page, find, page text, wait_for, upload
│   ├── src/capture.js         # screenshots (background tabs too)
│   ├── src/viewport.js        # viewport / device emulation
│   ├── src/visible.js         # makes a background tab render as if it were visible
│   ├── src/script.js          # run_script behind the popup-managed domain allowlist
│   ├── src/debug.js           # console + network capture
│   ├── src/tabs.js            # tab listing, open/close/group, memory, the popup's pending changes
│   ├── src/tracking.js        # time tracking, decision log, domain stats, checkpoint
│   ├── src/util.js            # small shared helpers (tab-edit retry, timeouts, focus gate)
│   ├── preview.html/js        # popup
│   ├── features.fixture.json  # one tab's features, checked by both the JS and the Python tests
│   └── *.test.js / *.test.mjs # node tests, no deps (page/capture drive a throwaway headless Chrome)
├── native-host/
│   ├── host.py                # native messaging <-> Unix socket (<run dir>/tab-manager-<browser>-<profile>.sock)
│   └── install.sh             # registers the host for Chrome and Edge (macOS)
├── mcp-server/
│   ├── server.py              # thin: lists/dispatches from the tool registry
│   ├── ipc.py                 # profile registry + socket transport
│   ├── tools/                 # @tool modules: tabs, profiles, learning, page, actions, capture, script, sheets,
│   │                          #   debug, batch, record (+ __init__.py: the registry and shared helpers)
│   ├── analysis.py            # cleanup categories, PR status, dispose classifier
│   ├── bm.py                  # the owner's ad-hoc CLI over the tools (status, domains, predictions, insights);
│   │                          #   profile aliases are hard-coded at the top, untested
│   └── tests/                 # plain scripts, one per area (see Development)
├── scripts/test.sh            # every check; CI runs the same targets
└── .github/workflows/ci.yml
```

## Debug

```bash
# Check native host logs (macOS run dir; see Multi-Profile Support for other systems)
tail -f ~/Library/Application\ Support/tab-manager/tab-manager-host.log

# Check active profiles
python3 -m json.tool ~/Library/Application\ Support/tab-manager/tab-manager-registry.json

# Test a specific profile (tool output is already JSON: pipe it straight to jq / python3 -m json.tool;
# mcp-call's -o flag is only for --servers / --tools / --search)
mcp-call browser-manage browser_get_tabs_ext --profile=work | python3 -m json.tool
```

## Development

Needs [uv](https://docs.astral.sh/uv/), Node 22.4 or newer, and Google Chrome for the headless-Chrome tests
(found at the macOS path or as `google-chrome`/`chromium` on PATH; `CHROME=/path` overrides). The product itself is macOS-only
(install.sh writes the macOS NativeMessagingHosts paths); the tests also run on Linux.

```bash
scripts/test.sh            # everything: lint, js, chrome, py, and py39 when a Python 3.9 is found
scripts/test.sh lint       # ruff (version pinned in test.sh), node --check, shellcheck if installed
scripts/test.sh js         # browserless node tests: every extension/*.test.* that doesn't use Chrome
scripts/test.sh chrome     # node tests that read process.env.CHROME; a missing Chrome fails unless ALLOW_SKIP_CHROME=1
scripts/test.sh py         # every mcp-server/tests/test_*.py (TAB_MANAGER_DIR keeps them off the live sockets)
scripts/test.sh py39       # host.py imported and run as the native host under Python 3.9 (PY39=/path, else python3.9 or /usr/bin/python3)
```

Test files are found by glob, and CI calls these same targets, so a new test file runs in CI without editing the workflow.
`SKIP_TESTS="a.test.mjs ..."` skips named files (CI skips capture.test on Linux, where headless Chrome never paints a hidden tab).
No GNU coreutils needed: without `timeout` the script bounds each test with a perl watchdog.
`COVERAGE=1 scripts/test.sh py` runs the Python tests under coverage.py (host.py and server.py subprocesses included) and
prints the report; CI does this on Python 3.13, with the floor in `mcp-server/.coveragerc`.

| Area | Tests |
|------|-------|
| Action registry, focus gate, unloaded tabs, popup messages | `extension/registry.test.mjs` |
| Tab listing, close/group, pending changes, activity, stale tabs, checkpoint | `extension/tabs.test.mjs` |
| Decision log and domain stats under bulk closes | `extension/tracking.test.mjs` |
| Popup helpers and rendering (escaping) | `extension/popup.test.mjs` |
| Shared lists and classifier maths, in-page copies, key tables, debugger sessions, console/network, script allowlist | `shared`, `page_copies`, `keys`, `cdp`, `debug`, `host_allowed` tests |
| Page reading, actions, uploads, dialogs, screenshots in real headless Chrome | `extension/page.test.mjs`, `extension/capture.test.mjs` |
| Native host and socket IPC, every tool through the registry | `mcp-server/tests/test_host_ipc.py`, `test_host_frames.py` |
| server.py over stdio (raw JSON-RPC, as mcp-call speaks it) | `test_protocol.py` |
| Page tools, run_script out_path, safe file writes, profile resolution, timeouts | `test_page_tools.py` |
| Batch, recording, debug output | `test_p2_tools.py` |
| browser_sheets_write: write path, every safety abort, dialogs, retry | `test_sheets.py` |
| Cleanup categories, the dispose classifier, JS/Python feature parity | `test_analysis.py`, `test_classifier.py` |
| Python ↔ extension contract (action names, payload keys), README tool list | `test_contract.py` |

To add a tool: register the handler in `ACTIONS` (`extension/src/main.js`), add the `@tool` in `mcp-server/tools/`, add it to the
table above the Setup section (test_contract.py checks the names and the count), and test it with a stubbed `send_extension_command`
the way `test_page_tools.py` does.

## License

MIT (see [LICENSE](LICENSE))
