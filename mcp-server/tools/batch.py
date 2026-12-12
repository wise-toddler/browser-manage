"""Run several browser tools in one call: sequential, stops at the first error by default."""

import sys
import traceback

import jsonschema

from tools.args import prepare, unknown_tool_error
from tools.dispatch import dispatch
from tools.registry import REGISTRY, tool
from tools.results import Args, Content, Failed, fail, text
from tools.schemas import schema

MAX_STEPS = 50


async def run_step(name: str, args: Args) -> Content:
    """One step, checked and coerced like a direct call; a bad arg or an exception becomes an 'Error: ...' result, not a lost batch."""
    try:
        args, err = prepare(name, args)
        if err:
            return fail(err)
        jsonschema.validate(instance=args, schema=REGISTRY[name].tool.input_schema)
        return await dispatch(name, args)
    except jsonschema.ValidationError as e:
        return fail(f"Error: input validation error: {e.message}")
    except Exception as e:
        traceback.print_exc(file=sys.stderr)
        return fail(f"Error: {type(e).__name__}: {e}")


@tool("browser_batch", f"Run up to {MAX_STEPS} browser tools in one round trip, in order: "
      f"each action is {{tool, args}} with the same args you'd pass that tool directly. "
      "Outputs (screenshots included) come back labelled by step. Stops at the first failing step unless "
      "stop_on_error=false. A top-level profile applies to every step that doesn't set its own.", schema({
    "actions": {"type": "array", "description": "Steps to run, e.g. [{\"tool\": \"browser_action\", \"args\": {\"tab_id\": 1, \"action\": \"click\", \"selector\": \"#go\"}}]",
                "items": {"type": "object", "properties": {"tool": {"type": "string"}, "args": {"type": "object"}}, "required": ["tool"]}},
    "stop_on_error": {"type": "boolean", "default": True},
}, ["actions"]), hidden=True)
async def browser_batch(args: Args) -> Content:
    steps = args.get("actions")
    if not isinstance(steps, list) or not steps:
        return fail("Error: actions must be a non-empty list of {tool, args}")
    if len(steps) > MAX_STEPS:
        return fail(f"Error: at most {MAX_STEPS} steps per batch, got {len(steps)}")
    profile, stop = args.get("profile"), args.get("stop_on_error", True)
    out: Content = []
    failed: list[str] = []
    for i, step in enumerate(steps):
        name = (step or {}).get("tool") if isinstance(step, dict) else None
        step_args = dict((step or {}).get("args") or {}) if isinstance(step, dict) else {}
        result: Content
        if name == "browser_batch":
            result = fail("Error: browser_batch cannot be nested")
        elif name not in REGISTRY:
            result = fail(unknown_tool_error(str(name)))
        else:
            if profile and "profile" not in step_args and "profile" in REGISTRY[name].tool.input_schema.get("properties", {}):
                step_args["profile"] = profile
            result = await run_step(name, step_args)
        # The step's own verdict (a Failed result), not its text: a failed auto-screenshot after a successful action
        # isn't a failed step, a failed screenshot step is
        bad = isinstance(result, Failed)
        out.append(text(f"[{i}] {name}{' FAILED' if bad else ''}"))
        out.extend(result)
        if bad:
            failed.append(f"[{i}] {name}")
            if stop:
                left = len(steps) - i - 1
                out.append(text(f"Stopped at step {i}; {left} step(s) not run (stop_on_error=true)"))
                break
    return Failed([text(f"Error: {len(failed)} of {len(steps)} step(s) failed: {', '.join(failed)}")] + out) if failed else out
