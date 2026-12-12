"""Contract across the IPC boundary and the docs, read from source: action names, payload keys, host messages, tool list. Run: cd mcp-server && uv run python3 tests/test_contract.py"""

import ast
import asyncio
import glob
import importlib.metadata
import json
import os
import re
import sys

SERVER_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ROOT = os.path.dirname(SERVER_DIR)
sys.path.insert(0, SERVER_DIR)

import server  # noqa: E402


def read(*parts):
    """A repo file's text."""
    with open(os.path.join(ROOT, *parts), encoding="utf-8") as f:
        return f.read()


def js_actions():
    """ACTIONS in extension/src/main.js: name -> handler source (top-level keys are indented two spaces)."""
    block = re.search(r"^export const ACTIONS = \{\n(.*?)^\};", read("extension", "src", "main.js"), re.S | re.M).group(1)
    parts = re.split(r"^  (\w+):", block, flags=re.M)
    return dict(zip(parts[1::2], parts[2::2], strict=True))


def py_calls():
    """Every send_extension_command / send_to_entry call with a literal action: (file:line, action, payload keys or None)."""
    calls = []
    files = [f for f in glob.glob(os.path.join(SERVER_DIR, "**", "*.py"), recursive=True)
             if f"{os.sep}tests{os.sep}" not in f and f"{os.sep}.venv{os.sep}" not in f]
    for path in files:
        with open(path, encoding="utf-8") as f:
            tree = ast.parse(f.read())
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            name = getattr(node.func, "id", None) or getattr(node.func, "attr", None)
            idx = {"send_extension_command": 0, "send_to_entry": 1}.get(name)
            if idx is None or len(node.args) <= idx:
                continue
            action = node.args[idx]
            if not (isinstance(action, ast.Constant) and isinstance(action.value, str)):
                # Only the transport passes an action through; a tool must name its action, so this test can check it
                assert os.path.basename(path) == "ipc.py", f"{path}:{node.lineno}: action must be a string literal"
                continue
            payload = node.args[idx + 1] if len(node.args) > idx + 1 else None
            keys = {k.value for k in payload.keys if isinstance(k, ast.Constant)} if isinstance(payload, ast.Dict) else None
            calls.append((f"{os.path.relpath(path, ROOT)}:{node.lineno}", action.value, keys))
    return calls




def main():
    actions = js_actions()
    assert len(actions) >= 25 and "ping" in actions and "getTabs" in actions, sorted(actions)
    calls = py_calls()
    sent = {a for _, a, _ in calls}
    assert len(sent) >= 25, sorted(sent)  # the scan found the tools' calls, so the checks below aren't vacuous
    missing = [(where, a) for where, a, _ in calls if a not in actions]
    assert not missing, f"Python sends actions the extension doesn't register in ACTIONS: {missing}"
    print(f"PASS every action Python sends ({len(sent)} names, {len(calls)} call sites) is in the extension's ACTIONS ({len(actions)})")

    # Payload keys: where a handler reads only p.<key> (it doesn't pass the whole payload on), every literal key Python
    # sends must be one it reads (a typo like tabID would otherwise be dropped silently)
    checked = 0
    for where, action, keys in calls:
        body = actions[action].split("=>", 1)[-1]
        if keys is None or re.search(r"\bp\b(?!\.)", body):
            continue
        reads = set(re.findall(r"\bp\.(\w+)", body))
        assert keys <= reads, f"{where}: {action} payload keys {sorted(keys - reads)} aren't read by the handler (it reads {sorted(reads)})"
        checked += 1
    assert checked >= 15, checked
    print(f"PASS payload keys match what the handler reads ({checked} call sites with literal payloads)")

    # The other direction: messages the extension sends the host (identify, rename) and the host's ping
    main_js, host = read("extension", "src", "main.js"), read("native-host", "host.py")
    to_host = set(re.findall(r"postMessage\(\{ action: '(\w+)'", main_js))
    assert to_host == {"identify", "rename"}, to_host
    for a in to_host:
        assert re.search(rf"message\.get\('action'\) == '{a}'", host), f"host.py doesn't handle the extension's {a!r} message"
    assert "'action': 'ping'" in host and "ping" in actions and "id: 'ping'" not in main_js
    print("PASS extension -> host messages (identify, rename) are handled; the host's heartbeat ping is a registered action")

    # Docs: every registered tool is in the README table, and the count there is right
    names = [t.name for t in asyncio.run(server.list_tools())]
    readme = read("README.md")
    undocumented = [n for n in names if f"`{n}`" not in readme]
    assert not undocumented, f"tools missing from README.md: {undocumented}"
    m = re.search(r"^## Available MCP Tools \((\d+)\)$", readme, re.M)
    assert m and int(m.group(1)) == len(names), f"README says {m and m.group(1)} tools, the registry has {len(names)}"
    # Only listed tools have a row in the table; hidden ones are named once below it
    rows = "\n".join(line for line in readme.splitlines() if line.startswith("| `browser_"))
    hidden = [n for n, e in server.REGISTRY.items() if e.hidden]
    assert hidden and not [n for n in hidden if f"`{n}`" in rows], f"hidden tools in the README table: {[n for n in hidden if f'`{n}`' in rows]}"
    print(f"PASS README's table lists all {len(names)} listed tools and says so, none of the {len(hidden)} hidden ones")

    # Every test file is named (in backticks) in README's test table
    tests = [os.path.basename(f) for pattern in ("extension/*.test.mjs", "extension/*.test.js", "extension/*.smoke.mjs", "mcp-server/tests/test_*.py")
             for f in glob.glob(os.path.join(ROOT, pattern))]
    assert len(tests) > 25, tests
    missing = sorted(t for t in tests if f"`{t}`" not in readme and f"/{t}`" not in readme)
    assert not missing, f"test files missing from README's test table: {missing}"
    print(f"PASS README names all {len(tests)} test files")

    # One version: extension/manifest.json. pyproject has none of its own and reads it from there (what the old CI
    # "Versions agree" step meant to guard), and the installed package carries it
    manifest = json.loads(read("extension", "manifest.json"))["version"]
    pyproject = read("mcp-server", "pyproject.toml")
    assert re.search(r'^dynamic = \["version"\]$', pyproject, re.M) and not re.search(r"^version\s*=", pyproject, re.M), "pyproject must not pin a version"
    assert re.search(r'^\[tool\.hatch\.version\]\npath = "\.\./extension/manifest\.json"$', pyproject, re.M), "hatch must read the manifest"
    installed = importlib.metadata.version("browser-tabs-mcp")
    assert installed == manifest, f"installed browser-tabs-mcp {installed} != manifest {manifest}"
    # A release bumps the manifest and gives the version its CHANGELOG section (the release workflow checks the tag)
    assert re.search(rf"^## {re.escape(manifest)} \(\d{{4}}-\d\d-\d\d\)$", read("CHANGELOG.md"), re.M), f"CHANGELOG.md has no '## {manifest} (YYYY-MM-DD)' section"
    print(f"PASS version {manifest} lives only in manifest.json; pyproject reads it dynamically; CHANGELOG.md has its section")


if __name__ == "__main__":
    main()
