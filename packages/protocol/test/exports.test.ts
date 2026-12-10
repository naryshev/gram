import { describe, expect, it } from "vitest";
import * as protocol from "@gram/protocol";
import type { AppMessage } from "@gram/protocol";

describe("package exports", () => {
  it("resolves @gram/protocol from the built entry", () => {
    expect(protocol.MAX_INLINE_BODY_BYTES).toBe(6140);
    const bytes = protocol.encodeEnvelope({
      ver: 1,
      kind: protocol.EnvelopeKind.MLS_APP,
      offchain: false,
      body: Uint8Array.of(1),
    });
    expect(protocol.decodeEnvelope(bytes)?.body).toEqual(Uint8Array.of(1));
    const message: AppMessage = { v: 1, t: "text", id: "1", body: "hi", re: null };
    expect(message.t).toBe("text");
    expect("encodeAppMessage" in protocol).toBe(false);
    expect("decodeAppMessage" in protocol).toBe(false);
    expect("CtlOp" in protocol).toBe(false);
  });
});
