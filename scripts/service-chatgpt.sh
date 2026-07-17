#!/usr/bin/env bash
# LaunchAgent entry point that relaunches ChatGPT with the Codex Micro shim once
# the bridge is listening. One-shot at login (the agent's KeepAlive is false), so
# quitting ChatGPT later does not trigger a relaunch.
set -euo pipefail
cd "$(dirname "$0")/.."

SOCK="${CODEX_MICRO_SOCKET:-/tmp/codex-micro-vhid.sock}"
export CODEX_MICRO_SOCKET="$SOCK"

# Wait (up to ~30s) for the bridge socket so the shim connects on first try.
for _ in $(seq 1 60); do
  [ -S "$SOCK" ] && break
  sleep 0.5
done

exec ./shim/launch-chatgpt.sh
