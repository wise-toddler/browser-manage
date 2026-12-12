"""Run a registered tool: server.py and the tools that compose others (browser_batch, open_tabs) call dispatch()."""

from tools.args import unknown_tool_error
from tools.handles import resolve_handles
from tools.registry import REGISTRY
from tools.results import Args, Content, Failed, fail, tab_id_error


async def dispatch(name: str, arguments: Args) -> Content:
    """Run a registered tool, its tab handle names resolved and a required tab_id checked first (also used by tools that compose others)."""
    entry = REGISTRY.get(name)
    if not entry:
        return fail(unknown_tool_error(name))
    args = resolve_handles(arguments or {})
    if isinstance(args, Failed):
        return args
    # Checked once here for every tool that requires tab_id, so its handler can index args["tab_id"]
    if entry.needs_tab and (err := tab_id_error(args)):
        return fail(err)
    return await entry.handler(args)
