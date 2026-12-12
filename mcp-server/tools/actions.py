"""Act in a tab with real mouse/keyboard events (click, type, key, scroll) and tab-level actions (navigate, history, reload, dialog, paint, visible, activate)."""

import json

from ipc import ACTION_TIMEOUT_S, send_extension_command
from tools.capture import screenshot
from tools.registry import tool
from tools.results import Args, Content, ext_error, fail, tab_id_error, text
from tools.schemas import OBSERVE_PROPS, REF_PROP, TAB_ID, observe_payload, schema


@tool("browser_action", "Act in a tab (background tabs too, no focus change). click by ref, selector, text (visible text) or x,y "
      "(several: the visible topmost, `hit`); type text (\\n = Enter; clear=true replaces); key (Enter, Shift+Tab...); scroll; "
      "navigate url; back; forward; reload (hard=true: no cache); dialog (answer alert/confirm/prompt: accept, text); "
      "paint (keep a hidden tab rendering ms); visible (hidden tab acts visible and focused for ms, 0 = off: real input, infobar); "
      "activate (steals focus: needs allow_focus=true). On hidden tabs type/key are real input, click/scroll synthetic (real=true: "
      "real mouse). Navigations, also ones a click/key starts, wait for load and settle (wait_until=none: don't). "
      "expect_text/selector/url then wait for that result (expect_gone: for it to vanish); not met in timeout_ms is an error, "
      "but the action was sent: don't repeat it blindly. Result: url, title, ready, `changed` (url/title, dialogs, alerts, "
      "headings, new tabs; nothing=true). screenshot=true adds one.", schema({
    **TAB_ID,
    "action": {"type": "string", "enum": ["click", "type", "key", "scroll", "navigate", "back", "forward", "reload", "dialog", "paint", "visible", "activate"]},
    "x": {"type": "number"}, "y": {"type": "number"},
    "selector": {"type": "string"},
    **REF_PROP,
    "text": {"type": "string", "description": "type: text (keep 1.10 as typed: --text='\"1.10\"'); click: visible text"},
    "clear": {"type": "boolean", "default": False},
    "key": {"type": "string"},
    "url": {"type": "string"},
    "deltaY": {"type": "number", "description": "scroll px, default 600"},
    "deltaX": {"type": "number"},
    "double": {"type": "boolean"}, "button": {"type": "string", "enum": ["left", "right", "middle"]},
    "real": {"type": "boolean", "default": False},
    "hard": {"type": "boolean", "default": False},
    "accept": {"type": "boolean", "default": True},
    "ms": {"type": "integer", "description": "paint 100-15000; visible up to 600000, 0 = off"},
    "method": {"type": "string", "enum": ["screencast", "pump"], "description": "paint: frame source"},
    "wait": {"type": "integer", "description": "Settle ms after the action (400)"},
    "wait_until": {"type": "string", "enum": ["load", "none"], "default": "load"},
    **OBSERVE_PROPS,
    "screenshot": {"type": "boolean", "default": False},
    "allow_focus": {"type": "boolean", "default": False},
}, ["tab_id", "action"]))
async def browser_action(args: Args) -> Content:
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
    out: Content = [text(json.dumps(result))]
    if args.get("screenshot", False) and args["action"] != "activate":
        out = screenshot(args["tab_id"], profile, label=_label(args), at=result.get("at")) + out
    return out


def _label(args: Args) -> str:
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
