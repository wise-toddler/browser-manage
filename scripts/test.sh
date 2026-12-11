#!/bin/bash
# Run every check: lint, browserless node tests, headless-Chrome tests, Python tests. Usage: scripts/test.sh [lint|js|chrome|py]
set -euo pipefail
cd "$(dirname "$0")/.."
what="${1:-all}"
run() { echo "== $*"; "$@"; }

if [[ $what == all || $what == lint ]]; then
  run uvx ruff check mcp-server native-host
  # Settings and file list in mypy.ini at the repo root
  run uvx mypy
  for f in extension/src/*.js extension/preview.js extension/*.test.mjs extension/*.test.js; do node --check "$f"; done
fi
if [[ $what == all || $what == js ]]; then
  for t in extension/*.test.mjs extension/*.test.js; do
    case "$t" in *page.test.mjs|*capture.test.mjs) continue ;; esac
    run timeout 60 node "$t"
  done
fi
if [[ $what == all || $what == chrome ]]; then
  # Real headless Chrome (CHROME=/path overrides); each test cleans up its own Chrome and temp profile
  run timeout 120 node extension/page.test.mjs
  run timeout 180 node extension/capture.test.mjs
fi
if [[ $what == all || $what == py ]]; then
  # TAB_MANAGER_DIR keeps the tests away from the live hosts' sockets and registry
  export TAB_MANAGER_DIR="${TAB_MANAGER_DIR:-$(mktemp -d)}"
  for t in mcp-server/tests/test_*.py; do (cd mcp-server && run timeout 300 uv run python3 "tests/$(basename "$t")"); done
fi
echo "== all checks passed ($what)"
