# Rewrite notes (WS0: contract, generators, reply boundary, harnesses, goldens)

Decisions WS0 took where the full-rewrite spec (`docs/architecture.md` once WS6 copies it) left a choice open, the
exact names the other workstreams import, and the questions left for later workstreams. BASE = v3.5.0 (067e129).

## 1. Contract files (`contract/*.json`)

Each file is a plain object keyed by name (no wrapper, no comment keys): `actions.json` (31 actions, BASE's order),
`sub_actions.json` (12), `limits.json`, `rules.json`. `node scripts/gen/contract.mjs` validates them before writing.

**Type mini-language.** As the spec (`int num str bool obj any list<T> a|b ?`) plus `null`. In a **payload** a trailing
`?` means "may be absent or null": BASE sends `null` for unset optional keys (`ref`, `selector`, `pattern`, ...). In a
**reply** it means "may be absent" only, and a field BASE can send as null says `T|null?` (getTabs `groupInfo`/`handle`,
action `url`, setViewport `viewport`, tabHandle `group`, download `disposition`, setProfileName `name`): decoders drop a
null nobody declared, as BASE's `typed_fields` does. The screenshot, download and runScript reply fields are exactly
BASE's `shapes.Shot`, `Download` and `ScriptRun` (anything else passes through untyped). `int` is a JSON integer and `num`
any finite number; neither accepts a bool (FakeExtension's jsonschema also takes `5.0` as an integer).

**actions.json** entries have exactly `source, inPage, resend, focus, budget, worstCase, payload, reply`.
- `source`: `both` for what the popup sends at BASE (`getTabs`, `getTabsWithMemory`, `closeTabs`), `popup` for
  `setProfileName` (§2.1 PF says popup-only; BASE accepted it from native too, so no golden records a native
  `setProfileName`, and the refusal text is WS2's to write), `native` for the rest. Dispatch refuses a `popup` action
  from native (the spec's rule); refusing a `native` action from the popup changes nothing BASE's popup does.
- `inPage`: `{"anyKey": [...]}` is BASE's truthiness test (`!!(p.selector || p.ref || p.text)`: `ref: 0` and `text: ""`
  don't count). The server adds the load wait for every action whose `inPage` is not `false` (BASE's upper bound).
- `resend`: BASE's `readOnly: true` became `safe`, except `readConsole`: `{"safeUnless": "clear"}`.
- `focus`: only `openTabs` (`{"whenKey": "active"}`, truthy `active`). The refusal label (`open_tabs active=true`,
  `activate`) stays in code, as at BASE.
- `reply`: `{"is": "obj" | "list<obj>" | "str" | "any", "fields": {...}}`; for `list<obj>` the fields are an item's.
  Fields not listed pass through (decoders drop only listed fields of the wrong type, as BASE's `typed_fields`).

**Budget forms** (the spec's, made exact so every BASE call site is reproduced):
- `base` ∈ DEFAULT_S, ACTION_S, SHOT_S, CDP_S (limit names).
- `plusMs` terms: `"key"` (its value, 0 when not a number); `{"key", "limit": L}` (clamped into L's min..max, L's value
  when missing: the extension's clamp; `"nonPositive": "default"` also counts a value ≤ 0 as L's value, as script.js
  clamps `timeoutMs`); `{"key", "upTo": L}` (clamped into 0..L; when missing 0, BASE's `wait`, or the value of the limit
  `"default"` names); optional `"when": {k: v}` counts the term only while `payload[k] === v` (openTabs: `waitUntil == "load"`).
- `plusS` (number), `transferIf` (a payload key, or `true` = always: download), `perItem` `{"key", "s"}` (`s` a number or
  a limit), `maxS` (a limit capping the budget before the load wait: closeTabs' 120 s).
- Effective wait = `min(base + terms + plusS + transfer + perItem [≤ maxS] + extra_s + (LOAD_WAIT_S unless inPage is
  false), MAX_TIMEOUT_S)`. `tests/fakes.contract_wait_s` and the generator's `budgetS` implement it; WS4's
  `transport/budget.budget_s` must equal them (TR3).
- `worstCase`: `{"s": [limits], "plusMs": [terms], "plusS", "slackS", "note"}`, the extension's own bounded waits after
  the load. BU1 is checked on sample payloads (each term absent, 0, −1, at its range ends, huge): budget ≥ worst case +
  load + 2 s. Stated as BASE reasons about them, not lowered to pass:
  - screenshot: 2·CDP_S + OFFSCREEN_SHOT_S + 4 = 40 s, exactly SHOT_S (ipc.py's own reasoning). This is the one BU1
    exception: `"slackS": 0` with its note (the validator accepts a slackS under 2 s only with a note).
  - action: an absent `wait` counts the extension's SETTLE_MS (`"default": "SETTLE_MS"`), while the budget keeps BASE's 0.
  - runScript: `timeoutMs` ≤ 0 counts SCRIPT_TIMEOUT_MS in the budget too (`nonPositive`), as script.js waits; no BASE
    caller sends one (tools/script.py clamps to ≥ 1000), so every recorded wait is unchanged.
  - `getTabsWithMemory` has no real bound (a whole-browser scan); its worst case is one round of attaches (see §6).

**BASE call sites against the formula** (all 638 tool goldens' calls checked): every wait matches with `extra_s = 0`,
except `tools/sheets.py _act` (`action` with `timeout=2 * ACTION_TIMEOUT_S`): BASE 80 s, formula 65.2 s, so that
call site needs `extra_s = 14.8` (= ACTION_S − ACTION_TIMEOUT_MS/1000 − STEP_SETTLE_MS/1000) to keep BASE's wait,
or a `CHANGES.md` entry. sheets' `_js` (no `timeoutMs`: the script default) and `_read`, and wait_for's slices, need none.

**sub_actions.json** entries have exactly `input, tabLevel, navigation, reported, focus, honors, domLimits`.
`honors.cdp` = fields honoured with the debugger, `honors.dom` = without it (DOM events, chrome.scripting, chrome.tabs):
a hidden tab's mouse action and a debugger-less browser both take the DOM path, so a field's `domLimits` reason covers
both. `honors.dom: null` = the sub-action needs the debugger (reload, paint, visible, dialog), and then `domLimits` is
exactly `{"*": reason}`. Otherwise `domLimits` names exactly the cdp-only fields, and `dom ⊆ cdp`.

**limits.json** entries: `{"value", "min"?, "max"?, "doc"}`; `value`/`min`/`max` may be expressions over other limits
(`"2 * CDP_S + OFFSCREEN_SHOT_S + 4"`, `"(MAX_FROM_EXTENSION_BYTES - FIELDS_ROOM_BYTES) * 3 / 4"`), resolved by the
generator. Server-only and JS-only tunables (pool size, poll intervals, list caps) stay constants in their modules.

**rules.json**: `browserPage {pattern, except}`, `newTabUrls`, `hogPatterns` (object, in try order), `featureKeys`,
`coldStart {decisions, minPerOutcome}`, `disposeThreshold`, `highConfidenceDecisions`, `staleHours`, `handleName
{pattern}`, `profileName {drop, maxLength}`, `scriptAllowlistDefault`, `failureFields` (every field BASE sends beside
`error`, JS and Python side).

## 2. Generators

- `node scripts/gen/contract.mjs [--check]` writes `extension/src/gen/contract.js`,
  `mcp-server/browser_manage/shared/contract.py`, and a copy of every `mcp-server/browser_manage/shared/*.py` in
  `native-host/bm_shared/` (one GENERATED header line, then the original unchanged; WS4's `runtime.py`/`wire.py` are
  copied as soon as they exist). `--check`: 0 current, 1 naming each stale (or orphaned) file, 2 bad contract/usage.
  Exports for tests: `loadContract`, `validateContract` (problems as strings), `parseType`, `resolveLimits`,
  `evalExpression`, `budgetS`, `termMs`, `clampNumber`, `renderJs`, `renderPy`, `payloadSchema`, `pyLiteral`,
  `hostCopy`, `outputs`, `main`, and the path constants.
- `scripts/gen/all [--check]` runs every `scripts/gen/*.mjs` (node) then `*.py` (`uv run --project mcp-server --locked`),
  passing the flag; exit status is the worst one. WS3's `page.mjs` and WS6's `docs.py` join by existing.
- Generated outputs are excluded from coverage (`mcp-server/.coveragerc` omit); ESLint, ruff and mypy pass on them.

## 3. Names other workstreams import

- JS `extension/src/gen/contract.js`: `ACTIONS`, `ACTION_NAMES`, `SUB_ACTIONS`, `SUB_ACTION_NAMES`, `LIMITS`
  (`{NAME: {value, min?, max?}}`), `RULES`, and one constant per limit (`CDP_MS`, `ACTION_TIMEOUT_MS`,
  `ACTION_TIMEOUT_MS_MIN`, `ACTION_TIMEOUT_MS_MAX`, ...). All deep-frozen.
- Python `browser_manage.shared.contract` (3.9-safe): `ActionName`, `SubActionName` (Literal), `ACTIONS`,
  `SUB_ACTIONS`, `LIMITS`, `RULES`, `PAYLOAD_SCHEMAS` (JSON Schema per action, additionalProperties false), the same
  flat constants (`Final`), `<Action>Payload` / `<Action>Reply` TypedDicts, `PAYLOAD_TYPES`, `REPLY_TYPES`.
  The host imports the same from `bm_shared.contract`.
- `browser_manage.core.reply`: `ExtensionPort` (Protocol: `call(action, payload, *, profile, extra_s=0) -> Reply`,
  `profiles() -> list[ProfileInfo]`), `Ok(value)`, `ExtFailure(message, fields)` (`.wire()`), `Reply = Ok | ExtFailure`,
  `ProfileInfo` (TypedDict of a registry entry, incl. `ext_version`/`protocol`), `from_wire(value) -> Reply` (a dict
  with `error` is a failure; its text formatted as BASE's `ext_error` did).
- `mcp-server/tests/fakes.py`: `FakeExtension(replies, profile_list, clock, wait_s)` (`.script(action, *replies,
  delay_s)`, `.call`, `.profiles`, `.calls`, `.call_log`, `.unused()`), `FakeClock(time, monotonic)` (`time`,
  `monotonic`, `sleep`, `advance`, `.sleeps`), `tmp_run_dir(set_env=True)`, `contract_wait_s(action, payload,
  extra_s)`, `check_payload`, `PayloadError`, `CLOCK_TIME`, `CLOCK_MONOTONIC`. FakeExtension serves replies per action
  in order, the last one repeating; an unscripted action raises `LookupError`; a scripted raw dict becomes
  `from_wire(...)`, an `Ok`/`ExtFailure` passes as is, a callable gets the payload.
- `extension/test/harness/fake-chrome.mjs`: `createFakeChrome(world)` → `.install()`, `.chrome`, `.state`, `.log`,
  `.mutatingCalls()`, `.clearLog()`, `.hold(name)`, `.release(name, n)`, `.held(name)`, `.navigate`, `.openDialog`,
  `.removeTab`, `.addTab`, `.tab(id)`, `.cdpEvent`, `.events`, `.port`; plus `flush(n)`, `DEFAULT_PAGE`, `DEFAULT_CDP`,
  `EXPRESSIONS`, `READ_ONLY_PAGE`, `MUTATING_API`, `MUTATING_CDP`, `expressionName`, `expressionArgs`, `TINY_JPEG`.
  World keys: `debugger` (`present` | `none` | `foreign`), `windows`, `tabs`, `groups`, `storage {local, session}`,
  `attached`, `otherDebugger`, `page` (answers by page-function name; `name:sub` keys), `cdp` (answers by method),
  `errors` (by API name), `onInput`, `emitOn`, `loadMs`, `historyTo`, `historyError`, `scriptingError`, `fetch`.
  Answer forms: a value, `$seq`, `$error`, `$hang`, `$throw`, `$byTab`, `$merge`, `$remote`, `$unserializable`.
- `extension/test/harness/virtual-clock.mjs`: BASE's, moved (node globals imported for the lint config).
- `extension/test/harness/golden.mjs`: `loadGoldens(action)`, `runCase(case, {modulePath, exportName})` (in a fresh
  process), `runInChild(case, {modulePath, exportName, tmpFile})`, `compare(case, got)`, `BASE_MAIN`, `GOLDEN_DIR`,
  `CLOCK_START`, `SETTLE_MS`; CLI `node golden.mjs --run case.json [--module path] [--export name]`.
- `mcp-server/tests/golden/golden.py`: `load_cases(tool)`, `dirs_map`, `substitute`, `normalize`, `snapshot`,
  `materialize`, `content_json`, `image_marker`, `compact`/`expand`, `compare(expect, got)`.

## 4. Goldens

**Tool goldens** (`mcp-server/tests/golden/tools/<tool>.json`, format in `golden.py`'s header): 638 cases, 39 tool
names (36 tools plus unknown-tool cases). Recorded by `tests/golden/record_base.py`: (A) each BASE Python test file
(`test_args, test_analysis, test_classifier, test_download, test_sheets, test_page_tools, test_p2_tools,
test_result_shapes, test_bm`) runs under `harvest_base.py`, whose import hooks note every top-level tool call
(`_on_call_tool`, `dispatch`, or a bare `prepare()`) and the replies its fakes gave (calls through BASE's real socket
transport are transport tests and are left out: 1); (B) every call, plus 36 explicit pipeline/profile/transport/
recording cases, runs again through BASE's `server._on_call_tool` with those replies scripted under
`ipc.send_to_entry`, on a FakeClock (`base_runner.py`). A call without `profile` gets `profile: "work"` (BASE's tests
leave it out; the real transport needs it); the registry holds one entry per profile name used. Files a call reads are
snapshotted and recreated under `<TMP>`; checkout files become copies under `<TMP>/root`. `calls` are port-level
(`ExtensionPort.call`), `wait_s` as BASE's `send_extension_command` computed it; `wire` (transport cases only) is the
socket-level exchange, pings and resends included. Images compare by sha256; written files by sha256.
`record_base.py --verify` replays them on BASE: 638 of 638 identical.

**Extension goldens** (`extension/test/golden/<action>.json`, format in `golden.mjs`'s header): recorded by
`extension/test/harness/record-base.mjs` running BASE's `dispatch` (`extension/src/main.js`) on FakeChrome, one child
process per case. Sets: B's 83 browser_action scenarios and 23 rebuilt from the cross-reviewer's list, each in the three
debugger variants (`timing: exact`), plus ≥3 per action and every dispatch guard (`dispatch.json`): 488 cases
(249 + 69 + 170) in 32 files. `--verify` replays them on BASE: 488 of 488 identical.

## 5. Notes for the workstreams that replay them

- Key order is part of the wire result. BASE traps: `openTabs` with nothing opened answers `{...out, error}` (error
  last); dispatch appends `loaded` after every field of an object result, errors included; the gone-tab rewrite keeps
  `error` where the handler had it (`{...out, ...gone}`). A `toWire` that always puts `error` first changes these.
- `setProfileName` from native: BASE ran it; the contract now says popup-only (§2.1). No golden covers the refusal.
- D11's skew hint and D12 are the only golden changes the spec expects (`tests/golden/CHANGES.md`).

## 6. Open questions

1. `getTabsWithMemory`'s budget (DEFAULT_S, 10 s) bounds nothing on a 150-tab profile; BU1 passes only because its
   declared worst case is one round of attaches. A per-tab budget (`perItem`) would change BASE's wait: left as BASE.
2. The DOM path of `key` sends the whole spec as `key`/`code` (`Shift+Tab` is one odd key, no modifier); `domLimits`
   can only name whole fields, so `key` stays honoured on both channels. The parity sweep (WS3) decides.
3. sheets' `_act` budget: keep BASE's 80 s with `extra_s = 14.8`, or adopt the formula's 65.2 s with an owner-approved
   `CHANGES.md` entry (WS5).
4. The extension goldens' `calls` compare only mutating calls (`fake-chrome.mjs` `MUTATING_API`, `MUTATING_CDP`, and
   page functions outside `READ_ONLY_PAGE`); reads, and their channel, are free to change.
