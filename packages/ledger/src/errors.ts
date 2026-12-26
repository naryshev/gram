/** Thrown by ledger parsers, ID checks, and the mirror client. */
export class LedgerError extends Error {
  readonly code:
    | "invalid_id"
    | "evm_address"
    | "invalid_sequence"
    | "malformed"
    | "oversize"
    | "mirror"
    | "rate_limited";
  readonly status?: number;

  constructor(
    code:
      | "invalid_id"
      | "evm_address"
      | "invalid_sequence"
      | "malformed"
      | "oversize"
      | "mirror"
      | "rate_limited",
    message: string,
    status?: number,
  ) {
    super(message);
    this.name = "LedgerError";
    this.code = code;
    this.status = status;
  }
}
