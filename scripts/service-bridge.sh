#!/usr/bin/env bash
# LaunchAgent entry point for the Codex Micro bridge (shim mode).
#
# Frees the Stream Deck HID (the Elgato app claims it exclusively), then runs the
# bridge in the foreground so launchd supervises it. Restarted on crash by the
# agent's KeepAlive; the in-app shim reconnects on its own, so a bridge restart
# does not disturb ChatGPT.
set -euo pipefail
cd "$(dirname "$0")/.."

NODE="${CODEX_MICRO_NODE:-$(command -v node || echo /opt/homebrew/bin/node)}"
SOCK="${CODEX_MICRO_SOCKET:-/tmp/codex-micro-vhid.sock}"

# Release the NEO HID: quit the Elgato Stream Deck app if it is running.
osascript -e 'quit app "Elgato Stream Deck"' >/dev/null 2>&1 || true
pkill -f "/Elgato Stream Deck.app/" >/dev/null 2>&1 || true

exec "$NODE" bin/codex-micro-emulator.js --mode shim --socket "$SOCK"
