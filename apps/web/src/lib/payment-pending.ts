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
  status: "pending" | "confirming" | "confirmed" | "failed" | "rejected";
  error?: string;
}

function storageKey(accountId: string): string {
  return `${PENDING_PAYMENT_KEY}:${accountId}`;
}

function readAll(accountId: string): PendingPayment[] {
  try {
    const raw = localStorage.getItem(storageKey(accountId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isPendingPayment);
  } catch {
    return [];
  }
}

function writeAll(accountId: string, rows: PendingPayment[]): void {
  localStorage.setItem(storageKey(accountId), JSON.stringify(rows));
}

function isPendingPayment(value: unknown): value is PendingPayment {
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
    row.network === "mainnet" &&
    typeof row.createdAt === "string" &&
    typeof row.bubbleId === "string" &&
    typeof row.posted === "boolean" &&
    typeof row.confirmed === "boolean"
  );
}

export function listPendingPayments(accountId: string): PendingPayment[] {
  return readAll(parsePaymentAccount(accountId));
}

export function listOpenPendingPayments(accountId: string): PendingPayment[] {
  return listPendingPayments(accountId).filter(
    (row) => row.status === "pending" || row.status === "confirming",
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

function readConfirmed(accountId: string): Set<string> {
  try {
    const raw = localStorage.getItem(confirmedKey(accountId));
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : []);
  } catch {
    return new Set();
  }
}

export function hasConfirmedPayment(accountId: string, transactionId: string): boolean {
  const owner = parsePaymentAccount(accountId);
  const mirrorId = parsePaymentTransactionId(transactionId).mirrorId;
  if (readConfirmed(owner).has(mirrorId)) return true;
  return getPendingPayment(owner, transactionId)?.confirmed === true;
}

/** Returns false when this tx id was already marked confirmed. */
export function markPaymentConfirmed(accountId: string, transactionId: string): boolean {
  const owner = parsePaymentAccount(accountId);
  const mirrorId = parsePaymentTransactionId(transactionId).mirrorId;
  const confirmed = readConfirmed(owner);
  if (confirmed.has(mirrorId)) return false;
  confirmed.add(mirrorId);
  localStorage.setItem(confirmedKey(owner), JSON.stringify([...confirmed]));
  const current = getPendingPayment(owner, transactionId);
  if (current && !current.confirmed) {
    persistPendingPayment(owner, { ...current, confirmed: true, status: "confirmed" });
  }
  return true;
}
