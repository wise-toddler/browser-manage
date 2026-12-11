#!/opt/homebrew/bin/python3.13
"""Native messaging host for Tab Manager extension."""

import json
import struct
import sys
import os
import time
import fcntl
import socket
import selectors
import traceback
import atexit

# All paths live under one dir; TAB_MANAGER_DIR is only overridden by tests so they never touch the live hosts
BASE_DIR = os.environ.get("TAB_MANAGER_DIR", "/tmp")
LOG_FILE = os.path.join(BASE_DIR, "tab-manager-host.log")
REGISTRY_FILE = os.path.join(BASE_DIR, "tab-manager-registry.json")
PENDING_TTL_S = 120
# Ping the extension this often; registry last_seen moves only on its pong
HEARTBEAT_S = 30

def log(msg):
    """Log message to file."""
    with open(LOG_FILE, 'a') as f:
        f.write(f"{time.strftime('%H:%M:%S')} {msg}\n")

def set_nonblocking(fd):
    """Set file descriptor to non-blocking mode."""
    flags = fcntl.fcntl(fd, fcntl.F_GETFL)
    fcntl.fcntl(fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)

def send_message(message):
    """Send a message to stdout (native messaging protocol); exit if the port is dead."""
    encoded = json.dumps(message).encode('utf-8')
    try:
        sys.stdout.buffer.write(struct.pack('=I', len(encoded)))
        sys.stdout.buffer.write(encoded)
        sys.stdout.buffer.flush()
    except BrokenPipeError:
        log("Extension port broken (EPIPE), exiting")
        sys.exit(0)

def profile_name(name):
    """A profile name as the registry keeps it (lowercase letters, digits, - and _, max 24), or None."""
    clean = ''.join(c for c in str(name or '').strip().lower() if c.isalnum() or c in '-_')[:24]
    return clean or None

def _edit_registry(fn):
    """Read-modify-write the registry under an exclusive lock (one host per profile runs concurrently)."""
    with open(REGISTRY_FILE + '.lock', 'w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        registry = {}
        try:
            with open(REGISTRY_FILE, 'r') as f:
                registry = json.load(f)
        except Exception:
            pass
        fn(registry)
        with open(REGISTRY_FILE, 'w') as f:
            json.dump(registry, f)

class Host:
    """One host process: extension stdin framing, MCP socket clients and registry entry."""

    def __init__(self):
        """Start with no listener until the extension identifies itself."""
        # Per-profile socket path (set after identify message)
        self.sock_path = None
        self.identity = None

        self.sel = selectors.DefaultSelector()
        self.listener = None
        # Per socket client: bytes received but not yet a full newline-terminated request
        self.clients = {}
        # Extension request id we assigned -> (client socket, the client's own id, sent_at)
        self.pending = {}
        self._next_id = 0
        # Name the user gave this profile in the popup ("work"); MCP callers can pass it as --profile
        self.name = None

        # Bytes read from the extension but not yet a complete frame; large messages (screenshots)
        # arrive across many reads, and dropping a partial read would desync the whole stream
        self._inbuf = bytearray()

    def read_stdin(self):
        """Pull whatever bytes stdin has into the frame buffer; exit on EOF."""
        try:
            chunk = os.read(sys.stdin.fileno(), 1 << 20)
            # b'' on a non-blocking fd is EOF: extension port closed, don't linger as an orphan
            if chunk == b'':
                log("Extension port closed (EOF), exiting")
                sys.exit(0)
            self._inbuf.extend(chunk)
        except BlockingIOError:
            pass

    def next_message(self):
        """Pop the next complete message from the frame buffer, or None if one hasn't fully arrived yet."""
        if len(self._inbuf) < 4:
            return None
        length = struct.unpack('=I', self._inbuf[:4])[0]
        if len(self._inbuf) < 4 + length:
            return None
        message = bytes(self._inbuf[4:4 + length])
        del self._inbuf[:4 + length]
        try:
            return json.loads(message.decode('utf-8'))
        except Exception:
            log("Dropped undecodable message")
            # Not None: the drain loop stops on None and would strand any frames queued behind this one
            return {}

    def read_message_nonblocking(self):
        """Return the next complete message from stdin, or None if one hasn't fully arrived yet."""
        self.read_stdin()
        return self.next_message()

    def set_ipc_paths(self, browser, profile):
        """Set the socket path from the browser and profile identity, listen on it and register."""
        safe_profile = ''.join(c if c.isalnum() else '-' for c in profile)[:32]
        self.identity = {"browser": browser, "profile": safe_profile}
        log(f"Identity set: {browser}/{safe_profile}")
        self.open_listener(os.path.join(BASE_DIR, f"tab-manager-{browser}-{safe_profile}.sock"))
        self.update_registry(browser, safe_profile)

    def open_listener(self, path):
        """Listen for MCP server clients on a 0600 Unix socket (replaces any stale socket at that path)."""
        self.close_listener()
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        old = os.umask(0o177)
        try:
            s.bind(path)
        finally:
            os.umask(old)
        s.listen(32)
        s.setblocking(False)
        self.sel.register(s, selectors.EVENT_READ, 'listener')
        self.listener, self.sock_path = s, path
        log(f"Listening on {path}")

    def close_listener(self):
        """Stop listening and remove our socket file."""
        if self.listener:
            try:
                self.sel.unregister(self.listener)
            except Exception:
                pass
            self.listener.close()
            self.listener = None
        if self.sock_path:
            try:
                os.unlink(self.sock_path)
            except FileNotFoundError:
                pass
            self.sock_path = None

    def update_registry(self, browser, profile):
        """Register this profile in the shared registry."""
        _edit_registry(lambda r: r.__setitem__(f"{browser}-{profile}", {
            "browser": browser,
            "profile": profile,
            "name": self.name,
            "sock": self.sock_path,
            "pid": os.getpid(),
            "last_seen": time.time()
        }))

    def remove_from_registry(self):
        """Remove this profile from the registry on exit."""
        if not self.identity:
            return
        try:
            # Only remove our own entry: a newer host for the same profile may already have replaced it
            def drop(r):
                key = f"{self.identity['browser']}-{self.identity['profile']}"
                if r.get(key, {}).get('pid') == os.getpid():
                    r.pop(key, None)
            _edit_registry(drop)
        except Exception:
            pass

    def cleanup(self):
        """Exit hook: socket file and registry entry go away with the process."""
        self.close_listener()
        self.remove_from_registry()

    def accept_client(self):
        """Accept a waiting MCP server connection."""
        try:
            conn, _ = self.listener.accept()
        except BlockingIOError:
            return
        conn.setblocking(False)
        self.sel.register(conn, selectors.EVENT_READ, 'client')
        self.clients[conn] = bytearray()

    def drop_client(self, conn):
        """Forget a client and any responses still owed to it."""
        try:
            self.sel.unregister(conn)
        except Exception:
            pass
        conn.close()
        self.clients.pop(conn, None)
        for rid in [rid for rid, (c, _, _) in self.pending.items() if c is conn]:
            self.pending.pop(rid, None)

    def read_client(self, conn):
        """Read newline-delimited requests {id, action, payload} and forward each to the extension."""
        try:
            chunk = conn.recv(1 << 16)
        except BlockingIOError:
            return
        except OSError:
            chunk = b''
        if not chunk:
            self.drop_client(conn)
            return
        buf = self.clients[conn]
        buf.extend(chunk)
        while b'\n' in buf:
            line, _, rest = bytes(buf).partition(b'\n')
            buf[:] = rest
            try:
                req = json.loads(line)
            except Exception:
                self.reply(conn, None, {'error': 'bad request: not JSON'})
                continue
            # Our own ids: client ids could collide across clients
            self._next_id += 1
            rid = f"s{os.getpid()}-{self._next_id}"
            self.pending[rid] = (conn, req.get('id'), time.time())
            send_message({'id': rid, 'action': req.get('action'), 'payload': req.get('payload', {})})

    def reply(self, conn, client_id, result):
        """Send one newline-terminated response; a client that can't take it is dropped."""
        data = json.dumps({'id': client_id, 'result': result}).encode('utf-8') + b'\n'
        try:
            conn.setblocking(True)
            conn.settimeout(10)
            conn.sendall(data)
            conn.setblocking(False)
        except OSError:
            self.drop_client(conn)

    def handle_extension_message(self, message):
        """Route one message from the extension: identify, rename, pong, or a reply to a socket client."""
        log(f"Received message: {json.dumps(message)[:100]}")
        mid = message.get('id')
        if message.get('action') == 'identify':
            payload = message.get('payload', {})
            self.name = profile_name(payload.get('name'))
            self.set_ipc_paths(payload.get('browser', 'unknown'), payload.get('profile', 'default'))
        elif message.get('action') == 'rename':
            # The popup renamed this profile: only the registry entry changes, the socket stays up
            self.name = profile_name(message.get('payload', {}).get('name'))
            if self.identity:
                self.update_registry(self.identity['browser'], self.identity['profile'])
        elif mid == 'ping':
            # Pong: only a real round-trip proves the extension is alive
            if self.identity:
                self.update_registry(self.identity['browser'], self.identity['profile'])
        elif mid in self.pending:
            conn, client_id, _ = self.pending.pop(mid)
            self.reply(conn, client_id, message.get('result'))
        else:
            # A late answer: its client timed out and left, or the entry expired; nobody is waiting for it
            log(f"Dropped reply for unknown id {mid!r}")

    def expire_pending(self):
        """Drop bookkeeping for requests the extension never answered."""
        now = time.time()
        for rid in [rid for rid, (_, _, t) in self.pending.items() if now - t > PENDING_TTL_S]:
            self.pending.pop(rid, None)

    def run(self):
        """Event loop over stdin (extension) and the Unix socket (MCP server), waking at least once per heartbeat."""
        last_heartbeat = time.time()
        # Set stdin to non-blocking
        set_nonblocking(sys.stdin.buffer.fileno())
        self.sel.register(sys.stdin.fileno(), selectors.EVENT_READ, 'stdin')
        log("Set stdin to non-blocking")

        while True:
            for key, _ in self.sel.select(timeout=max(0.0, last_heartbeat + HEARTBEAT_S - time.time())):
                if key.data == 'stdin':
                    self.read_stdin()
                    # Drain every complete frame: several replies can arrive in one read
                    while (message := self.next_message()) is not None:
                        self.handle_extension_message(message)
                elif key.data == 'listener':
                    self.accept_client()
                else:
                    self.read_client(key.fileobj)

            # Ping extension every HEARTBEAT_S; registry last_seen updates only on pong
            now = time.time()
            if now - last_heartbeat >= HEARTBEAT_S:
                last_heartbeat = now
                if self.identity:
                    send_message({'id': 'ping', 'action': 'ping', 'payload': {}})
                self.expire_pending()

def main():
    """Create the one Host, tie its cleanup to process exit, and run its event loop."""
    log("=== Host started ===")
    host = Host()
    atexit.register(host.cleanup)
    try:
        host.run()
    except Exception as e:
        log(f"CRASH: {e}")
        log(traceback.format_exc())
        raise

if __name__ == '__main__':
    try:
        main()
    except Exception as e:
        log(f"TOP LEVEL CRASH: {e}")
        log(traceback.format_exc())
