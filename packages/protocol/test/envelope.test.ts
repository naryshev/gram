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
  MAX_INLINE_BODY_BYTES,
  MAX_LEAVES,
  ProtocolError,
  CHUNK_SIZE,
  decodeEnvelope,
  encodeEnvelope,
  encodeOffchainPointer,
  decodeOffchainPointer,
  isValidLedgerSpan,
  maxOffchainBlobSize,
  verifyOffchainBlob,
} from "../src/index.js";
import { bytesToHex, hexToBytes } from "./hex.js";
import { Buffer } from "node:buffer";

const BLOB_ID = "A".repeat(22);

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
    expect(MAX_INLINE_BODY_BYTES).toBe(6140);
    expect(maxOffchainBlobSize(EnvelopeKind.MLS_APP)).toBe(MAX_BLOB_BODY);
    expect(maxOffchainBlobSize(EnvelopeKind.MLS_COMMIT)).toBe(MAX_BLOB_MLS);
    expect(maxOffchainBlobSize(EnvelopeKind.MLS_WELCOME)).toBe(MAX_BLOB_MLS);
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

  it("copies the body out of a Node Buffer", () => {
    const raw = Buffer.from("010100006869", "hex");
    const decoded = decodeEnvelope(raw);
    expect(decoded?.body).toEqual(Uint8Array.from([0x68, 0x69]));
    expect(Buffer.isBuffer(decoded?.body)).toBe(false);
    raw[4] = 0;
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
      blobId: BLOB_ID,
    });
    const overBody = encodeOffchainPointer({
      sha256: new Uint8Array(32).fill(0xab),
      size: MAX_BLOB_BODY + 1,
      blobId: BLOB_ID,
    });
    const mlsCap = encodeOffchainPointer({
      sha256: new Uint8Array(32).fill(0xcd),
      size: MAX_BLOB_MLS,
      blobId: BLOB_ID,
    });
    const overMls = encodeOffchainPointer({
      sha256: new Uint8Array(32).fill(0xcd),
      size: MAX_BLOB_MLS + 1,
      blobId: BLOB_ID,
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
    expect(() =>
      encodeEnvelope({
        ver: 1,
        kind: EnvelopeKind.KEY_BINDING,
        offchain: true,
        body: bodyCap,
      }),
    ).toThrow(ProtocolError);
  });

  it("rejects a zero-size pointer and a blob id that is not 22 base64url chars", () => {
    expect(() =>
      encodeOffchainPointer({ sha256: new Uint8Array(32), size: 0, blobId: BLOB_ID }),
    ).toThrow(ProtocolError);
    expect(() =>
      encodeOffchainPointer({ sha256: new Uint8Array(32), size: 1, blobId: "a" }),
    ).toThrow(ProtocolError);
    expect(decodeOffchainPointer(new Uint8Array(36))).toBeNull();
    const high = encodeOffchainPointer({
      sha256: new Uint8Array(32).fill(1),
      size: 4,
      blobId: BLOB_ID,
    });
    high[high.length - 1] = 0x80;
    expect(decodeOffchainPointer(high)).toBeNull();
    const decoded = decodeOffchainPointer(
      encodeOffchainPointer({ sha256: new Uint8Array(32).fill(2), size: 9, blobId: BLOB_ID }),
    );
    expect(decoded?.size).toBe(9);
    expect(decoded?.blobId).toBe(BLOB_ID);
    expect(verifyOffchainBlob(new Uint8Array(9), decoded!)).toBe(false);
    const blob = new Uint8Array(9).fill(7);
    const digest = new Uint8Array(32);
    // sha256 is filled with 2 above, so a real digest will not match. Length mismatch already failed.
    expect(verifyOffchainBlob(blob, { sha256: digest, size: blob.length, blobId: BLOB_ID })).toBe(
      false,
    );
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
    const inlineKind = fc.constantFrom(
      EnvelopeKind.MLS_APP,
      EnvelopeKind.MLS_COMMIT,
      EnvelopeKind.MLS_WELCOME,
      EnvelopeKind.KEY_BINDING,
      EnvelopeKind.KEY_REVOKE,
    );
    const offchainKind = fc.constantFrom(
      EnvelopeKind.MLS_APP,
      EnvelopeKind.MLS_COMMIT,
      EnvelopeKind.MLS_WELCOME,
    );
    const blobId = fc.constant(BLOB_ID);
    const inline = fc.record({
      ver: fc.constant(1 as const),
      kind: inlineKind,
      offchain: fc.constant(false),
      body: fc.uint8Array({ minLength: 1, maxLength: 120 }),
    });
    const offchain = fc
      .record({
        kind: offchainKind,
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

  it("checks a ledger span without accepting zero or an inverted range", () => {
    expect(isValidLedgerSpan(2, 4)).toBe(true);
    expect(isValidLedgerSpan(4, 4)).toBe(true);
    expect(isValidLedgerSpan(0, 1)).toBe(false);
    expect(isValidLedgerSpan(3, 2)).toBe(false);
    expect(isValidLedgerSpan(1.5, 2)).toBe(false);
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
