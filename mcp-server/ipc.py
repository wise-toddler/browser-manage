"""Transport to the extension: per-profile Unix socket to the native host, file IPC as fallback."""

import json
import os
import socket
import time
import uuid

# TAB_MANAGER_DIR is only overridden by tests so they never touch the live hosts
BASE_DIR = os.environ.get("TAB_MANAGER_DIR", "/tmp")
REGISTRY_FILE = os.path.join(BASE_DIR, "tab-manager-registry.json")
FILE_POLL_S = 0.02
TIMEOUT_ERROR = "timeout waiting for extension"
# Actions that only read, so sending one again after a lost answer can't act twice
READ_ONLY_ACTIONS = {"getTabs", "getTabsWithMemory", "getTabActivity", "getStaleTabs", "readPage", "findInPage", "getPageText",
                     "screenshot", "readConsole", "getScriptInfo"}
PING_TIMEOUT_S = 3
RECOVER_WAIT_S = 30


def get_active_profiles() -> list:
    """Read the registry of active browser+profile connections."""
    if not os.path.exists(REGISTRY_FILE):
        return []
    try:
        with open(REGISTRY_FILE, 'r') as f:
            registry = json.load(f)
        now = time.time()
        return [v for v in registry.values() if now - v.get('last_seen', 0) < 300]
    except Exception:
        return []


def resolve_profile(profile: str):
    """Registry entry named `profile` (set in the popup, e.g. 'work'), else one whose 'browser-profile' key contains it, or None."""
    active = get_active_profiles()
    for p in active:
        if p.get('name') and p['name'] == profile.strip().lower():
            return p
    for p in active:
        if profile in f"{p['browser']}-{p['profile']}":
            return p
    return None


def profile_label(p: dict) -> str:
    """'work (edge-54f24d93)' for a named profile, else 'edge-54f24d93'."""
    key = f"{p['browser']}-{p['profile']}"
    return f"{p['name']} ({key})" if p.get('name') else key


def send_to_entry(entry: dict, action: str, payload: dict, timeout: int = 10) -> dict:
    """Send to one registry entry: socket when the host offers one, else file IPC."""
    sock = entry.get('sock')
    if sock:
        try:
            return _send_to_socket(sock, action, payload, timeout)
        except (FileNotFoundError, ConnectionRefusedError):
            pass  # host predates sockets or just died: fall back
    return _send_to_ipc(action, payload, entry['cmd_file'], entry['result_file'], timeout)


def send_extension_command(action: str, payload: dict, timeout: int = 10, profile: str = None) -> dict:
    """Send a command to the extension of `profile` and return its result."""
    active = [profile_label(p) for p in get_active_profiles()]
    # No default: with several profiles a guess acts on the wrong browser, and the old default IPC files had no reader
    if not profile:
        return {"error": f"no profile given: pass profile (--profile=...), one of {active}"}
    match = resolve_profile(profile)
    if not match:
        return {"error": f"Profile '{profile}' not found. Active: {active}"}
    result = send_to_entry(match, action, payload, timeout)
    if isinstance(result, dict) and result.get('error') == TIMEOUT_ERROR:
        return _after_timeout(match, action, payload, timeout)
    return result


def _alive(entry: dict) -> bool:
    """Whether the extension answers a ping right now."""
    return send_to_entry(entry, 'ping', {}, PING_TIMEOUT_S) == 'pong'


def _after_timeout(entry: dict, action: str, payload: dict, timeout: float) -> dict:
    """A command got no answer: say whether the extension itself is alive, and retry a read once it is back."""
    safe = action in READ_ONLY_ACTIONS
    if _alive(entry):
        # The worker answers, so this command is stuck on its tab (busy page, frozen tab), not the extension
        advice = "retrying is safe" if safe else "check the page before retrying: the action may still have run"
        return {"error": f"{action} got no answer within {timeout:.0f}s, but the extension is alive (it answered a ping): "
                         f"the tab is busy or the command is stuck on it; {advice}", "extension_alive": True, "retryable": safe}
    age = time.time() - entry.get('last_seen', 0)
    waited = time.time()
    while time.time() - waited < RECOVER_WAIT_S and not _alive(entry):
        time.sleep(1)
    back = time.time() - waited < RECOVER_WAIT_S
    if back and safe:
        result = send_to_entry(entry, action, payload, timeout)
        if not (isinstance(result, dict) and result.get('error') == TIMEOUT_ERROR):
            return result
    state = f"it answered again after {time.time() - waited:.0f}s" if back else f"still silent after {RECOVER_WAIT_S}s"
    advice = ("retry now" if back else "it usually recovers within a minute; retry in ~30s") if safe else \
        "the command may still run once it recovers (it stays queued), so check the page before retrying"
    return {"error": f"extension unresponsive (last pong {age:.0f}s ago, host pid {entry.get('pid')}): {state}; {advice}",
            "extension_alive": back, "retryable": safe}


def _send_to_socket(path: str, action: str, payload: dict, timeout: int) -> dict:
    """One request/response over the host's Unix socket (newline-delimited JSON)."""
    rid = uuid.uuid4().hex
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.settimeout(timeout)
        s.connect(path)
        s.sendall(json.dumps({"id": rid, "action": action, "payload": payload}).encode('utf-8') + b'\n')
        buf = bytearray()
        try:
            while True:
                chunk = s.recv(1 << 20)
                if not chunk:
                    return {"error": "native host closed the connection"}
                buf.extend(chunk)
                # Only the new chunk can hold the terminator; rescanning the whole buffer is quadratic on big screenshots
                if b'\n' in chunk:
                    break
        except socket.timeout:
            return {"error": TIMEOUT_ERROR}
    resp = json.loads(bytes(buf).split(b'\n', 1)[0])
    return resp.get('result')


def _send_to_ipc(action: str, payload: dict, cmd_path: str, result_path: str, timeout: int) -> dict:
    """Send command via specific IPC file pair."""
    cmd = {"action": action, "payload": payload, "timestamp": time.time()}
    with open(cmd_path, 'w') as f:
        json.dump(cmd, f)
    start = time.time()
    while time.time() - start < timeout:
        if os.path.exists(result_path):
            try:
                with open(result_path, 'r') as f:
                    result = json.load(f)
                if result.get('timestamp', 0) > cmd['timestamp']:
                    os.remove(result_path)
                    return result.get('data', result)
            except Exception:
                pass
        time.sleep(FILE_POLL_S)
    return {"error": TIMEOUT_ERROR}
