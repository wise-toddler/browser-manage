#!/usr/bin/env python3
"""MCP Server for browser tab management: lists and dispatches tools registered under tools/."""

import asyncio
import sys
import threading
import traceback
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import jsonschema
from mcp.server import Server
from mcp.server.stdio import stdio_server
from mcp.types import CallToolResult, ListToolsResult, Tool

# Import order = order tools are listed to clients
import tools.tabs  # noqa: F401
import tools.profiles  # noqa: F401
import tools.learning  # noqa: F401
import tools.report  # noqa: F401
import tools.script  # noqa: F401
import tools.page  # noqa: F401
import tools.download  # noqa: F401
import tools.capture  # noqa: F401
import tools.actions  # noqa: F401
import tools.debug  # noqa: F401
import tools.batch  # noqa: F401
import tools.record  # noqa: F401
import tools.sheets  # noqa: F401
from tools import REGISTRY, Args, Content, Failed, dispatch, fail, prepare, text, unknown_tool_error
# Re-exported for ad-hoc scripts that `import server` (bm.py and the tests only need call_tool / list_tools)
from ipc import send_extension_command, get_active_profiles  # noqa: F401
from analysis import categorize_tabs, check_pr_status, predict_dispose_probability, extract_features_server_side  # noqa: F401

# On a hung extension a tool call holds its thread for its IPC timeout plus ipc.AFTER_TIMEOUT_S (at most about 3 min). Calls
# get their own pool, so a burst of them can't take the threads of asyncio's default executor, and past TOOL_WORKERS running
# plus TOOL_QUEUE waiting a call is refused at once (retryable) instead of queueing behind calls that may each take minutes.
# One client drives one server, so 16 at once is far past normal use (browser_batch is one call)
TOOL_WORKERS = 16
TOOL_QUEUE = 16
_POOL = ThreadPoolExecutor(max_workers=TOOL_WORKERS, thread_name_prefix="tool")
_SLOTS = threading.BoundedSemaphore(TOOL_WORKERS + TOOL_QUEUE)


async def list_tools() -> list[Tool]:
    """Every listed tool, in registration order (hidden ones stay callable)."""
    return [entry.tool for entry in REGISTRY.values() if not entry.hidden]


async def call_tool(name: str, arguments: Args) -> Content:
    """Run a tool by name on a worker thread; content list (bm.py, tests and ad-hoc scripts call this directly)."""
    # Handlers block on extension IPC (minutes on a hung extension): each call gets its own thread (from _POOL) and event loop,
    # so other calls and tools/list are still served meanwhile. A cancelled call only stops waiting: its thread runs to the end
    if not _SLOTS.acquire(blocking=False):
        return fail(f"Error: {TOOL_WORKERS + TOOL_QUEUE} tool calls are already running or waiting (likely stuck on an unresponsive "
                    "browser); retry in a minute", {"retryable": True})
    future = _POOL.submit(lambda: asyncio.run(dispatch(name, arguments)))
    # A done callback also runs for a call cancelled before its thread started, so the slot always comes back
    future.add_done_callback(lambda _: _SLOTS.release())
    return await asyncio.wrap_future(future)


async def _on_list_tools(ctx: Any, params: Any) -> ListToolsResult:
    """MCP tools/list handler."""
    return ListToolsResult(tools=await list_tools())


async def _on_call_tool(ctx: Any, params: Any) -> CallToolResult:
    """MCP tools/call handler: failed calls, unknown tools and arguments, schema errors and exceptions become error results."""
    entry = REGISTRY.get(params.name)
    if not entry:
        return CallToolResult(content=[text(unknown_tool_error(params.name))], is_error=True)
    try:
        # Unknown arguments are refused and shell-typed values coerced (5551234 for a string, "12" for an integer) before the schema check
        arguments, err = prepare(params.name, params.arguments or {})
        if err:
            return CallToolResult(content=[text(err)], is_error=True)
        jsonschema.validate(instance=arguments, schema=entry.tool.input_schema)
        content = await call_tool(params.name, arguments)
        # A tool that failed (an extension error, a refused argument) is an error result, its flags in the content
        return CallToolResult(content=list(content), is_error=isinstance(content, Failed))
    except jsonschema.ValidationError as e:
        return CallToolResult(content=[text(f"Input validation error: {e.message}")], is_error=True)
    except Exception as e:
        # The traceback goes to stderr, which a stdio server is free to use (stdout carries the protocol)
        traceback.print_exc(file=sys.stderr)
        return CallToolResult(content=[text(f"Error: {type(e).__name__}: {e}")], is_error=True)


server = Server("browser-tabs", on_list_tools=_on_list_tools, on_call_tool=_on_call_tool)


async def serve() -> None:
    """Serve MCP over stdio until the client closes stdin."""
    async with stdio_server() as (read_stream, write_stream):
        await server.run(read_stream, write_stream, server.create_initialization_options())


def main() -> None:
    """Entry point for `python3 server.py` and the browser-tabs-mcp console script (pyproject points here)."""
    asyncio.run(serve())


if __name__ == "__main__":
    main()
