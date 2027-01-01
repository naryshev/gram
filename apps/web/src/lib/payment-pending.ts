import { parsePaymentAccount, parsePaymentTransactionId, parseTinybarsAmount } from "./payment-ids.js";

export const PENDING_PAYMENT_KEY = "gram-pending-payments";

export interface PendingPayment {
  transactionId: string;
  conversation: string;
  tinybars: string;
  from: string;
  to: string;
  network: "mainnet";
  createdAt: string;
  bubbleId: string;
  posted: boolean;
  confirmed: boolean;
  status: "pending" | "confirming" | "confirmed" | "failed" | "rejected" | "uncertain";
  error?: string;
  replacedBy?: string;
  acceptedResend?: boolean;
}

function storageKey(accountId: string): string {
  return `${PENDING_PAYMENT_KEY}:${accountId}`;
}

function writeAll(accountId: string, rows: PendingPayment[]): void {
  localStorage.setItem(storageKey(accountId), JSON.stringify(rows));
}

function isPendingPayment(value: unknown, owner: string): value is PendingPayment {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<PendingPayment>;
  try {
    parsePaymentTransactionId(String(row.transactionId ?? ""));
    parsePaymentAccount(String(row.conversation ?? ""));
    parsePaymentAccount(String(row.from ?? ""));
    parsePaymentAccount(String(row.to ?? ""));
    parseTinybarsAmount(row.tinybars);
  } catch {
    return false;
  }
  return (
    row.from === owner &&
    row.conversation === row.to &&
    row.network === "mainnet" &&
    typeof row.createdAt === "string" &&
    typeof row.bubbleId === "string" &&
    typeof row.posted === "boolean" &&
    typeof row.confirmed === "boolean"
  );
}

export function listPendingPayments(accountId: string): PendingPayment[] {
  const owner = parsePaymentAccount(accountId);
  try {
    const raw = localStorage.getItem(storageKey(owner));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((row) => isPendingPayment(row, owner));
  } catch {
    return [];
  }
}

export function listOpenPendingPayments(accountId: string): PendingPayment[] {
  return listPendingPayments(accountId).filter(
    (row) => !row.replacedBy && (row.status === "pending" || row.status === "confirming"),
  );
}

export function listResumablePendingPayments(accountId: string): PendingPayment[] {
  return listPendingPayments(accountId).filter(
    (row) =>
      !row.replacedBy &&
      (row.status === "pending" || row.status === "confirming" || row.status === "uncertain"),
  );
}

export function getPendingPayment(accountId: string, transactionId: string): PendingPayment | null {
  const wanted = parsePaymentTransactionId(transactionId).mirrorId;
  return (
    listPendingPayments(accountId).find(
      (row) => parsePaymentTransactionId(row.transactionId).mirrorId === wanted,
    ) ?? null
  );
}

export function persistPendingPayment(accountId: string, payment: PendingPayment): PendingPayment {
  const owner = parsePaymentAccount(accountId);
  const from = parsePaymentAccount(payment.from);
  const to = parsePaymentAccount(payment.to);
  const conversation = parsePaymentAccount(payment.conversation);
  if (from !== owner || conversation !== to) {
    throw new Error("Pending payment does not belong to this account and conversation.");
  }
  const normalized: PendingPayment = {
    ...payment,
    transactionId: parsePaymentTransactionId(payment.transactionId).sdkId,
    conversation: parsePaymentAccount(payment.conversation),
    from: parsePaymentAccount(payment.from),
    to: parsePaymentAccount(payment.to),
    tinybars: parseTinybarsAmount(payment.tinybars).toString(),
    network: "mainnet",
  };
  const rows = listPendingPayments(owner).filter(
    (row) => parsePaymentTransactionId(row.transactionId).mirrorId !== parsePaymentTransactionId(normalized.transactionId).mirrorId,
  );
  rows.push(normalized);
  writeAll(owner, rows);
  return normalized;
}

/** Save the replacement and mark the old failed row replaced in one storage write. */
export function saveReplacementPayment(
  accountId: string,
  oldTransactionId: string,
  payment: PendingPayment,
): PendingPayment {
  const owner = parsePaymentAccount(accountId);
  const oldMirror = parsePaymentTransactionId(oldTransactionId).mirrorId;
  const rows = listPendingPayments(owner);
  const old = rows.find((row) => parsePaymentTransactionId(row.transactionId).mirrorId === oldMirror);
  if (
    !old ||
    old.replacedBy ||
    (old.status !== "failed" &&
      old.status !== "rejected" &&
      old.status !== "confirming" &&
      old.status !== "pending" &&
      old.status !== "uncertain")
  ) {
    throw new Error("That payment is no longer retryable.");
  }
  const from = parsePaymentAccount(payment.from);
  const to = parsePaymentAccount(payment.to);
  const conversation = parsePaymentAccount(payment.conversation);
  if (from !== owner || conversation !== to) {
    throw new Error("Pending payment does not belong to this account and conversation.");
  }
  const normalized: PendingPayment = {
    ...payment,
    transactionId: parsePaymentTransactionId(payment.transactionId).sdkId,
    conversation,
    from,
    to,
    tinybars: parseTinybarsAmount(payment.tinybars).toString(),
    network: "mainnet",
  };
  const next = rows
    .filter(
      (row) =>
        parsePaymentTransactionId(row.transactionId).mirrorId !==
        parsePaymentTransactionId(normalized.transactionId).mirrorId,
    )
    .map((row) =>
      parsePaymentTransactionId(row.transactionId).mirrorId === oldMirror
        ? { ...row, replacedBy: normalized.transactionId }
        : row,
    );
  next.push(normalized);
  writeAll(owner, next);
  return normalized;
}

export function updatePendingPayment(
  accountId: string,
  transactionId: string,
  patch: Partial<PendingPayment>,
): PendingPayment | null {
  const current = getPendingPayment(accountId, transactionId);
  if (!current) return null;
  return persistPendingPayment(accountId, { ...current, ...patch, transactionId: current.transactionId });
}

export function clearPendingPayment(accountId: string, transactionId: string): void {
  const owner = parsePaymentAccount(accountId);
  const wanted = parsePaymentTransactionId(transactionId).mirrorId;
  writeAll(
    owner,
    listPendingPayments(owner).filter(
      (row) => parsePaymentTransactionId(row.transactionId).mirrorId !== wanted,
    ),
  );
}

export function markPaymentPosted(accountId: string, transactionId: string): boolean {
  const current = getPendingPayment(accountId, transactionId);
  if (!current) return false;
  if (current.posted) return false;
  persistPendingPayment(accountId, { ...current, posted: true });
  return true;
}

const CONFIRMED_PAYMENT_KEY = "gram-confirmed-payments";

function confirmedKey(accountId: string): string {
  return `${CONFIRMED_PAYMENT_KEY}:${accountId}`;
}

interface ConfirmedPaymentRecord {
  id: string;
  conversation: string;
}

function readConfirmed(accountId: string): ConfirmedPaymentRecord[] {
  try {
    const raw = localStorage.getItem(confirmedKey(accountId));
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item) => {
      if (typeof item === "string") return [{ id: item, conversation: "" }];
      if (item && typeof item === "object" && typeof (item as ConfirmedPaymentRecord).id === "string") {
        return [{
          id: (item as ConfirmedPaymentRecord).id,
          conversation: typeof (item as ConfirmedPaymentRecord).conversation === "string"
            ? (item as ConfirmedPaymentRecord).conversation
            : "",
        }];
      }
      return [];
    });
  } catch {
    return [];
  }
}

export function confirmedPaymentConversation(accountId: string, transactionId: string): string | null {
  const owner = parsePaymentAccount(accountId);
  const mirrorId = parsePaymentTransactionId(transactionId).mirrorId;
  return readConfirmed(owner).find((row) => row.id === mirrorId)?.conversation ?? null;
}

export function hasConfirmedPayment(accountId: string, transactionId: string): boolean {
  const owner = parsePaymentAccount(accountId);
  const mirrorId = parsePaymentTransactionId(transactionId).mirrorId;
  if (readConfirmed(owner).some((row) => row.id === mirrorId)) return true;
  return getPendingPayment(owner, transactionId)?.confirmed === true;
}

/** Returns false when this tx id was already marked confirmed. */
export function markPaymentConfirmed(
  accountId: string,
  transactionId: string,
  conversation = "",
): boolean {
  const owner = parsePaymentAccount(accountId);
  const mirrorId = parsePaymentTransactionId(transactionId).mirrorId;
  const confirmed = readConfirmed(owner);
  const existing = confirmed.find((row) => row.id === mirrorId);
  if (existing) {
    if (!existing.conversation && conversation) {
      existing.conversation = conversation;
      localStorage.setItem(confirmedKey(owner), JSON.stringify(confirmed));
    }
    return false;
  }
  confirmed.push({ id: mirrorId, conversation });
  localStorage.setItem(confirmedKey(owner), JSON.stringify(confirmed));
  const current = getPendingPayment(owner, transactionId);
  if (current && !current.confirmed) {
    persistPendingPayment(owner, { ...current, confirmed: true, status: "confirmed" });
  }
  return true;
}

const RECENT_PAYMENT_KEY = "gram-recent-payments";

export interface RecentPaymentMarker {
  peer: string;
  transactionId: string;
  tinybars: string;
  createdAt: number;
}

function readRecentPayments(accountId: string): RecentPaymentMarker[] {
  try {
    const raw = localStorage.getItem(`${RECENT_PAYMENT_KEY}:${accountId}`);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((row): row is RecentPaymentMarker => {
      if (!row || typeof row !== "object") return false;
      const item = row as Partial<RecentPaymentMarker>;
      return (
        typeof item.peer === "string" &&
        typeof item.transactionId === "string" &&
        typeof item.tinybars === "string" &&
        typeof item.createdAt === "number"
      );
    });
  } catch {
    return [];
  }
}

export function rememberRecentPayment(accountId: string, marker: RecentPaymentMarker, sinceMs = 0): void {
  const owner = parsePaymentAccount(accountId);
  const rows = readRecentPayments(owner).filter(
    (row) => row.transactionId !== marker.transactionId && row.createdAt >= sinceMs,
  );
  rows.push(marker);
  localStorage.setItem(`${RECENT_PAYMENT_KEY}:${owner}`, JSON.stringify(rows));
}

export function listRecentPayments(accountId: string, peer?: string, sinceMs = 0): RecentPaymentMarker[] {
  const owner = parsePaymentAccount(accountId);
  const kept = readRecentPayments(owner).filter((row) => row.createdAt >= sinceMs);
  localStorage.setItem(`${RECENT_PAYMENT_KEY}:${owner}`, JSON.stringify(kept));
  return kept.filter((row) => !peer || row.peer === peer);
}

const UNCERTAIN_PAYMENT_KEY = "gram-uncertain-payments";

export interface UncertainPayment {
  peer: string;
  transactionId: string;
  tinybars: string;
  createdAt: number;
  resolved?: boolean;
}

function readUncertainPayments(accountId: string): UncertainPayment[] {
  try {
    const raw = localStorage.getItem(`${UNCERTAIN_PAYMENT_KEY}:${accountId}`);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((row): row is UncertainPayment => {
      if (!row || typeof row !== "object") return false;
      const item = row as Partial<UncertainPayment>;
      return (
        typeof item.peer === "string" &&
        typeof item.transactionId === "string" &&
        typeof item.tinybars === "string" &&
        typeof item.createdAt === "number"
      );
    });
  } catch {
    return [];
  }
}

const UNCERTAIN_PAYMENT_CAP = 50;

const UNCERTAIN_OVERFLOW_KEY = "gram-uncertain-overflow";

interface OverflowPeer {
  peer: string;
  tinybars?: string;
  transactionIds?: string[];
  createdAt?: number;
}

function readOverflowPeers(accountId: string): OverflowPeer[] {
  try {
    const raw = localStorage.getItem(`${UNCERTAIN_OVERFLOW_KEY}:${accountId}`);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item) => {
      if (typeof item === "string") return [{ peer: item }];
      if (!item || typeof item !== "object") return [];
      const row = item as Partial<OverflowPeer>;
      if (typeof row.peer !== "string") return [];
      return [{
        peer: row.peer,
        tinybars: typeof row.tinybars === "string" ? row.tinybars : undefined,
        transactionIds: Array.isArray(row.transactionIds)
          ? row.transactionIds.filter((id): id is string => typeof id === "string")
          : undefined,
        createdAt: typeof row.createdAt === "number" ? row.createdAt : undefined,
      }];
    });
  } catch {
    return [];
  }
}

function markOverflowPeer(accountId: string, peer: string, tinybars?: string, transactionId?: string): void {
  const existing = readOverflowPeers(accountId).find((item) => item.peer === peer);
  const peers = readOverflowPeers(accountId).filter((item) => item.peer !== peer);
  const transactionIds = [...new Set([...(existing?.transactionIds ?? []), ...(transactionId ? [transactionId] : [])])];
  peers.push({
    peer,
    tinybars: tinybars ?? existing?.tinybars,
    transactionIds,
    createdAt: existing?.createdAt ?? Date.now(),
  });
  localStorage.setItem(`${UNCERTAIN_OVERFLOW_KEY}:${accountId}`, JSON.stringify(peers));
}

const OVERFLOW_RETENTION_MS = 24 * 60 * 60 * 1000;

function liveOverflowPeers(accountId: string): OverflowPeer[] {
  const now = Date.now();
  const kept = readOverflowPeers(accountId).flatMap((item) => {
    const createdAt = item.createdAt ?? now;
    if (now - createdAt >= OVERFLOW_RETENTION_MS) return [];
    return [{ ...item, createdAt }];
  });
  if (kept.length === 0) localStorage.removeItem(`${UNCERTAIN_OVERFLOW_KEY}:${accountId}`);
  else localStorage.setItem(`${UNCERTAIN_OVERFLOW_KEY}:${accountId}`, JSON.stringify(kept));
  return kept;
}

export function peerHasUnresolvedOverflow(accountId: string, peer: string): boolean {
  return liveOverflowPeers(parsePaymentAccount(accountId)).some((item) => item.peer === peer);
}

export function overflowPaymentAmount(accountId: string, peer: string): string | undefined {
  return liveOverflowPeers(parsePaymentAccount(accountId)).find((item) => item.peer === peer)?.tinybars;
}

export function clearUnresolvedOverflow(accountId: string, peer: string, transactionId?: string): void {
  const owner = parsePaymentAccount(accountId);
  const kept = readOverflowPeers(owner).flatMap((item) => {
    if (item.peer !== peer) return [item];
    if (!transactionId) return [];
    if (!item.transactionIds || item.transactionIds.length === 0) return [item];
    const transactionIds = item.transactionIds.filter((id) => id !== transactionId);
    return transactionIds.length === 0 ? [] : [{ ...item, transactionIds }];
  });
  if (kept.length === 0) localStorage.removeItem(`${UNCERTAIN_OVERFLOW_KEY}:${owner}`);
  else localStorage.setItem(`${UNCERTAIN_OVERFLOW_KEY}:${owner}`, JSON.stringify(kept));
}

function capUncertainPayments(accountId: string, rows: UncertainPayment[]): UncertainPayment[] {
  const resolved = rows.filter((row) => row.resolved);
  const unresolved = rows.filter((row) => !row.resolved);
  const keptUnresolved = [...unresolved].sort((left, right) => right.createdAt - left.createdAt);
  const kept = keptUnresolved.slice(0, UNCERTAIN_PAYMENT_CAP);
  for (const dropped of keptUnresolved.slice(UNCERTAIN_PAYMENT_CAP)) {
    markOverflowPeer(accountId, dropped.peer, dropped.tinybars, dropped.transactionId);
  }
  const room = Math.max(0, UNCERTAIN_PAYMENT_CAP - kept.length);
  kept.push(...resolved.sort((left, right) => right.createdAt - left.createdAt).slice(0, room));
  return kept;
}

export function rememberUncertainPayment(accountId: string, row: UncertainPayment, sinceMs = 0): void {
  const owner = parsePaymentAccount(accountId);
  const existing = readUncertainPayments(owner).find((item) => item.transactionId === row.transactionId);
  if (!existing && row.createdAt < sinceMs) return;
  const rows = readUncertainPayments(owner).filter(
    (item) => item.transactionId !== row.transactionId && item.createdAt >= sinceMs,
  );
  rows.push(existing ? { ...row, createdAt: existing.createdAt } : row);
  localStorage.setItem(`${UNCERTAIN_PAYMENT_KEY}:${owner}`, JSON.stringify(capUncertainPayments(owner, rows)));
}

export function listUncertainPayments(accountId: string, peer?: string, sinceMs = 0): UncertainPayment[] {
  const owner = parsePaymentAccount(accountId);
  const kept = capUncertainPayments(owner, readUncertainPayments(owner).filter((row) => row.createdAt >= sinceMs));
  if (kept.length === 0) localStorage.removeItem(`${UNCERTAIN_PAYMENT_KEY}:${owner}`);
  else localStorage.setItem(`${UNCERTAIN_PAYMENT_KEY}:${owner}`, JSON.stringify(kept));
  return kept.filter((row) => !peer || row.peer === peer);
}

const PAYMENT_GENERATION_KEY = "gram-payment-generation";
const GENERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function paymentGenerationKey(accountId: string, peer: string): string {
  return `${PAYMENT_GENERATION_KEY}:${parsePaymentAccount(accountId)}:${parsePaymentAccount(peer)}`;
}

function readPaymentGeneration(accountId: string, peer: string): string | null {
  try {
    const raw = localStorage.getItem(paymentGenerationKey(accountId, peer));
    return raw && GENERATION_ID.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function paymentConfirmGeneration(accountId: string, peer: string): string {
  const existing = readPaymentGeneration(accountId, peer);
  if (existing) return existing;
  const minted = crypto.randomUUID();
  localStorage.setItem(paymentGenerationKey(accountId, peer), minted);
  return minted;
}

export function consumePaymentConfirmGeneration(accountId: string, peer: string): string {
  const next = crypto.randomUUID();
  localStorage.setItem(paymentGenerationKey(accountId, peer), next);
  return next;
}

export function clearUncertainPayment(accountId: string, transactionId: string): void {
  const owner = parsePaymentAccount(accountId);
  const wanted = parsePaymentTransactionId(transactionId).mirrorId;
  const kept = readUncertainPayments(owner).map((row) =>
    parsePaymentTransactionId(row.transactionId).mirrorId === wanted ? { ...row, resolved: true } : row,
  );
  localStorage.setItem(`${UNCERTAIN_PAYMENT_KEY}:${owner}`, JSON.stringify(kept));
}
