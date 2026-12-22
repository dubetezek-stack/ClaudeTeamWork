#!/usr/bin/env bash
set -euo pipefail

# Enrich PATH for Homebrew (Apple Silicon & Intel), nvm, Volta, fnm, and Claude CLI
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.claude/local:$HOME/.volta/bin:$PATH"
if [ -d "$HOME/.nvm/versions/node" ]; then
  LATEST_NVM_NODE="$(ls -1d "$HOME/.nvm/versions/node/"* 2>/dev/null | sort -V | tail -n 1 || true)"
  if [ -n "$LATEST_NVM_NODE" ] && [ -d "$LATEST_NVM_NODE/bin" ]; then
    export PATH="$LATEST_NVM_NODE/bin:$PATH"
  fi
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "[claude-teamwork] Error: Node.js (v18+) was not found on your Mac."
  echo "Install Node.js first via Homebrew ('brew install node') or https://nodejs.org/"
  exit 1
fi

# Build automatically if running from unbuilt source checkout
if [ ! -f "$SCRIPT_DIR/dist/server.cjs" ] || [ ! -f "$SCRIPT_DIR/dist/app.html" ]; then
  if [ -f "$SCRIPT_DIR/package.json" ]; then
    echo "[claude-teamwork] Prebuilt dist/ not found; installing dependencies and building..."
    (cd "$SCRIPT_DIR" && npm install && npm run build)
  else
    echo "[claude-teamwork] Error: dist/server.cjs or dist/app.html is missing."
    exit 1
  fi
fi

node "$SCRIPT_DIR/install.mjs" "$@"

if ! command -v claude >/dev/null 2>&1; then
  echo ""
  echo "[Tip] Claude Code CLI ('claude') was not detected on PATH yet."
  echo "      Install it on macOS with:"
  echo "        curl -fsSL https://claude.ai/install.sh | bash"
  echo "      Then run 'claude' once in Terminal to sign in with your Claude subscription."
fi
