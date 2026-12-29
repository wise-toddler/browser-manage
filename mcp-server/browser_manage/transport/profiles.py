"""The registry as the server reads it: well-formed, owner-checked entries; which are live; which one a call names."""

import json
import os
from collections.abc import Callable
from dataclasses import dataclass
from typing import cast

from browser_manage.core.clock import Clock
from browser_manage.core.profiles import could_name, key, label, match, no_profile
from browser_manage.core.reply import ProfileInfo
from browser_manage.shared import runtime
from browser_manage.shared.contract import STALE_ENTRY_S

# A registry entry as the host writes it: {browser, profile, name, sock, pid, last_seen, ext_version?, protocol?}
ProfileEntry = ProfileInfo
# alive(entry): whether the entry's extension answers a ping now (ExtensionClient's, over the entry's socket)
Alive = Callable[[ProfileEntry], bool]


def read_registry(path: str) -> list[ProfileEntry]:
    """The registry's well-formed entries, stale ones included; none unless this user owns the file (TR1)."""
    try:
        with open(path, encoding="utf-8") as f:
            # Only a registry this user wrote: another user's could point clients at their socket
            if os.fstat(f.fileno()).st_uid != os.getuid():
                return []
            registry = json.load(f)
    except (OSError, ValueError, RecursionError):
        # Missing, unreadable, not JSON, or nested past json's limit: no profiles (hosts rewrite it on their next pong)
        return []
    if not isinstance(registry, dict):
        return []
    return [cast(ProfileEntry, e) for v in registry.values() if (e := runtime.decode_entry(v)) is not None]


def host_running(entry: ProfileEntry) -> bool:
    """Whether the entry's host process still exists (and is this user's)."""
    pid = entry.get("pid")
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except (OSError, OverflowError):  # gone, another user's (PermissionError), or no pid at all: not ours to trust
        return False
    return True


def active_profiles(entries: list[ProfileEntry], clock: Clock, alive: Alive,
                    running: Callable[[ProfileEntry], bool] = host_running) -> list[ProfileEntry]:
    """The entries whose host answered recently, or still runs and whose extension answers a ping now."""
    now = clock.time()
    # A Mac that slept froze the host and the browser, so last_seen is old though both are back (the next heartbeat, up
    # to HEARTBEAT_S after wake, refreshes it): a stale entry whose host process still runs gets one quick ping instead
    # of being called gone ("Profile 'personal' not found. Active: []" right after wake)
    return [e for e in entries if now - e["last_seen"] < STALE_ENTRY_S or (running(e) and alive(e))]


@dataclass(frozen=True)
class Named:
    """What a profile argument names: the matches, which entries it could name are live, every remembered profile."""

    matches: list[ProfileEntry]
    candidates: list[ProfileEntry]
    live: list[ProfileEntry]
    known: list[ProfileEntry]


def named(profile: str, entries: list[ProfileEntry], known: list[ProfileEntry], clock: Clock, alive: Alive,
          running: Callable[[ProfileEntry], bool] = host_running) -> Named:
    """The entries `profile` names (core.profiles.match); known: the names file's, connected or not."""
    # Only the entries `profile` could name are checked for life (a stale one gets a quick ping): a profile whose
    # extension hangs slows the calls naming it, not every call
    candidates = [e for e in entries if could_name(profile, e)]
    live = active_profiles(candidates, clock, alive, running)
    # The registry's names are the newer ones where both files have the profile
    newest = {key(e): e for e in entries}
    remembered = [newest.get(key(k), k) for k in known]
    return Named(match(profile, live, remembered), candidates, live, remembered)


def seen_lately(profile: str, known: list[ProfileEntry], clock: Clock) -> str:
    """'; <label> was connected 40s ago ...' when profile names one profile gone for less than STALE_ENTRY_S, or ''."""
    # What the names file says and no more: whether the browser is still open, or comes back, isn't known here
    gone = match(profile, known)
    age = clock.time() - gone[0]["last_seen"] if len(gone) == 1 else STALE_ENTRY_S
    if not 0 <= age < STALE_ENTRY_S:
        return ""
    return (f"; {label(gone[0])} was connected {age:.0f}s ago and isn't now: if its browser is still open, try again "
            "in a few seconds")


def resolve(profile: str | None, entries: list[ProfileEntry], known: list[ProfileEntry], clock: Clock, alive: Alive,
            running: Callable[[ProfileEntry], bool] = host_running) -> ProfileEntry | str:
    """The one live entry `profile` names, or BASE's error text for none given, several, or none live (TR1)."""
    # Errors list every live profile
    if not profile:
        # No default: with several profiles a guess acts on the wrong browser
        return no_profile(active_profiles(entries, clock, alive, running))
    found = named(profile, entries, known, clock, alive, running)
    if len(found.matches) > 1:
        # Same rule as no profile: never guess which of several browsers to act on
        several = [label(e) for e in found.matches]
        return f"Profile '{profile}' matches several: {several}; pass a full key or popup name"
    if not found.matches:
        # The candidates aren't pinged twice
        others = [e for e in entries if not any(e is c for c in found.candidates)]
        live = [*found.live, *active_profiles(others, clock, alive, running)]
        active = [label(e) for e in entries if any(e is v for v in live)]
        return f"Profile '{profile}' not found. Active: {active}{seen_lately(profile, found.known, clock)}"
    return found.matches[0]
