#!/usr/bin/env bash
# Tear down only the processes this verification run started. Evidence stays put.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "$SCRIPT_DIR/lib.sh"

if [[ ! -f "$STATE_FILE" ]]; then
  echo "Nothing to clean up at $STATE_FILE"
  exit 0
fi
load_state

stop_pid() {
  local pid="${1:-}"
  local label="$2"
  if pid_alive "$pid"; then
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 20); do
      pid_alive "$pid" || break
      sleep 0.1
    done
    if pid_alive "$pid"; then
      kill -9 "$pid" 2>/dev/null || true
    fi
    echo "stopped $label pid $pid"
  fi
}

# pnpm/tsx/vite spawn children; stop the recorded parent and its children only.
stop_tree() {
  local pid="${1:-}"
  local label="$2"
  if [[ -z "$pid" ]]; then
    return
  fi
  local children
  children="$(ps -o pid= --ppid "$pid" 2>/dev/null || true)"
  for child in $children; do
    stop_tree "$child" "$label-child"
  done
  stop_pid "$pid" "$label"
}

stop_tree "${WEB_PID:-}" "web"
stop_tree "${API_PID:-}" "api"
stop_tree "${HOST_PID:-}" "demo-host"
stop_tree "${UNREG_PID:-}" "unreg-host"

if [[ -n "${PGDATA:-}" ]] && "$PG_BIN/pg_ctl" -D "$PGDATA" status >/dev/null 2>&1; then
  "$PG_BIN/pg_ctl" -D "$PGDATA" stop -m fast
  echo "stopped postgres data dir $PGDATA"
fi

rm -f "$STATE_FILE"
echo "Cleanup finished. Evidence remains under $EVIDENCE_ROOT"
