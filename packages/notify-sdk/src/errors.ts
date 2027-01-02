import type { ErrorCodeName } from "@gram/api-client";

export type NotifyErrorCode =
  | ErrorCodeName
  | "INVALID_CONTENT"
  | "INVALID_RECIPIENT_KEY"
  | "SENDER_UNVERIFIED"
  | "DECRYPTION_FAILED"
  | "NETWORK_ERROR";

export class NotifyError extends Error {
  readonly code: NotifyErrorCode;
  readonly status: number | null;
  readonly retryAfterSeconds: number | null;

  constructor(
    code: NotifyErrorCode,
    message: string,
    options?: { status?: number | null; retryAfterSeconds?: number | null; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "NotifyError";
    this.code = code;
    this.status = options?.status ?? null;
    this.retryAfterSeconds = options?.retryAfterSeconds ?? null;
  }
}
