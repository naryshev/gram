#!/usr/bin/env bash
# Read-only check that the verification instance is worth driving.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "$SCRIPT_DIR/lib.sh"
load_state

fail() {
  echo "DOCTOR FAIL: $*" >&2
  exit 1
}

pid_alive "$API_PID" || fail "API pid $API_PID is not running"
pid_alive "$WEB_PID" || fail "web pid $WEB_PID is not running"
if [[ -n "${PG_PID:-}" ]]; then
  pid_alive "$PG_PID" || fail "Postgres pid $PG_PID is not running"
fi

HEAD="$(git -C "$REPO_ROOT" rev-parse HEAD)"
[[ "$HEAD" == "$COMMIT" ]] || fail "repo HEAD $HEAD does not match launch commit $COMMIT"

api_owner="$(port_owner_pid "$API_PORT")"
web_owner="$(port_owner_pid "$WEB_PORT")"
pg_owner="$(port_owner_pid "$PGPORT")"
[[ "$api_owner" == "$API_PID" || -n "$api_owner" ]] || fail "API port $API_PORT is not owned by a live process"
[[ -n "$web_owner" ]] || fail "web port $WEB_PORT has no owner"
[[ -n "$pg_owner" ]] || fail "Postgres port $PGPORT has no owner"

is_descendant() {
  local child="$1"
  local ancestor="$2"
  local current="$child"
  local hops=0
  while [[ -n "$current" && "$current" != "0" && "$current" != "1" && "$hops" -lt 20 ]]; do
    if [[ "$current" == "$ancestor" ]]; then
      return 0
    fi
    current="$(ps -o ppid= -p "$current" | tr -d ' ')"
    hops=$((hops + 1))
  done
  return 1
}

# Confirm the listeners belong to this run, not a stranger on the same port.
if [[ -n "$api_owner" ]] && ! is_descendant "$api_owner" "$API_PID"; then
  fail "API port $API_PORT is owned by pid $api_owner, not launch pid $API_PID"
fi
if [[ -n "$web_owner" ]] && ! is_descendant "$web_owner" "$WEB_PID"; then
  fail "web port $WEB_PORT is owned by pid $web_owner, not launch pid $WEB_PID"
fi

curl -fsS "$API_URL/healthz" | grep -q '"ok":true' || fail "API /healthz is not ready"
curl -fsS "$API_URL/v1/verify/status" | grep -q '"ok":true' || fail "verify fixture is not enabled"
curl -fsS "$WEB_URL/" | grep -q "Gram" || fail "web app did not return the Gram document"
if [[ -n "${HOST_URL:-}" ]]; then
  pid_alive "${HOST_PID:-}" || fail "demo host pid ${HOST_PID:-} is not running"
  curl -fsS "$HOST_URL/" | grep -q "Oak desk lamp" || fail "demo host did not return the listing page"
fi
if [[ -n "${UNREG_URL:-}" ]]; then
  pid_alive "${UNREG_PID:-}" || fail "unregistered host pid ${UNREG_PID:-} is not running"
  curl -fsS "$UNREG_URL/" | grep -q "Oak desk lamp" || fail "unregistered host did not return the listing page"
fi
if [[ -n "${GRAM_EMBED_DEV_ORIGINS:-}" ]]; then
  [[ "$GRAM_EMBED_DEV_ORIGINS" == "$HOST_URL" ]] || fail "GRAM_EMBED_DEV_ORIGINS must be the demo host origin only"
  [[ "$GRAM_EMBED_DEV_ORIGINS" != *"$UNREG_URL"* ]] || fail "GRAM_EMBED_DEV_ORIGINS must not include the unregistered host"
fi

migrated="$("$PG_BIN/psql" "$DATABASE_URL" -tAc "SELECT count(*) FROM schema_migrations")"
[[ "$migrated" -ge 20 ]] || fail "database is not migrated (schema_migrations=$migrated)"
latest="$("$PG_BIN/psql" "$DATABASE_URL" -tAc "SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1")"
expected_latest="$(ls "$REPO_ROOT/apps/api/migrations/"*.sql | xargs -n1 basename | sort | tail -n1)"
[[ "$latest" == "$expected_latest" ]] || fail "latest migration is $latest (expected $expected_latest)"

if [[ -f "$RUN_ROOT/seed.json" ]]; then
  alice="$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).alice.accountId)" "$RUN_ROOT/seed.json")"
  curl -fsS "$API_URL/v1/verify/accounts/$alice" | grep -q "$alice" || fail "seeded session key for $alice is missing"
  echo "session fixture: seeded keys present for $alice"
else
  echo "session fixture: seed.json not created yet (run seed-session.sh before driving signed-in flows)"
fi

echo "DOCTOR OK"
echo "  commit $COMMIT"
echo "  api $API_URL pid $API_PID port-owner ${api_owner:-unknown}"
echo "  web $WEB_URL pid $WEB_PID port-owner ${web_owner:-unknown}"
if [[ -n "${HOST_URL:-}" ]]; then
  echo "  host $HOST_URL pid ${HOST_PID:-unknown}"
  echo "  unreg $UNREG_URL pid ${UNREG_PID:-unknown}"
  echo "  GRAM_EMBED_DEV_ORIGINS ${GRAM_EMBED_DEV_ORIGINS:-unset}"
fi
echo "  db  $DATABASE_URL migrated=$migrated latest=$latest"
