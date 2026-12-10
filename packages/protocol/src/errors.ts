/** Thrown by encoders when the input cannot be represented as a valid wire value. Decoders return null instead. */
export class ProtocolError extends Error {
  readonly code: "malformed" | "oversize";

  constructor(code: "malformed" | "oversize", message: string) {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
  }
}
