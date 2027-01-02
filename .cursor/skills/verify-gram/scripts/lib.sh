#!/usr/bin/env bash
# Shared paths and helpers for Gram verification. Sourced by the other scripts.

set -euo pipefail

SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$SKILL_DIR/../../.." && pwd)"
RUN_ROOT="${GRAM_VERIFY_ROOT:-/tmp/gram-verify}"
STATE_FILE="$RUN_ROOT/state.env"
EVIDENCE_ROOT="${GRAM_VERIFY_EVIDENCE:-$SKILL_DIR/evidence}"

PG_BIN="${PG_BIN:-}"
if [[ -z "$PG_BIN" ]]; then
  if command -v initdb >/dev/null 2>&1; then
    PG_BIN="$(dirname "$(command -v initdb)")"
  elif [[ -x /usr/lib/postgresql/16/bin/initdb ]]; then
    PG_BIN=/usr/lib/postgresql/16/bin
  else
    echo "PostgreSQL binaries (initdb/pg_ctl/psql) were not found" >&2
    exit 1
  fi
fi

load_state() {
  if [[ ! -f "$STATE_FILE" ]]; then
    echo "No verification instance at $STATE_FILE. Run launch.sh first." >&2
    exit 1
  fi
  # shellcheck disable=SC1090
  source "$STATE_FILE"
}

port_owner_pid() {
  local port="$1"
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null | head -n1
    return
  fi
  if command -v ss >/dev/null 2>&1; then
    ss -lntp 2>/dev/null | awk -v p=":$port" '$4 ~ p { print }' | sed -n 's/.*pid=\([0-9][0-9]*\).*/\1/p' | head -n1
    return
  fi
  fuser "${port}/tcp" 2>/dev/null | awk '{ print $1 }'
}

pid_alive() {
  local pid="${1:-}"
  [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null
}
