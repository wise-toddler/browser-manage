"""What the extension answers, as TypedDicts: the results the tools index (send_extension_command itself returns Any)."""

# Every field is what the extension sends (extension/src), but values that come from pages are still checked where the
# code relies on them; a result is typed as one of these only after ext_error() found it a dict without {error}

from typing import Any, TypedDict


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
