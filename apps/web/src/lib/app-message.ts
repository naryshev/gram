import { parsePaymentRequestPayload, type PaymentRequestPayload } from "./payment-request.js";

/** Highest accepted edit revision. Keeps a sender from pinning a huge rev on a message. */
export const MAX_EDIT_REV = 1_000_000;

export interface TextAppMessage {
  v: 1;
  t: "text";
  id: string;
  body: string;
  re: null;
  sentAt?: string;
  paymentRequest?: PaymentRequestPayload;
}

export interface PaymentAppMessage {
  v: 1;
  t: "hbar";
  id: string;
  transactionId: string;
  tinybars: string;
  from?: string;
  to?: string;
  network?: "mainnet";
  /** Advisory only. Recipients never trust this field. */
  status?: "pending" | "confirmed" | "failed";
}

export interface AttachAppMessage {
  v: 1;
  t: "attach";
  id: string;
  blob: string;
  key: string;
  nonce: string;
  ct_sha256: string;
  size: number;
  mime: string;
  name: string;
  caption?: string;
}

export interface EditAppMessage {
  v: 1;
  t: "edit";
  id: string;
  targetId: string;
  rev: number;
  body: string;
  editedAt: string;
}

export interface DeleteAppMessage {
  v: 1;
  t: "delete";
  id: string;
  targetId: string;
  deletedAt: string;
}

export type GramAppMessage =
  | TextAppMessage
  | PaymentAppMessage
  | AttachAppMessage
  | EditAppMessage
  | DeleteAppMessage;

function pad128(text: string): Uint8Array {
  const raw = new TextEncoder().encode(text);
  const size = Math.ceil(Math.max(raw.length, 1) / 128) * 128;
  const out = new Uint8Array(size);
  out.set(raw);
  out.fill(0x20, raw.length);
  return out;
}

export function encodeTextMessage(
  body: string,
  idOrOptions?: string | { id?: string; sentAt?: string; paymentRequest?: PaymentRequestPayload },
): Uint8Array {
  const id =
    typeof idOrOptions === "string"
      ? idOrOptions
      : (idOrOptions?.id ?? crypto.randomUUID());
  const sentAt = typeof idOrOptions === "object" ? idOrOptions?.sentAt : undefined;
  const paymentRequest =
    typeof idOrOptions === "object" ? idOrOptions?.paymentRequest : undefined;
  const message: TextAppMessage = {
    v: 1,
    t: "text",
    id,
    body,
    re: null,
    ...(sentAt ? { sentAt } : {}),
    ...(paymentRequest ? { paymentRequest } : {}),
  };
  return pad128(JSON.stringify(message));
}

export function encodeEditMessage(input: {
  targetId: string;
  rev: number;
  body: string;
  editedAt?: string;
  id?: string;
}): Uint8Array {
  if (!input.targetId) throw new Error("Edit control message requires targetId.");
  if (!Number.isInteger(input.rev) || input.rev < 1 || input.rev > MAX_EDIT_REV) {
    throw new Error(`Edit revision must be an integer between 1 and ${MAX_EDIT_REV}.`);
  }
  const message: EditAppMessage = {
    v: 1,
    t: "edit",
    id: input.id ?? crypto.randomUUID(),
    targetId: input.targetId,
    rev: input.rev,
    body: input.body,
    editedAt: input.editedAt ?? new Date().toISOString(),
  };
  return pad128(JSON.stringify(message));
}

export function encodeDeleteMessage(input: {
  targetId: string;
  deletedAt?: string;
  id?: string;
}): Uint8Array {
  if (!input.targetId) throw new Error("Delete control message requires targetId.");
  const message: DeleteAppMessage = {
    v: 1,
    t: "delete",
    id: input.id ?? crypto.randomUUID(),
    targetId: input.targetId,
    deletedAt: input.deletedAt ?? new Date().toISOString(),
  };
  return pad128(JSON.stringify(message));
}

export function encodeAttachMessage(
  message: Omit<AttachAppMessage, "v" | "t" | "id"> & { id?: string },
): Uint8Array {
  const payload: AttachAppMessage = {
    v: 1,
    t: "attach",
    id: message.id ?? crypto.randomUUID(),
    blob: message.blob,
    key: message.key,
    nonce: message.nonce,
    ct_sha256: message.ct_sha256,
    size: message.size,
    mime: message.mime,
    name: message.name,
    ...(message.caption ? { caption: message.caption } : {}),
  };
  return pad128(JSON.stringify(payload));
}

export function encodePaymentMessage(
  transactionId: string,
  tinybars: bigint,
  id: string = crypto.randomUUID(),
  extra?: {
    from?: string;
    to?: string;
    network?: "mainnet";
    status?: "pending" | "confirmed" | "failed";
  },
): Uint8Array {
  const message: PaymentAppMessage = {
    v: 1,
    t: "hbar",
    id,
    transactionId,
    tinybars: tinybars.toString(),
    ...(extra?.from ? { from: extra.from } : {}),
    ...(extra?.to ? { to: extra.to } : {}),
    ...(extra?.network ? { network: extra.network } : {}),
    ...(extra?.status ? { status: extra.status } : {}),
  };
  return pad128(JSON.stringify(message));
}

export function decodeAppMessage(
  bytes: Uint8Array,
): GramAppMessage | { t: "text"; body: string } | null {
  const text = new TextDecoder().decode(bytes).trim();
  if (text.length === 0) return null;
  try {
    const value = JSON.parse(text) as Partial<GramAppMessage>;
    if (value.v === 1 && value.t === "text" && typeof value.body === "string") {
      const paymentRequest = parsePaymentRequestPayload(
        (value as { paymentRequest?: unknown }).paymentRequest,
      );
      return {
        v: 1,
        t: "text",
        id: typeof value.id === "string" ? value.id : "",
        body: value.body,
        re: null,
        ...(typeof value.sentAt === "string" && value.sentAt.length > 0
          ? { sentAt: value.sentAt }
          : {}),
        ...(paymentRequest ? { paymentRequest } : {}),
      };
    }
    if (
      value.v === 1 &&
      value.t === "edit" &&
      typeof value.targetId === "string" &&
      value.targetId.length > 0 &&
      typeof value.rev === "number" &&
      Number.isInteger(value.rev) &&
      value.rev >= 1 &&
      value.rev <= MAX_EDIT_REV &&
      typeof value.body === "string" &&
      typeof value.editedAt === "string"
    ) {
      return {
        v: 1,
        t: "edit",
        id: typeof value.id === "string" ? value.id : "",
        targetId: value.targetId,
        rev: value.rev,
        body: value.body,
        editedAt: value.editedAt,
      };
    }
    if (
      value.v === 1 &&
      value.t === "delete" &&
      typeof value.targetId === "string" &&
      value.targetId.length > 0 &&
      typeof value.deletedAt === "string"
    ) {
      return {
        v: 1,
        t: "delete",
        id: typeof value.id === "string" ? value.id : "",
        targetId: value.targetId,
        deletedAt: value.deletedAt,
      };
    }
    if (
      value.v === 1 &&
      value.t === "attach" &&
      typeof value.blob === "string" &&
      typeof value.key === "string" &&
      typeof value.nonce === "string" &&
      typeof value.ct_sha256 === "string" &&
      typeof value.size === "number" &&
      typeof value.mime === "string" &&
      typeof value.name === "string"
    ) {
      return {
        v: 1,
        t: "attach",
        id: typeof value.id === "string" ? value.id : "",
        blob: value.blob,
        key: value.key,
        nonce: value.nonce,
        ct_sha256: value.ct_sha256,
        size: value.size,
        mime: value.mime,
        name: value.name,
        ...(typeof value.caption === "string" ? { caption: value.caption } : {}),
      };
    }
    if (
      value.v === 1 &&
      value.t === "hbar" &&
      typeof value.transactionId === "string" &&
      typeof value.tinybars === "string" &&
      /^[1-9][0-9]*$/.test(value.tinybars)
    ) {
      if (value.network !== undefined && value.network !== "mainnet") return null;
      return {
        v: 1,
        t: "hbar",
        id: typeof value.id === "string" ? value.id : "",
        transactionId: value.transactionId,
        tinybars: value.tinybars,
        ...(typeof value.from === "string" ? { from: value.from } : {}),
        ...(typeof value.to === "string" ? { to: value.to } : {}),
        ...(value.network === "mainnet" ? { network: "mainnet" as const } : {}),
        ...(value.status === "pending" || value.status === "confirmed" || value.status === "failed"
          ? { status: value.status }
          : {}),
      };
    }
  } catch {
    // Legacy plaintext from an earlier Beta build is shown as text, never as a payment.
  }
  try {
    const value = JSON.parse(text) as { v?: unknown; t?: unknown } | null;
    // A malformed or out-of-range control (e.g. rev > MAX_EDIT_REV) is dropped, not shown as text.
    if (value && typeof value === "object" && value.v === 1 && (value.t === "edit" || value.t === "delete")) {
      return null;
    }
  } catch {
    // Not JSON.
  }
  return { t: "text", body: text };
}

const PENDING_SENT_AT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const PENDING_SENT_AT_FUTURE_SKEW_MS = 5 * 60 * 1000;
const ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

function consensusTimestampToMs(consensusTimestamp: string | undefined): number | null {
  if (!consensusTimestamp) return null;
  const seconds = Number(consensusTimestamp.split(".")[0]);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return seconds * 1000;
}

/**
 * Validate a sender-supplied sentAt carried inside an MLS text message.
 * Must be an ISO-8601 date-time. Clamped to no later than the Hedera consensus
 * time (+ small clock skew), and no earlier than 30 days before it (the pending
 * DM TTL). Returns undefined for invalid values so the bubble falls back to the
 * consensus timestamp.
 */
export function clampPendingSentAt(
  sentAt: unknown,
  consensusTimestamp: string | undefined,
): string | undefined {
  if (typeof sentAt !== "string" || !ISO_DATE_RE.test(sentAt)) return undefined;
  const sent = Date.parse(sentAt);
  if (!Number.isFinite(sent)) return undefined;
  const consensusMs = consensusTimestampToMs(consensusTimestamp) ?? Date.now();
  const upper = consensusMs + PENDING_SENT_AT_FUTURE_SKEW_MS;
  const lower = consensusMs - PENDING_SENT_AT_MAX_AGE_MS;
  const clamped = Math.min(upper, Math.max(lower, sent));
  return clamped === sent ? sentAt : new Date(clamped).toISOString();
}
