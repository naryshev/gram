import { describe, expect, it } from "vitest";
import bindings from "../vectors/bindings.json" with { type: "json" };
import {
  EnvelopeKind,
  MAX_ENVELOPE_BYTES,
  ProtocolError,
  decodeEnvelope,
  decodeKeyBindingBody,
  decodeKeyRevokeBody,
  deriveDeviceId,
  encodeBase64Url,
  encodeEnvelope,
  encodeKeyBindingBody,
  encodeKeyRevokeBody,
  encodeOffchainPointer,
  parseBindingText,
} from "../src/index.js";
import { hexToBytes } from "./hex.js";

const SPEC_KEY = "3b6a27bcceb6a42d62a3a8d02a6f0d73653215771de243a63ac048a18b59da29";
const RECOMPUTED_DEVICE_ID = "139e3940e64b5491";
const BLOB_ID = "A".repeat(22);

describe("directory envelopes are inline-only", () => {
  it("keeps the recomputed device-id in the golden vector", () => {
    expect(deriveDeviceId(hexToBytes(SPEC_KEY))).toBe(RECOMPUTED_DEVICE_ID);
    expect(bindings.link.deviceId).toBe(RECOMPUTED_DEVICE_ID);
    expect(bindings.revoke.deviceId).toBe(RECOMPUTED_DEVICE_ID);
    expect(bindings.link.text).toContain(`device-id: ${RECOMPUTED_DEVICE_ID}`);
    expect(parseBindingText(bindings.link.text)?.deviceId).toBe(RECOMPUTED_DEVICE_ID);
    expect(parseBindingText(bindings.illustrativeLinkRejected)).toBeNull();
  });

  it("accepts an inline KEY_BINDING and KEY_REVOKE and rejects a pointer form", () => {
    const binding = encodeKeyBindingBody({
      v: 1,
      kt: "ed25519",
      text: bindings.link.text,
      sig: encodeBase64Url(new Uint8Array([0, 1, 2, 3, 250, 251, 252, 253])),
    });
    const revoke = encodeKeyRevokeBody({
      v: 1,
      by: "wallet",
      kt: "ed25519",
      text: bindings.revoke.text,
      sig: encodeBase64Url(new Uint8Array([0, 1, 2, 3, 250, 251, 252, 253])),
    });

    const bindingEnvelope = encodeEnvelope({
      ver: 1,
      kind: EnvelopeKind.KEY_BINDING,
      offchain: false,
      body: binding,
    });
    const revokeEnvelope = encodeEnvelope({
      ver: 1,
      kind: EnvelopeKind.KEY_REVOKE,
      offchain: false,
      body: revoke,
    });
    expect(bindingEnvelope.length).toBeLessThanOrEqual(MAX_ENVELOPE_BYTES);
    expect(revokeEnvelope.length).toBeLessThanOrEqual(MAX_ENVELOPE_BYTES);

    const decodedBinding = decodeEnvelope(bindingEnvelope);
    const decodedRevoke = decodeEnvelope(revokeEnvelope);
    expect(decodedBinding?.offchain).toBe(false);
    expect(decodedRevoke?.offchain).toBe(false);
    expect(decodeKeyBindingBody(decodedBinding?.body ?? new Uint8Array())?.text).toBe(
      bindings.link.text,
    );
    expect(decodeKeyRevokeBody(decodedRevoke?.body ?? new Uint8Array())?.by).toBe("wallet");

    const pointer = encodeOffchainPointer({
      sha256: new Uint8Array(32).fill(0x11),
      size: binding.length,
      blobId: BLOB_ID,
    });
    for (const kind of [EnvelopeKind.KEY_BINDING, EnvelopeKind.KEY_REVOKE]) {
      expect(decodeEnvelope(pointerEnvelope(kind, pointer))).toBeNull();
      expect(() => encodeEnvelope({ ver: 1, kind, offchain: true, body: pointer })).toThrow(
        ProtocolError,
      );
    }
  });
});

function pointerEnvelope(kind: number, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + body.length);
  out[0] = 0x01;
  out[1] = kind;
  out[2] = 0x01;
  out[3] = 0x00;
  out.set(body, 4);
  return out;
}
