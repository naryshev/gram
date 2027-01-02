#!/usr/bin/env bash
# Start an isolated Gram verification stack: Postgres data dir, API, Vite web.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "$SCRIPT_DIR/lib.sh"

INSTANCE="${GRAM_VERIFY_INSTANCE:-a}"
PGPORT="${GRAM_VERIFY_PGPORT:-55432}"
API_PORT="${GRAM_VERIFY_API_PORT:-3010}"
WEB_PORT="${GRAM_VERIFY_WEB_PORT:-5180}"
HOST_PORT="${GRAM_VERIFY_HOST_PORT:-5190}"
UNREG_PORT="${GRAM_VERIFY_UNREG_PORT:-5192}"
DB_NAME="${GRAM_VERIFY_DB:-gram_verify}"
PGUSER_NAME="${GRAM_VERIFY_PGUSER:-gram}"
PGPASSWORD_VALUE="${GRAM_VERIFY_PGPASSWORD:-gram}"

if [[ "$INSTANCE" != "a" ]]; then
  PGPORT="${GRAM_VERIFY_PGPORT:-55433}"
  API_PORT="${GRAM_VERIFY_API_PORT:-3011}"
  WEB_PORT="${GRAM_VERIFY_WEB_PORT:-5181}"
  HOST_PORT="${GRAM_VERIFY_HOST_PORT:-5191}"
  UNREG_PORT="${GRAM_VERIFY_UNREG_PORT:-5193}"
  DB_NAME="${GRAM_VERIFY_DB:-gram_verify_b}"
  RUN_ROOT="${GRAM_VERIFY_ROOT:-/tmp/gram-verify-b}"
  STATE_FILE="$RUN_ROOT/state.env"
fi

mkdir -p "$RUN_ROOT/logs" "$EVIDENCE_ROOT"
PGDATA="$RUN_ROOT/pgdata"

if [[ -f "$STATE_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$STATE_FILE"
  if pid_alive "${API_PID:-}" && pid_alive "${WEB_PID:-}"; then
    echo "Verification instance already running (api pid $API_PID, web pid $WEB_PID)."
    exit 0
  fi
fi

if [[ ! -f "$PGDATA/PG_VERSION" ]]; then
  "$PG_BIN/initdb" -D "$PGDATA" --auth-local=trust --auth-host=trust --username="$PGUSER_NAME" >/dev/null
fi

if ! "$PG_BIN/pg_ctl" -D "$PGDATA" status >/dev/null 2>&1; then
  "$PG_BIN/pg_ctl" -D "$PGDATA" -l "$RUN_ROOT/logs/postgres.log" -o "-p $PGPORT -k $RUN_ROOT" start
fi

for _ in $(seq 1 50); do
  if "$PG_BIN/pg_isready" -h 127.0.0.1 -p "$PGPORT" -U "$PGUSER_NAME" >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done
"$PG_BIN/pg_isready" -h 127.0.0.1 -p "$PGPORT" -U "$PGUSER_NAME"

"$PG_BIN/psql" -h 127.0.0.1 -p "$PGPORT" -U "$PGUSER_NAME" -d postgres -v ON_ERROR_STOP=1 <<SQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '$PGUSER_NAME') THEN
    CREATE ROLE $PGUSER_NAME LOGIN PASSWORD '$PGPASSWORD_VALUE' SUPERUSER;
  END IF;
END
\$\$;
SQL

# Recreate the isolated verify database so leftover devices from a previous
# browser run cannot consume the 5-device cap or strand MLS welcomes.
"$PG_BIN/psql" -h 127.0.0.1 -p "$PGPORT" -U "$PGUSER_NAME" -d postgres -v ON_ERROR_STOP=1 \
  -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$DB_NAME' AND pid <> pg_backend_pid();" \
  -c "DROP DATABASE IF EXISTS $DB_NAME;" \
  -c "CREATE DATABASE $DB_NAME OWNER $PGUSER_NAME;"

DATABASE_URL="postgres://${PGUSER_NAME}:${PGPASSWORD_VALUE}@127.0.0.1:${PGPORT}/${DB_NAME}"

(
  cd "$REPO_ROOT"
  NODE_ENV=development DATABASE_URL="$DATABASE_URL" pnpm --filter @gram/api migrate
)
if [[ -f "$REPO_ROOT/packages/embed/package.json" ]]; then
  (cd "$REPO_ROOT" && pnpm --filter @gram/protocol --filter @gram/embed build)
fi

# API must finish migrations on boot as well; wait until /healthz and a migrated table exist.
(
  cd "$REPO_ROOT"
  NODE_ENV=development \
  HOST=127.0.0.1 \
  PORT="$API_PORT" \
  DATABASE_URL="$DATABASE_URL" \
  JWT_SECRET="dev-only-change-me-to-a-long-random-secret" \
  CORS_ORIGINS="http://127.0.0.1:${WEB_PORT},http://localhost:${WEB_PORT}" \
  HCS_LIVE=0 \
  BLOB_STORE=memory \
  EXPLORE_INDEXER_ENABLED=false \
  GRAM_VERIFY=1 \
  NOTIFY_API_ENABLED="${NOTIFY_API_ENABLED:-1}" \
  MESSAGING_APPS_ENABLED="${MESSAGING_APPS_ENABLED:-1}" \
  CONVERSATION_CONTEXT_ENABLED="${CONVERSATION_CONTEXT_ENABLED:-1}" \
  GRAM_EMBED_DEV_ORIGINS="http://127.0.0.1:${HOST_PORT}" \
  LOG_LEVEL=info \
  pnpm --filter @gram/api exec tsx src/index.ts
) >"$RUN_ROOT/logs/api.log" 2>&1 &
API_PID=$!

for _ in $(seq 1 80); do
  if curl -fsS "http://127.0.0.1:${API_PORT}/healthz" >/dev/null 2>&1; then
    break
  fi
  if ! pid_alive "$API_PID"; then
    echo "API exited during startup. See $RUN_ROOT/logs/api.log" >&2
    exit 1
  fi
  sleep 0.25
done
curl -fsS "http://127.0.0.1:${API_PORT}/healthz" >/dev/null
curl -fsS "http://127.0.0.1:${API_PORT}/v1/verify/status" >/dev/null

(
  cd "$REPO_ROOT"
  VITE_GRAM_API_URL="http://127.0.0.1:${API_PORT}" \
  VITE_GRAM_VERIFY=1 \
  VITE_GRAM_EMBED_DEV_ORIGINS="http://127.0.0.1:${HOST_PORT}" \
  GRAM_EMBED_DEV_ORIGINS="http://127.0.0.1:${HOST_PORT}" \
  GRAM_EMBED_ORIGINS_API="http://127.0.0.1:${API_PORT}" \
  MESSAGING_APPS_ENABLED="${MESSAGING_APPS_ENABLED:-1}" \
  pnpm --filter @gram/web exec vite --host 127.0.0.1 --port "$WEB_PORT" --strictPort
) >"$RUN_ROOT/logs/web.log" 2>&1 &
WEB_PID=$!

for _ in $(seq 1 80); do
  if curl -fsS "http://127.0.0.1:${WEB_PORT}/" | grep -q "Gram"; then
    break
  fi
  if ! pid_alive "$WEB_PID"; then
    echo "Web exited during startup. See $RUN_ROOT/logs/web.log" >&2
    exit 1
  fi
  sleep 0.25
done
curl -fsS "http://127.0.0.1:${WEB_PORT}/" | grep -q "Gram"

HOST_ROOT="$SKILL_DIR/fixtures/demo-host"
WEB_ORIGIN="http://127.0.0.1:${WEB_PORT}"
(
  node "$SCRIPT_DIR/serve-host.mjs" "$HOST_ROOT" "$HOST_PORT" "$WEB_ORIGIN" "$REPO_ROOT"
) >"$RUN_ROOT/logs/demo-host.log" 2>&1 &
HOST_PID=$!
(
  node "$SCRIPT_DIR/serve-host.mjs" "$HOST_ROOT" "$UNREG_PORT" "$WEB_ORIGIN" "$REPO_ROOT"
) >"$RUN_ROOT/logs/unreg-host.log" 2>&1 &
UNREG_PID=$!

for _ in $(seq 1 40); do
  if curl -fsS "http://127.0.0.1:${HOST_PORT}/" | grep -q "Oak desk lamp"; then
    break
  fi
  if ! pid_alive "$HOST_PID"; then
    echo "Demo host exited during startup. See $RUN_ROOT/logs/demo-host.log" >&2
    exit 1
  fi
  sleep 0.1
done
curl -fsS "http://127.0.0.1:${HOST_PORT}/" | grep -q "Oak desk lamp"
curl -fsS "http://127.0.0.1:${UNREG_PORT}/" | grep -q "Oak desk lamp"

COMMIT="$(git -C "$REPO_ROOT" rev-parse HEAD)"
PG_PID="$("$PG_BIN/pg_ctl" -D "$PGDATA" status | sed -n 's/.*PID: \([0-9][0-9]*\).*/\1/p' | head -n1)"
PW_DIR="$RUN_ROOT/playwright"

# Record PIDs before the Playwright install so cleanup can tear down a partial launch.
cat >"$STATE_FILE" <<EOF
INSTANCE=$INSTANCE
RUN_ROOT=$RUN_ROOT
REPO_ROOT=$REPO_ROOT
SKILL_DIR=$SKILL_DIR
PGDATA=$PGDATA
PGPORT=$PGPORT
PG_PID=${PG_PID:-}
API_PORT=$API_PORT
WEB_PORT=$WEB_PORT
API_PID=$API_PID
WEB_PID=$WEB_PID
HOST_PORT=$HOST_PORT
UNREG_PORT=$UNREG_PORT
HOST_PID=$HOST_PID
UNREG_PID=$UNREG_PID
DB_NAME=$DB_NAME
DATABASE_URL=$DATABASE_URL
API_URL=http://127.0.0.1:$API_PORT
WEB_URL=http://127.0.0.1:$WEB_PORT
HOST_URL=http://127.0.0.1:$HOST_PORT
UNREG_URL=http://127.0.0.1:$UNREG_PORT
GRAM_EMBED_DEV_ORIGINS=http://127.0.0.1:$HOST_PORT
COMMIT=$COMMIT
EVIDENCE_ROOT=$EVIDENCE_ROOT
PW_DIR=$PW_DIR
EOF

PW_DIR="$RUN_ROOT/playwright"
if [[ ! -d "$PW_DIR/node_modules/playwright-core" ]]; then
  mkdir -p "$PW_DIR"
  npm install --prefix "$PW_DIR" --no-fund --no-audit playwright-core@1.49.1
fi

echo "Gram verify instance $INSTANCE is ready."
echo "  web  http://127.0.0.1:$WEB_PORT"
echo "  host http://127.0.0.1:$HOST_PORT"
echo "  unreg http://127.0.0.1:$UNREG_PORT"
echo "  api  http://127.0.0.1:$API_PORT"
echo "  db   $DATABASE_URL"
echo "  pids api=$API_PID web=$WEB_PID postgres=${PG_PID:-unknown}"
echo "  state $STATE_FILE"
