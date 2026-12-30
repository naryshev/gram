export interface TextAppMessage {
  v: 1;
  t: "text";
  id: string;
  body: string;
  re: null;
}

export interface PaymentAppMessage {
  v: 1;
  t: "hbar";
  id: string;
  transactionId: string;
  tinybars: string;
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

export function encodeTextMessage(body: string, id: string = crypto.randomUUID()): Uint8Array {
  const message: TextAppMessage = {
    v: 1,
    t: "text",
    id,
    body,
    re: null,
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
  if (!Number.isInteger(input.rev) || input.rev < 1) {
    throw new Error("Edit revision must be a positive integer.");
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
): Uint8Array {
  const message: PaymentAppMessage = {
    v: 1,
    t: "hbar",
    id,
    transactionId,
    tinybars: tinybars.toString(),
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
      return {
        v: 1,
        t: "text",
        id: typeof value.id === "string" ? value.id : "",
        body: value.body,
        re: null,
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
      return {
        v: 1,
        t: "hbar",
        id: typeof value.id === "string" ? value.id : "",
        transactionId: value.transactionId,
        tinybars: value.tinybars,
      };
    }
  } catch {
    // Legacy plaintext from an earlier Beta build is shown as text, never as a payment.
  }
  return { t: "text", body: text };
}
