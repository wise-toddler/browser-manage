"""What the extension answers, as TypedDicts: the results the tools index (send_extension_command itself returns Any), and getTabs rows."""

# Every field is what the extension sends (extension/src), but values that come from pages are still checked where the
# code relies on them; a result is typed as one of these only after ext_error() found it a dict without {error}

import base64
from typing import Any, TypedDict, cast


class GroupInfo(TypedDict, total=False):
    """A tab group's title and colour (getTabs groupInfo)."""

    title: str
    color: str


class _TabFields(TypedDict):
    """The getTabs row fields tools.tab_list guarantees."""

    id: int
    url: str
    title: str
    groupInfo: GroupInfo | None


class Tab(_TabFields, total=False):
    """A getTabs row (tabs.js getTabs), as tools.tab_list returns it."""

    windowId: int
    groupId: int
    active: bool
    pinned: bool
    discarded: bool
    status: str
    handle: str | None


class Shot(TypedDict, total=False):
    """A screenshot answer (capture.js); `error` when it failed (tools/capture.py _capture makes every failure one)."""

    error: str
    data: str
    format: str
    fullPage: bool
    dpr: float
    crop: dict[str, float]
    viewport: dict[str, Any]
    mode: str
    warning: str
    truncated: bool
    pageHeight: float
    tileY: float
    tileHeight: float


class Download(TypedDict, total=False):
    """A download answer (download.js): the file as base64, or an HTTP error's status and the start of its body."""

    error: str
    status: int
    mime: str
    url: str
    disposition: str | None
    bytes: int
    b64: str
    mode: str
    bodyStart: str


class ScriptRun(TypedDict, total=False):
    """A runScript answer (script.js): the JSON value, or its text cut at the size limit (truncated, length)."""

    result: Any
    type: str
    truncated: bool
    length: int
    woke: str
    unserializable: bool
    mode: str


def b64_bytes(value: str) -> bytes:
    """Base64 text, or the part of a data: URL after its comma, as bytes; ValueError (binascii.Error) when it is neither."""
    if value.startswith("data:"):
        _, comma, value = value.partition(",")
        if not comma:
            raise ValueError("a data: URL without a comma")
    return base64.b64decode(value, validate=True)


def as_list(value: Any) -> list[Any]:
    """value when it is a list, else [] (extension fields that should hold a list)."""
    return value if isinstance(value, list) else []


def _str(value: Any) -> str:
    """value when it is a string, else ''."""
    return value if isinstance(value, str) else ""


def tab_list(result: Any) -> list[Tab]:
    """A getTabs answer as tab dicts with an int id, string url and title, and groupInfo a dict or None (others dropped)."""
    # cast: the four fields Tab requires are set here; the rest pass through as the extension sent them
    return [cast(Tab, {**t, "url": _str(t.get("url")), "title": _str(t.get("title")),
                       "groupInfo": t.get("groupInfo") if isinstance(t.get("groupInfo"), dict) else None})
            for t in as_list(result) if isinstance(t, dict) and isinstance(t.get("id"), int)]


def tab_row(t: Tab) -> dict[str, Any]:
    """A tab as the tools list it: tab_id first (id stays as an alias until v3.3), handle (its name or None) last."""
    return {"tab_id": t["id"], **{k: v for k, v in t.items() if k != "handle"}, "handle": t.get("handle")}
