import fc from "fast-check";
import { describe, expect, it } from "vitest";
import invalidVectors from "../vectors/envelopes-invalid.json" with { type: "json" };
import validVectors from "../vectors/envelopes.json" with { type: "json" };
import {
  EnvelopeKind,
  MAX_BLOB_ATTACHMENT,
  MAX_BLOB_BODY,
  MAX_BLOB_MLS,
  MAX_CHUNKS,
  MAX_DEVICES_PER_ACCOUNT,
  MAX_ENVELOPE_BYTES,
  MAX_GROUP_ACCOUNTS,
  MAX_LEAVES,
  ProtocolError,
  CHUNK_SIZE,
  decodeEnvelope,
  encodeEnvelope,
  encodeOffchainPointer,
  decodeOffchainPointer,
  maxOffchainBlobSize,
} from "../src/index.js";
import { bytesToHex, hexToBytes } from "./hex.js";

describe("envelope constants", () => {
  it("matches the spec caps", () => {
    expect(MAX_GROUP_ACCOUNTS).toBe(500);
    expect(MAX_DEVICES_PER_ACCOUNT).toBe(5);
    expect(MAX_LEAVES).toBe(2500);
    expect(MAX_LEAVES).toBe(MAX_GROUP_ACCOUNTS * MAX_DEVICES_PER_ACCOUNT);
    expect(MAX_BLOB_BODY).toBe(256 * 1024);
    expect(MAX_BLOB_MLS).toBe(8 * 1024 * 1024);
    expect(MAX_BLOB_ATTACHMENT).toBe(8 * 1024 * 1024);
    expect(CHUNK_SIZE).toBe(1024);
    expect(MAX_CHUNKS).toBe(6);
    expect(MAX_ENVELOPE_BYTES).toBe(6144);
    expect(maxOffchainBlobSize(EnvelopeKind.MLS_APP)).toBe(MAX_BLOB_BODY);
    expect(maxOffchainBlobSize(EnvelopeKind.MLS_COMMIT)).toBe(MAX_BLOB_MLS);
    expect(maxOffchainBlobSize(EnvelopeKind.MLS_WELCOME)).toBe(MAX_BLOB_MLS);
    expect(maxOffchainBlobSize(EnvelopeKind.KEY_BINDING)).toBe(MAX_BLOB_BODY);
    expect(maxOffchainBlobSize(EnvelopeKind.KEY_REVOKE)).toBe(MAX_BLOB_BODY);
  });
});

describe("envelope golden vectors", () => {
  it("has at least 10 committed valid vectors", () => {
    expect(validVectors.vectors.length).toBeGreaterThanOrEqual(10);
  });

  it("decodes each valid vector and re-encodes the same bytes", () => {
    for (const vector of validVectors.vectors) {
      const bytes = hexToBytes(vector.hex);
      const decoded = decodeEnvelope(bytes);
      expect(decoded, vector.name).not.toBeNull();
      expect(decoded?.ver).toBe(1);
      expect(decoded?.kind).toBe(vector.kind);
      expect(decoded?.offchain).toBe(vector.offchain);
      expect(bytesToHex(decoded?.body ?? new Uint8Array())).toBe(vector.bodyHex);
      expect(bytesToHex(encodeEnvelope(decoded!))).toBe(vector.hex);
    }
  });

  it("rejects each malformed or oversize vector", () => {
    expect(invalidVectors.vectors.length).toBeGreaterThanOrEqual(10);
    for (const vector of invalidVectors.vectors) {
      expect(decodeEnvelope(hexToBytes(vector.hex)), vector.name).toBeNull();
    }
  });
});

describe("envelope framing", () => {
  it("copies the body out of the input buffer", () => {
    const bytes = hexToBytes("010100006869");
    const decoded = decodeEnvelope(bytes);
    expect(decoded).not.toBeNull();
    bytes[4] = 0xff;
    expect(decoded?.body[0]).toBe(0x68);
  });

  it("accepts exactly 6144 bytes and rejects 6145", () => {
    const exact = new Uint8Array(MAX_ENVELOPE_BYTES);
    exact[0] = 0x01;
    exact[1] = EnvelopeKind.MLS_APP;
    const decoded = decodeEnvelope(exact);
    expect(decoded?.body.length).toBe(MAX_ENVELOPE_BYTES - 4);
    expect(encodeEnvelope(decoded!).length).toBe(MAX_ENVELOPE_BYTES);

    const over = new Uint8Array(MAX_ENVELOPE_BYTES + 1);
    over.set(exact);
    expect(decodeEnvelope(over)).toBeNull();
    expect(() =>
      encodeEnvelope({
        ver: 1,
        kind: EnvelopeKind.MLS_APP,
        offchain: false,
        body: new Uint8Array(MAX_ENVELOPE_BYTES - 3),
      }),
    ).toThrow(ProtocolError);
  });

  it("applies the two blob caps and still allows a commit above the body cap", () => {
    const bodyCap = encodeOffchainPointer({
      sha256: new Uint8Array(32).fill(0xab),
      size: MAX_BLOB_BODY,
      blobId: "body",
    });
    const overBody = encodeOffchainPointer({
      sha256: new Uint8Array(32).fill(0xab),
      size: MAX_BLOB_BODY + 1,
      blobId: "body",
    });
    const mlsCap = encodeOffchainPointer({
      sha256: new Uint8Array(32).fill(0xcd),
      size: MAX_BLOB_MLS,
      blobId: "mls",
    });
    const overMls = encodeOffchainPointer({
      sha256: new Uint8Array(32).fill(0xcd),
      size: MAX_BLOB_MLS + 1,
      blobId: "mls",
    });

    expect(
      decodeEnvelope(
        encodeEnvelope({ ver: 1, kind: EnvelopeKind.MLS_APP, offchain: true, body: bodyCap }),
      ),
    ).not.toBeNull();
    expect(decodeEnvelope(wrap(EnvelopeKind.MLS_APP, overBody))).toBeNull();
    expect(decodeEnvelope(wrap(EnvelopeKind.MLS_COMMIT, overBody))).not.toBeNull();
    expect(decodeEnvelope(wrap(EnvelopeKind.MLS_WELCOME, overBody))).not.toBeNull();
    expect(decodeEnvelope(wrap(EnvelopeKind.KEY_BINDING, overBody))).toBeNull();
    expect(decodeEnvelope(wrap(EnvelopeKind.KEY_REVOKE, overBody))).toBeNull();
    expect(decodeEnvelope(wrap(EnvelopeKind.MLS_COMMIT, mlsCap))).not.toBeNull();
    expect(decodeEnvelope(wrap(EnvelopeKind.MLS_WELCOME, mlsCap))).not.toBeNull();
    expect(decodeEnvelope(wrap(EnvelopeKind.MLS_COMMIT, overMls))).toBeNull();
    expect(decodeEnvelope(wrap(EnvelopeKind.MLS_APP, mlsCap))).toBeNull();
  });

  it("rejects a zero-size pointer and a non-ascii blob id at the pointer layer", () => {
    expect(() =>
      encodeOffchainPointer({ sha256: new Uint8Array(32), size: 0, blobId: "a" }),
    ).toThrow(ProtocolError);
    expect(decodeOffchainPointer(new Uint8Array(36))).toBeNull();
    const high = encodeOffchainPointer({
      sha256: new Uint8Array(32).fill(1),
      size: 4,
      blobId: "ok",
    });
    high[high.length - 1] = 0x80;
    expect(decodeOffchainPointer(high)).toBeNull();
    const decoded = decodeOffchainPointer(
      encodeOffchainPointer({ sha256: new Uint8Array(32).fill(2), size: 9, blobId: "Ab-_" }),
    );
    expect(decoded?.size).toBe(9);
    expect(decoded?.blobId).toBe("Ab-_");
  });

  it("throws when encoding an off-chain body that is not a pointer", () => {
    expect(() =>
      encodeEnvelope({
        ver: 1,
        kind: EnvelopeKind.MLS_COMMIT,
        offchain: true,
        body: new Uint8Array([1, 2, 3]),
      }),
    ).toThrow(ProtocolError);
  });

  it("round-trips 10k random valid envelopes", () => {
    const kind = fc.constantFrom(
      EnvelopeKind.MLS_APP,
      EnvelopeKind.MLS_COMMIT,
      EnvelopeKind.MLS_WELCOME,
      EnvelopeKind.KEY_BINDING,
      EnvelopeKind.KEY_REVOKE,
    );
    const blobId = fc.stringMatching(/^[A-Za-z0-9_-]{1,24}$/);
    const inline = fc.record({
      ver: fc.constant(1 as const),
      kind,
      offchain: fc.constant(false),
      body: fc.uint8Array({ minLength: 0, maxLength: 120 }),
    });
    const offchain = fc
      .record({
        kind,
        sha256: fc.uint8Array({ minLength: 32, maxLength: 32 }),
        size: fc.integer({ min: 1, max: 10_000 }),
        blobId,
      })
      .map((value) => ({
        ver: 1 as const,
        kind: value.kind,
        offchain: true,
        body: encodeOffchainPointer({
          sha256: value.sha256,
          size: value.size,
          blobId: value.blobId,
        }),
      }));
    fc.assert(
      fc.property(fc.oneof(inline, offchain), (envelope) => {
        const decoded = decodeEnvelope(encodeEnvelope(envelope));
        return (
          decoded !== null &&
          decoded.ver === envelope.ver &&
          decoded.kind === envelope.kind &&
          decoded.offchain === envelope.offchain &&
          decoded.body.length === envelope.body.length &&
          decoded.body.every((byte, index) => byte === envelope.body[index])
        );
      }),
      { numRuns: 10_000 },
    );
  });

  it("never throws on 10k random byte strings", () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 96 }), (bytes) => {
        const decoded = decodeEnvelope(bytes);
        return decoded === null || decoded.ver === 1;
      }),
      { numRuns: 10_000 },
    );
  });
});

function wrap(
  kind: (typeof EnvelopeKind)[keyof typeof EnvelopeKind],
  body: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(4 + body.length);
  out[0] = 0x01;
  out[1] = kind;
  out[2] = 0x01;
  out[3] = 0x00;
  out.set(body, 4);
  return out;
}
