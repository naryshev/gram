#!/usr/bin/env bash
# Download the pinned TLC jar, check the payment source still matches the
# model, then model-check the good spec and every mutant.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../../.." && pwd)"
SKILL="$ROOT/.cursor/skills/verify-gram-payments-formal"
CACHE="$SKILL/.cache"
JAR="$CACHE/tla2tools.jar"
VERSION="v1.8.0"
SHA256="31fe0a81bb10c68f42b1a3fbfb9b3134122e866bfe6191869291b4d41a55191c"
URL="https://github.com/tlaplus/tlaplus/releases/download/${VERSION}/tla2tools.jar"

mkdir -p "$CACHE"
if [[ ! -f "$JAR" ]]; then
  curl -fsSL -o "$JAR" "$URL"
fi
echo "${SHA256}  ${JAR}" | sha256sum -c -

if ! command -v java >/dev/null 2>&1; then
  echo "java is required to run TLC ${VERSION}" >&2
  exit 1
fi

node "$SKILL/scripts/check-source.mjs"

run_tlc() {
  local config="$1"
  local work
  work="$(mktemp -d)"
  cp "$SKILL/model/HbarPayment.tla" "$work/"
  (
    cd "$work"
    java -XX:+UseParallelGC -jar "$JAR" -deadlock -workers 2 -config "$config" HbarPayment.tla
  )
  local status=$?
  rm -rf "$work"
  return "$status"
}

echo "=== good model ==="
if ! run_tlc "$SKILL/model/HbarPayment.cfg"; then
  echo "GOOD MODEL FAILED: a payment property does not hold. Read the TLC trace with /statechart." >&2
  exit 1
fi

expect_fail() {
  local name="$1"
  local invariant="$2"
  echo "=== mutant ${name} (must fail ${invariant}) ==="
  local log
  log="$(mktemp)"
  if run_tlc "$SKILL/mutants/${name}.cfg" >"$log" 2>&1; then
    echo "MUTANT ${name} DID NOT FAIL. The check can no longer catch this break." >&2
    cat "$log" >&2
    rm -f "$log"
    exit 1
  fi
  if ! grep -q "Invariant ${invariant} is violated" "$log"; then
    echo "MUTANT ${name} failed, but not on ${invariant}." >&2
    cat "$log" >&2
    rm -f "$log"
    exit 1
  fi
  echo "mutant ${name} failed ${invariant} as required"
  rm -f "$log"
}

expect_fail promptBeforePersist PersistedTxIdBeforePrompt
expect_fail resendAutoSubmit ResendRequiresConfirm
expect_fail confirmWithoutMirror ConfirmedOnlyIfMirrorSuccess
expect_fail noLock ChargeOnce
expect_fail skipIdempotentMark NoDoubleMarkPaid

echo "PAYMENT FORMAL CHECK PASSED"
