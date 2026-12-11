"""Act in a tab with real mouse/keyboard events (click, type, key, scroll) and tab-level actions (navigate, history, reload, dialog, paint, visible, activate)."""

import json

from ipc import ACTION_TIMEOUT_S, send_extension_command
from tools import tool, schema, text, fail, ext_error, tab_id_error, observe_payload, OBSERVE_PROPS, TAB_ID, REF_PROP
from tools.capture import screenshot


@tool("browser_action", "Act in a tab with real mouse/keyboard events: "
      "click (x,y, selector, ref or text: the visible text of the thing to click, e.g. text='View Statement'; "
      "the nearest clickable ancestor gets the click), "
      "type text, press key, scroll, navigate, back/forward, "
      "reload (hard=true skips the cache; accepts the page's own 'Reload site?' prompt), "
      "dialog (close an alert/confirm/prompt/beforeunload dialog the page is showing: "
      "accept=true|false, text for a prompt), "
      "paint (keep a background tab rendering for ms, e.g. 5000, so a multi-step flow like an image crop/upload "
      "that runs across frames and timers can finish; call it right after the upload/click that starts the flow), "
      "visible (fake visible mode for a background tab, ms default 60000, max 600000, ms=0 turns it off: "
      "the page is told it is visible and focused, gets frames, isn't put to sleep, "
      "and clicks/scrolls go in as real input, so chats load, lazy lists grow and apps that ignore synthetic clicks "
      "respond; sites may then mark messages seen or autoplay media, "
      "and the debugging infobar shows while it is on), "
      "activate. "
      "With several matches for a selector the visible, topmost one is used and reported as `hit`. "
      "activate steals the user's window focus and needs allow_focus=true. "
      "On a background tab type/key are real input (works in editors like Google Sheets: "
      "type clear=true selector='#t-name-box' text='B7\\n' to select a cell, "
      "then type selector='#waffle-rich-text-editor' text='value\\n'), "
      "while click/scroll fall back to synthetic DOM events and return a `warning` "
      "(editors ignore them; read the result back); "
      "click real=true sends real mouse input there anyway, for controls that ignore synthetic clicks. "
      "Navigations wait for the page to load and settle; expect_text/expect_selector/expect_url wait for the result; "
      "`changed` reports what the action changed. screenshot=true adds a screenshot.", schema({
    **TAB_ID,
    "action": {"type": "string", "enum": ["click", "type", "key", "scroll", "navigate", "back", "forward", "reload", "dialog", "paint", "visible", "activate"]},
    "x": {"type": "number"}, "y": {"type": "number"},
    "selector": {"type": "string", "description": "CSS selector; scrolled into view, its center is used as x,y"},
    "ref": {**REF_PROP["ref"], "description": "Element ref from browser_read_page / browser_find (e.g. 12 or 'ref_12'); used like selector"},
    "text": {"type": "string", "description": "for type: typed key by key like a real keyboard; \\n presses Enter. "
             "For click: visible text of the element to click (exact match first, then contains); a click with no selector/ref/x,y/text is refused"},
    "clear": {"type": "boolean", "description": "for type: select the field's current content first so the text replaces it", "default": False},
    "key": {"type": "string", "description": "for key: Enter, Tab, Escape, Backspace, ArrowDown, ... or a single character"},
    "url": {"type": "string", "description": "for navigate"},
    "deltaY": {"type": "number", "description": "for scroll; default 600 (positive = down)"},
    "deltaX": {"type": "number"},
    "double": {"type": "boolean"}, "button": {"type": "string", "enum": ["left", "right", "middle"]},
    "real": {"type": "boolean", "description": "for click on a background tab: real mouse input instead of synthetic DOM events", "default": False},
    "hard": {"type": "boolean", "description": "for reload: bypass the cache", "default": False},
    "accept": {"type": "boolean", "description": "for dialog: true = OK/Leave, false = Cancel/Stay", "default": True},
    "ms": {"type": "integer", "description": "for paint: how long to keep a hidden tab painting (100-15000, default 3000). "
           "For visible: how long the mode stays on (1000-600000, default 60000; 0 turns it off)"},
    "method": {"type": "string", "enum": ["screencast", "pump"], "description": "for paint: how frames are produced (default screencast)"},
    "wait": {"type": "integer", "description": "ms to let the page settle after the action (0-30000, default 400)"},
    "wait_until": {"type": "string", "enum": ["load", "none"], "default": "load",
                   "description": "load: after a navigation (also one a click/key starts), wait for the page to load and settle"},
    **OBSERVE_PROPS,
    "screenshot": {"type": "boolean", "default": False},
    "allow_focus": {"type": "boolean", "description": "Permit stealing the user's window focus (activate); refused by the extension otherwise", "default": False},
}, ["tab_id", "action"]))
async def browser_action(args: dict) -> list:
    tab_id, profile = args.get("tab_id"), args.get("profile")
    if (err := tab_id_error(args)):
        return fail(err)
    payload = {k: v for k, v in args.items() if k not in ("tab_id", "profile", "screenshot", "allow_focus", "wait_until", *OBSERVE_PROPS)}
    payload["allowFocus"] = args.get("allow_focus", False)
    payload.update(observe_payload(args))
    # The extension may settle (wait), then wait up to timeoutMs for the load and the expected change
    wait_s = min(max(args["wait"], 0), 30000) / 1000 if isinstance(args.get("wait"), (int, float)) else 0
    # tabId last: a stray tabId in args must not override the validated tab_id
    result = send_extension_command("action", {**payload, "tabId": tab_id}, timeout=ACTION_TIMEOUT_S + payload["timeoutMs"] / 1000 + wait_s, profile=profile)
    # A failed expectation keeps its `changed`, `expect` (met: false, last), url and title in the second block
    if (err := ext_error(result, dict)):
        return fail(err, result)
    out = [text(json.dumps(result))]
    if args.get("screenshot", False) and args["action"] != "activate":
        out = screenshot(args["tab_id"], profile, label=_label(args), at=result.get("at")) + out
    return out


def _label(args: dict) -> str:
    """Short caption for a recorded frame, e.g. 'click ref 12', "type 'hello'", 'key Enter'."""
    a = args.get("action", "")
    if args.get("ref") is not None:
        target = f"ref {args['ref']}"
    elif args.get("selector"):
        target = args["selector"]
    elif a == "type":
        target = repr(args.get("text", ""))
    elif a == "key":
        target = args.get("key", "")
    elif a == "navigate":
        target = args.get("url", "")
    elif a == "scroll":
        target = f"{args.get('deltaY', 600)}px"
    elif args.get("x") is not None:
        target = f"({args['x']}, {args.get('y')})"
    else:
        target = ""
    return f"{a} {target}".strip()[:80]
