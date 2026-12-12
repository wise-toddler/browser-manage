# Golden changes

The goldens (`mcp-server/tests/golden/tools/*.json`, `extension/test/golden/*.json`) were recorded on BASE (v3.5.0,
067e129) and are the proof that the rewrite keeps the tool contract (spec §4.2). A golden changes only with an entry
here that the owner approved: the case, the old and new output, why.

Expected (spec §6): D11's skew hint (an `Unknown action` error may gain "the extension runs X: reload it"), and D12 only
if accepted (it is not: `reload` without a debugger stays `unsupported`).

| Case | Old | New | Why | Approved |
|---|---|---|---|---|
| (none yet) | | | | |
