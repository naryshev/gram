import {
  ErrorBodySchema,
  NotifyAuthKeyResponseSchema,
  NotifyRecipientLookupResponseSchema,
  NotifySendResponseSchema,
  type NotifyContent,
  type NotifySendRequest,
  type NotifySendResponse,
} from "@gram/api-client";
import type { NotifyCipher } from "./cipher.js";
import { bytesToHex } from "./curves.js";
import { verifyDirectoryForNotify, verifyNotifyDeviceKeys } from "./directory.js";
import { NotifyError, type NotifyErrorCode } from "./errors.js";
import { sealNotification, type NotifySigner } from "./seal.js";
import type { AccountPublicKey } from "./wallet-verify.js";

export interface NotifyReceipt {
  notificationId: string;
  acceptedAt: string;
  expiresAt: string;
}

export interface NotifyClient {
  prepare(input: {
    to: string;
    content: NotifyContent;
    idempotencyKey?: string;
  }): Promise<NotifySendRequest>;
  submit(request: NotifySendRequest): Promise<NotifyReceipt>;
  send(input: {
    to: string;
    content: NotifyContent;
    idempotencyKey?: string;
  }): Promise<NotifyReceipt>;
  rotateApiKey(): Promise<{ keyId: string; apiKey: string; expiresAt: string }>;
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

function utcSecond(now = new Date()): string {
  return now.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function parseRetryAfter(header: string | null): number | null {
  if (!header) return null;
  const n = Number(header);
  return Number.isFinite(n) && n >= 0 ? Math.ceil(n) : null;
}

async function parseError(res: Response): Promise<NotifyError> {
  const retryAfterSeconds = parseRetryAfter(res.headers.get("retry-after"));
  try {
    const body = await res.json();
    const parsed = ErrorBodySchema.safeParse(body);
    if (parsed.success) {
      return new NotifyError(parsed.data.error.code as NotifyErrorCode, parsed.data.error.message, {
        status: res.status,
        retryAfterSeconds,
      });
    }
  } catch {
    // non-json error body
  }
  return new NotifyError("NETWORK_ERROR", `HTTP ${res.status}`, {
    status: res.status,
    retryAfterSeconds,
  });
}

export function createNotifyClient(options: {
  baseUrl: string;
  dappId: string;
  apiKey: string;
  signer: NotifySigner;
  resolveAccountKey: (account: string) => Promise<AccountPublicKey | null>;
  cipher?: NotifyCipher;
  fetch?: typeof fetch;
}): NotifyClient {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? fetch;
  let currentApiKey = options.apiKey;

  async function requestJson(path: string, init: RequestInit): Promise<unknown> {
    let res: Response;
    try {
      res = await fetchImpl(`${baseUrl}${path}`, {
        ...init,
        redirect: "error",
        headers: {
          ...(init.headers ?? {}),
          authorization: `Bearer ${currentApiKey}`,
        },
      });
    } catch (err) {
      throw new NotifyError("NETWORK_ERROR", "request failed", { cause: err });
    }
    if (!res.ok) {
      throw await parseError(res);
    }
    return res.json();
  }

  async function prepare(input: {
    to: string;
    content: NotifyContent;
    idempotencyKey?: string;
  }): Promise<NotifySendRequest> {
    const raw = await requestJson(`/v1/notify/recipients/${encodeURIComponent(input.to)}`, {
      method: "GET",
    });
    const lookup = NotifyRecipientLookupResponseSchema.parse(raw);
    const verifiedBindings = await verifyDirectoryForNotify({
      account: input.to,
      directory: lookup.directory,
      resolveAccountKey: options.resolveAccountKey,
    });
    const recipients = verifyNotifyDeviceKeys({
      account: input.to,
      devices: lookup.devices,
      verifiedBindings,
    });
    if (recipients.length === 0) {
      throw new NotifyError("INVALID_RECIPIENT_KEY", "no verified recipient devices");
    }
    const notificationId = `ntf_${randomHex(16)}`;
    const timestamp = utcSecond();
    const idempotencyKey = input.idempotencyKey ?? `idem_${randomHex(16)}`;
    const sealed = await sealNotification({
      dappId: options.dappId,
      to: input.to,
      notificationId,
      timestamp,
      content: input.content,
      recipients,
      signer: options.signer,
      cipher: options.cipher,
    });
    return {
      to: input.to,
      notificationId,
      timestamp,
      idempotencyKey,
      sealed,
    };
  }

  async function submit(request: NotifySendRequest): Promise<NotifySendResponse> {
    const raw = await requestJson("/v1/notify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    return NotifySendResponseSchema.parse(raw);
  }

  return {
    prepare,
    submit,
    async send(input) {
      const req = await prepare(input);
      return submit(req);
    },
    async rotateApiKey() {
      const raw = await requestJson("/v1/notify/auth/keys/rotate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const parsed = NotifyAuthKeyResponseSchema.parse(raw);
      currentApiKey = parsed.apiKey;
      return {
        keyId: parsed.keyId,
        apiKey: parsed.apiKey,
        expiresAt: parsed.expiresAt,
      };
    },
  };
}
