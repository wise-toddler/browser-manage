"""Run a registered tool: server.py and the tools that compose others (browser_batch, open_tabs) call dispatch()."""

from tools.args import unknown_tool_error
from tools.handles import resolve_handles
from tools.registry import REGISTRY
from tools.results import Args, Content, Failed, fail


async def dispatch(name: str, arguments: Args) -> Content:
    """Run a registered tool, its tab handle names resolved first (also used by tools that compose others)."""
    entry = REGISTRY.get(name)
    if not entry:
        return fail(unknown_tool_error(name))
    args = resolve_handles(arguments or {})
    return args if isinstance(args, Failed) else await entry.handler(args)
