#!/usr/bin/env bash
# Create two synthetic verification wallets and register their public keys
# on the development fake relay. Does not use HashPack or mainnet.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "$SCRIPT_DIR/lib.sh"
load_state

SEED_FILE="$RUN_ROOT/seed.json"
node "$SCRIPT_DIR/seed-session.mjs" "$API_URL" "$SEED_FILE"
echo "Seeded verify wallets at $SEED_FILE"
