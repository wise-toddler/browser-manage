#!/usr/bin/env python3
"""MCP Server for browser tab management: lists and dispatches tools registered under tools/."""

import asyncio
import sys
import traceback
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
from tools import REGISTRY, Failed, dispatch, prepare, text, unknown_tool_error
# Re-exported for ad-hoc scripts that `import server` (bm.py and the tests only need call_tool / list_tools)
from ipc import send_extension_command, get_active_profiles  # noqa: F401
from analysis import categorize_tabs, check_pr_status, predict_dispose_probability, extract_features_server_side  # noqa: F401


async def list_tools() -> list[Tool]:
    """Every listed tool, in registration order (hidden ones stay callable)."""
    return [entry.tool for entry in REGISTRY.values() if not entry.hidden]


async def call_tool(name: str, arguments: dict) -> list:
    """Run a tool by name on a worker thread; content list (bm.py, tests and ad-hoc scripts call this directly)."""
    # Handlers block on extension IPC (up to a minute on a stuck tab): each call gets its own thread and event loop,
    # so other calls and tools/list are still served meanwhile. A cancelled call only stops waiting: its thread runs to the end
    return await asyncio.to_thread(lambda: asyncio.run(dispatch(name, arguments)))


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
