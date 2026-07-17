#!/usr/bin/env bash
# Keep the ChatGPT app shimmed. Opening ChatGPT normally (Dock/Spotlight) starts
# it without NODE_OPTIONS, so the Codex Micro shim never loads. This watcher
# detects an un-shimmed ChatGPT and relaunches it via launch-chatgpt.sh; once
# shimmed it is left alone. Runs continuously as a KeepAlive LaunchAgent, and
# covers both login start-up and mid-session reopens.
set -uo pipefail
cd "$(dirname "$0")/.."

SOCK="${CODEX_MICRO_SOCKET:-/tmp/codex-micro-vhid.sock}"
export CODEX_MICRO_SOCKET="$SOCK"
POLL="${CODEX_MICRO_WATCH_INTERVAL:-2}"

# The main ChatGPT process (helpers live under Frameworks, so this matches only
# the top-level app binary).
main_pid() {
  pgrep -f '/ChatGPT.app/Contents/MacOS/ChatGPT' | head -1
}

# A shimmed launch carries CODEX_MICRO_SOCKET in its environment (set by
# launch-chatgpt.sh); a normal launch does not.
is_shimmed() {
  ps eww "$1" 2>/dev/null | tr ' ' '\n' | grep -q '^CODEX_MICRO_SOCKET='
}

while true; do
  if [ -S "$SOCK" ]; then
    pid="$(main_pid)"
    if [ -n "$pid" ] && ! is_shimmed "$pid"; then
      echo "$(date '+%FT%T') ChatGPT running unshimmed (pid $pid) -> relaunching with shim"
      # Detach so a watcher restart never takes ChatGPT down with it.
      ( nohup bash ./shim/launch-chatgpt.sh >/dev/null 2>&1 & )
      sleep 15 # let the relaunch settle before checking again
    fi
  fi
  sleep "$POLL"
done
