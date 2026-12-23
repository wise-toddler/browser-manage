// chrome-reaper (run detached by chrome-bridge's launchChrome, one per Chrome): kills a test's throwaway Chrome once
// the test process is gone for any reason. The test's own exit and signal handlers can't run when it is killed
// outright (SIGKILL: a timeout's last resort, a killed shell), and its Chrome then lived on (with a search item in the
// macOS menu bar per Chrome). The Chrome is killed only while its pid still runs the throwaway profile (a pid can be
// reused); its dir is removed after. The reaper exits once the Chrome is gone, by the test's close or its own.
// Usage: node chrome-reaper.mjs <test pid> <chrome pid> <dir>   (dir holds the Chrome's profile, as launchChrome
// makes it)
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

const [testPid, chromePid] = process.argv.slice(2, 4).map(Number);
const dir = process.argv[4];
const profile = join(dir, 'profile');
const POLL_MS = 500;

// Whether pid is running (signal 0 checks without sending; EPERM means it runs as another user: not ours, alive)
const alive = pid => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};
// Whether chromePid is still the test's Chrome: its command line names the throwaway profile
const ownChrome = () => {
  try {
    return execFileSync('ps', ['-o', 'args=', '-p', String(chromePid)], { encoding: 'utf8' }).includes(profile);
  } catch {
    return false;
  }
};

setInterval(() => {
  if (!alive(chromePid)) process.exit(0);
  if (alive(testPid)) return;
  if (ownChrome()) {
    try { process.kill(chromePid, 'SIGKILL'); } catch { /* gone meanwhile */ }
  }
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* best effort */ }
  process.exit(0);
}, POLL_MS);
