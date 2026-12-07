#!/usr/bin/env bash
# Run the Waypoint web UI in the background.
# Usage: ./waypoint.sh {start|stop|restart|status|logs}
# Settings come from the environment, then from .env (see .env.example).
set -euo pipefail

cd "$(dirname "$0")"
RUN_DIR=.waypoint
PID_FILE="$RUN_DIR/waypoint.pid"
LOG_FILE="$RUN_DIR/waypoint.log"
ENTRY="$PWD/dist/index.js"

# Read .env as plain KEY=VALUE lines (never executed); variables already set win.
load_env() {
  [ -f .env ] || return 0
  local line key value
  while IFS= read -r line || [ -n "$line" ]; do
    [[ "$line" =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] || continue
    key="${BASH_REMATCH[1]}"
    value="${BASH_REMATCH[2]%$'\r'}"
    if [[ "$value" =~ ^\"(.*)\"$ || "$value" =~ ^\'(.*)\'$ ]]; then value="${BASH_REMATCH[1]}"; fi
    [ -n "${!key+x}" ] || export "$key=$value"
  done < .env
}

# The PID from the file, only if it is still our server (PIDs get reused).
running_pid() {
  local pid
  [ -f "$PID_FILE" ] || return 1
  pid="$(cat "$PID_FILE")"
  ps -p "$pid" -o command= 2>/dev/null | grep -qF "$ENTRY" || return 1
  echo "$pid"
}

start() {
  local pid url
  if pid="$(running_pid)"; then
    echo "Waypoint is already running (PID $pid)."
    return 0
  fi
  load_env
  # The MCP server talks over stdin/stdout, so a background process serves the web UI only.
  export WAYPOINT_MCP_ENABLED=false WAYPOINT_WEB_ENABLED=true

  [ -d node_modules ] || npm install
  npm run build --silent

  mkdir -p "$RUN_DIR"
  nohup node "$ENTRY" >>"$LOG_FILE" 2>&1 </dev/null &
  pid=$!
  echo "$pid" >"$PID_FILE"

  url="http://localhost:${WAYPOINT_WEB_PORT:-3000}"
  for _ in $(seq 1 50); do
    kill -0 "$pid" 2>/dev/null || break
    if curl -s -o /dev/null "$url/auth/login"; then
      # Another program may own the port, in which case our process is about to exit.
      sleep 0.3
      kill -0 "$pid" 2>/dev/null || break
      echo "Waypoint started (PID $pid): $url"
      echo "Agents: $([ "${WAYPOINT_AGENTS_ENABLED:-}" = true ] && echo enabled || echo 'disabled (set WAYPOINT_AGENTS_ENABLED=true)')"
      return 0
    fi
    sleep 0.2
  done

  kill "$pid" 2>/dev/null || true
  rm -f "$PID_FILE"
  echo "Waypoint did not start. Last log lines:" >&2
  tail -n 20 "$LOG_FILE" >&2
  return 1
}

stop() {
  local pid
  if ! pid="$(running_pid)"; then
    rm -f "$PID_FILE"
    echo "Waypoint is not running."
    return 0
  fi
  kill "$pid"
  for _ in $(seq 1 50); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.2
  done
  kill -0 "$pid" 2>/dev/null && kill -9 "$pid"
  rm -f "$PID_FILE"
  echo "Waypoint stopped."
}

case "${1:-}" in
  start) start ;;
  stop) stop ;;
  restart) stop; start ;;
  status)
    if pid="$(running_pid)"; then echo "Waypoint is running (PID $pid)."; else echo "Waypoint is not running."; exit 1; fi
    ;;
  logs) tail -n 50 -f "$LOG_FILE" ;;
  *) echo "Usage: $0 {start|stop|restart|status|logs}" >&2; exit 2 ;;
esac
