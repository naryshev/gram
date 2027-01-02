import { parseBindingText } from "@gram/protocol";

/** Maximum lifetime of a persisted unsigned/unregistered device bind across reloads (300s server TTL). */
export const PENDING_BIND_TTL_MS = 300_000;

const STORAGE_PREFIX = "gram-pending-bind:v1:";

export interface PersistedPendingBind {
  version: 1;
  accountId: string;
  deviceId: string;
  devicePk: string;
  nonce: string;
  template: string;
  inboxTopic: string;
  dirTopic: string;
  keyType: "ed25519" | "ecdsa";
  createdAtMs: number;
  expiresAtMs: number;
  /** Populated once the wallet returns a signature, so a reload before /register finishes without re-signing. */
  sig?: string;
  replaceRevokeEnvelope?: string;
  resetRequiresRevocation?: boolean;
}

function pendingBindKey(accountId: string, deviceId: string): string {
  return `${STORAGE_PREFIX}${accountId}:${deviceId}`;
}

export function clearPendingBind(accountId: string, deviceId: string): void {
  try {
    localStorage.removeItem(pendingBindKey(accountId, deviceId));
  } catch {
    // Ignore storage errors (private mode / quota).
  }
}

export function writePendingBind(record: PersistedPendingBind): void {
  try {
    localStorage.setItem(pendingBindKey(record.accountId, record.deviceId), JSON.stringify(record));
  } catch {
    // Ignore storage errors; in-memory state still guards the current tab.
  }
}

/**
 * Read and strictly validate a persisted pending bind for (accountId, deviceId, devicePk).
 * Automatically clears corrupt, mismatched, or expired (>= 300s TTL) records and returns null.
 */
export function readPendingBind(
  accountId: string,
  deviceId: string,
  devicePk: string,
  nowMs: number = Date.now(),
): PersistedPendingBind | null {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(pendingBindKey(accountId, deviceId));
  } catch {
    return null;
  }
  if (!raw) return null;

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    clearPendingBind(accountId, deviceId);
    return null;
  }

  if (!parsedJson || typeof parsedJson !== "object") {
    clearPendingBind(accountId, deviceId);
    return null;
  }
  const rec = parsedJson as Partial<PersistedPendingBind>;
  if (
    rec.version !== 1 ||
    rec.accountId !== accountId ||
    rec.deviceId !== deviceId ||
    rec.devicePk !== devicePk ||
    typeof rec.nonce !== "string" ||
    typeof rec.template !== "string" ||
    typeof rec.inboxTopic !== "string" ||
    typeof rec.dirTopic !== "string" ||
    (rec.keyType !== "ed25519" && rec.keyType !== "ecdsa") ||
    typeof rec.createdAtMs !== "number" ||
    !Number.isFinite(rec.createdAtMs) ||
    typeof rec.expiresAtMs !== "number" ||
    !Number.isFinite(rec.expiresAtMs)
  ) {
    clearPendingBind(accountId, deviceId);
    return null;
  }

  const parsedTemplate = parseBindingText(rec.template);
  if (
    !parsedTemplate ||
    parsedTemplate.network !== "mainnet" ||
    parsedTemplate.account !== accountId ||
    parsedTemplate.deviceId !== deviceId ||
    parsedTemplate.dirTopic !== rec.dirTopic ||
    parsedTemplate.inboxTopic !== rec.inboxTopic ||
    parsedTemplate.nonce !== rec.nonce
  ) {
    clearPendingBind(accountId, deviceId);
    return null;
  }

  const templateExpiresMs = Date.parse(parsedTemplate.expiresAt);
  const expired =
    nowMs >= rec.expiresAtMs ||
    nowMs - rec.createdAtMs >= PENDING_BIND_TTL_MS ||
    !Number.isFinite(templateExpiresMs) ||
    nowMs >= templateExpiresMs;
  if (expired) {
    clearPendingBind(accountId, deviceId);
    return null;
  }

  return rec as PersistedPendingBind;
}
