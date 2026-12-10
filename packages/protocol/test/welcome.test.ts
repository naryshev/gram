import { describe, expect, it } from "vitest";
import { MAX_BLOB_MLS, ProtocolError, decodeWelcomeBody, encodeWelcomeBody } from "../src/index.js";

describe("MLS_WELCOME body", () => {
  it("round-trips topic, welcome bytes, and an opaque ratchet tree", () => {
    const body = {
      topicId: "0.0.123",
      welcome: new Uint8Array([0x01, 0x02]),
      ratchetTree: new Uint8Array([0x01, 0x00, 0xff]),
    };
    const bytes = encodeWelcomeBody(body);
    expect(bytes[0]).toBe(7);
    expect(decodeWelcomeBody(bytes)).toEqual(body);
    const emptyTree = encodeWelcomeBody({ ...body, ratchetTree: new Uint8Array() });
    expect(decodeWelcomeBody(emptyTree)?.ratchetTree.length).toBe(0);
  });

  it("rejects truncated, empty, and non-id topics", () => {
    expect(decodeWelcomeBody(new Uint8Array())).toBeNull();
    expect(decodeWelcomeBody(new Uint8Array([0]))).toBeNull();
    const encoded = encodeWelcomeBody({
      topicId: "0.0.1",
      welcome: new Uint8Array([9]),
      ratchetTree: new Uint8Array([1, 2]),
    });
    expect(decodeWelcomeBody(encoded.subarray(0, 10))).toBeNull();
    encoded[1 + 5] = 0;
    encoded[1 + 5 + 1] = 0;
    encoded[1 + 5 + 2] = 0;
    encoded[1 + 5 + 3] = 0;
    expect(decodeWelcomeBody(encoded)).toBeNull();
    expect(() =>
      encodeWelcomeBody({
        topicId: "0.0.01",
        welcome: new Uint8Array([1]),
        ratchetTree: new Uint8Array(),
      }),
    ).toThrow(ProtocolError);
    expect(() =>
      encodeWelcomeBody({
        topicId: "0.0.1",
        welcome: new Uint8Array(),
        ratchetTree: new Uint8Array([1]),
      }),
    ).toThrow(ProtocolError);
  });

  it("rejects a body over the 8 MB MLS cap", () => {
    expect(decodeWelcomeBody(new Uint8Array(MAX_BLOB_MLS + 1))).toBeNull();
    expect(() =>
      encodeWelcomeBody({
        topicId: "0.0.1",
        welcome: new Uint8Array(MAX_BLOB_MLS),
        ratchetTree: new Uint8Array(),
      }),
    ).toThrow(ProtocolError);
  });
});
