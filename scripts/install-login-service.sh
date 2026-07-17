#!/usr/bin/env bash
# Install the Codex Micro emulator as login LaunchAgents (macOS), so it starts
# hands-free at login:
#   com.codexmicro.bridge   - the supervised bridge (frees the HID, shim mode)
#   com.codexmicro.watcher  - keeps ChatGPT shimmed, even on a normal open
#
#   ./scripts/install-login-service.sh          # install + start now
#
# Undo with ./scripts/uninstall-login-service.sh.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
NODE="$(command -v node || echo /opt/homebrew/bin/node)"
SOCK="/tmp/codex-micro-vhid.sock"
AGENTS="$HOME/Library/LaunchAgents"
UID_NUM="$(id -u)"
DOMAIN="gui/$UID_NUM"

BRIDGE_LABEL="com.codexmicro.bridge"
WATCHER_LABEL="com.codexmicro.watcher"
LEGACY_CHATGPT_LABEL="com.codexmicro.chatgpt" # replaced by the watcher

mkdir -p "$AGENTS"

# --- Agent: the bridge (supervised, restart on crash only) ------------------
cat > "$AGENTS/$BRIDGE_LABEL.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$BRIDGE_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$REPO/scripts/service-bridge.sh</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>CODEX_MICRO_NODE</key><string>$NODE</string>
    <key>CODEX_MICRO_SOCKET</key><string>$SOCK</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>$REPO/bridge.log</string>
  <key>StandardErrorPath</key><string>$REPO/bridge.log</string>
</dict>
</plist>
PLIST

# --- Agent: the watcher (keeps ChatGPT shimmed, restart on crash) ------------
cat > "$AGENTS/$WATCHER_LABEL.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$WATCHER_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$REPO/scripts/service-watcher.sh</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>CODEX_MICRO_SOCKET</key><string>$SOCK</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>$REPO/watcher.log</string>
  <key>StandardErrorPath</key><string>$REPO/watcher.log</string>
</dict>
</plist>
PLIST

# Drop the legacy one-shot ChatGPT agent if a previous install left it behind.
launchctl bootout "$DOMAIN/$LEGACY_CHATGPT_LABEL" >/dev/null 2>&1 || true
rm -f "$AGENTS/$LEGACY_CHATGPT_LABEL.plist"

# (Re)load both agents. bootout first for idempotency, then bootstrap.
for label in "$BRIDGE_LABEL" "$WATCHER_LABEL"; do
  launchctl bootout "$DOMAIN/$label" >/dev/null 2>&1 || true
  launchctl bootstrap "$DOMAIN" "$AGENTS/$label.plist"
  launchctl enable "$DOMAIN/$label"
done

echo "Installed and started:"
echo "  $AGENTS/$BRIDGE_LABEL.plist   (bridge, node: $NODE)"
echo "  $AGENTS/$WATCHER_LABEL.plist  (keeps ChatGPT shimmed on any open)"
echo "  socket: $SOCK"
echo "  logs  : $REPO/bridge.log, $REPO/watcher.log"
echo
echo "Tip: remove the Elgato Stream Deck app from Login Items so it does not"
echo "     re-grab the NEO after login."
