import { describe, expect, it } from "vitest";
import {
  EnvelopeKind,
  MAX_INLINE_BODY_BYTES,
  decodeEnvelope,
  encodeEnvelope,
} from "@gram/protocol";

describe("package exports", () => {
  it("resolves @gram/protocol from the built entry", () => {
    expect(MAX_INLINE_BODY_BYTES).toBe(6140);
    const bytes = encodeEnvelope({
      ver: 1,
      kind: EnvelopeKind.MLS_APP,
      offchain: false,
      body: Uint8Array.of(1),
    });
    expect(decodeEnvelope(bytes)?.body).toEqual(Uint8Array.of(1));
  });
});
