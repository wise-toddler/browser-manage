"""The tool registry: each module registers its tools with @tool; server.py lists them and dispatch() runs them."""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from mcp.types import Tool

from tools.results import Args, Content

# A tool handler: args -> content list (a Failed list when the call failed)
Handler = Callable[[Args], Awaitable[Content]]


@dataclass
class Entry:
    tool: Tool
    handler: Handler
    # Left out of tools/list (and the README's table) but still callable, so old scripts keep working
    hidden: bool = False
    # tab_id is in the schema's `required`: dispatch() refuses a call without an integer one before the handler runs
    needs_tab: bool = False


# Insertion order = order tools are listed to clients
REGISTRY: dict[str, Entry] = {}


def tool(name: str, description: str, input_schema: dict[str, Any], hidden: bool = False) -> Callable[[Handler], Handler]:
    """Register an async handler(args) -> list[content] under `name` (hidden: callable, not listed)."""
    def register(fn: Handler) -> Handler:
        REGISTRY[name] = Entry(Tool(name=name, description=description, input_schema=input_schema), fn, hidden,
                               needs_tab="tab_id" in input_schema.get("required", []))
        return fn
    return register


def listed() -> list[str]:
    """Names of the tools tools/list shows (not the hidden ones), in registration order."""
    return [n for n, e in REGISTRY.items() if not e.hidden]
