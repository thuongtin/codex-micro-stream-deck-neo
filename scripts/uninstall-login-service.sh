#!/usr/bin/env bash
# Remove the Codex Micro login LaunchAgents installed by install-login-service.sh.
set -euo pipefail

AGENTS="$HOME/Library/LaunchAgents"
DOMAIN="gui/$(id -u)"

for label in com.codexmicro.bridge com.codexmicro.watcher com.codexmicro.chatgpt; do
  launchctl bootout "$DOMAIN/$label" >/dev/null 2>&1 || true
  rm -f "$AGENTS/$label.plist"
  echo "Removed $label"
done

echo "Done. The bridge is stopped; ChatGPT keeps running until you quit it."
