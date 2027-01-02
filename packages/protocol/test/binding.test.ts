import fc from "fast-check";
import { describe, expect, it } from "vitest";
import bindings from "../vectors/bindings.json" with { type: "json" };
import {
  type BindingInput,
  type Network,
  ProtocolError,
  buildBindingText,
  deriveDeviceId,
  parseBindingText,
} from "../src/index.js";
import { hexToBytes } from "./hex.js";

const SPEC_KEY = "3b6a27bcceb6a42d62a3a8d02a6f0d73653215771de243a63ac048a18b59da29";

function input(overrides: Partial<BindingInput> = {}): BindingInput {
  return {
    network: bindings.link.network as Network,
    account: bindings.link.account,
    deviceId: bindings.link.deviceId,
    deviceSigningKeyHex: bindings.link.deviceSigningKeyHex,
    inboxTopic: bindings.link.inboxTopic,
    dirTopic: bindings.link.dirTopic,
    issuedAt: bindings.link.issuedAt,
    expiresAt: bindings.link.expiresAt,
    nonce: bindings.link.nonce,
    ...overrides,
  };
}

describe("device id", () => {
  it("is the first 16 hex chars of SHA-256 of the raw 32-byte key", () => {
    expect(deriveDeviceId(hexToBytes(SPEC_KEY))).toBe("139e3940e64b5491");
    expect(deriveDeviceId(hexToBytes(SPEC_KEY))).not.toBe("3f9a1c2b7d4e5f60");
  });

  it("rejects a key that is not 32 bytes", () => {
    expect(() => deriveDeviceId(new Uint8Array(31))).toThrow(ProtocolError);
    expect(() => deriveDeviceId(new Uint8Array(33))).toThrow(ProtocolError);
  });
});

describe("binding text", () => {
  it("round-trips the spec v0.3.1 example and rejects a mismatched device-id", () => {
    expect(buildBindingText(input())).toBe(bindings.link.text);
    expect(parseBindingText(bindings.link.text)).toEqual(input());
    expect(bindings.link.text.endsWith("\n")).toBe(false);
    expect(bindings.link.text.includes("\r")).toBe(false);
    expect(new TextEncoder().encode(bindings.link.text).length).toBeLessThanOrEqual(600);
    expect(parseBindingText(bindings.illustrativeLinkRejected)).toBeNull();
    expect(() => buildBindingText(input({ deviceId: "3f9a1c2b7d4e5f60" }))).toThrow(ProtocolError);
  });

  it("accepts a lifetime of exactly 180 days and rejects one second more", () => {
    const exact = input({
      issuedAt: "2026-01-01T00:00:00Z",
      expiresAt: "2026-06-30T00:00:00Z",
    });
    expect(parseBindingText(buildBindingText(exact))?.expiresAt).toBe("2026-06-30T00:00:00Z");
    expect(() =>
      buildBindingText(
        input({ issuedAt: "2026-01-01T00:00:00Z", expiresAt: "2026-06-30T00:00:01Z" }),
      ),
    ).toThrow(ProtocolError);
    expect(() =>
      buildBindingText(
        input({ issuedAt: "2026-01-01T00:00:00Z", expiresAt: "2026-01-01T00:00:00Z" }),
      ),
    ).toThrow(ProtocolError);
  });

  it("rejects malformed variants", () => {
    const text = bindings.link.text;
    const cases = [
      text.replaceAll("\n", "\r\n"),
      `${text}\n`,
      `\n${text}`,
      text.replace("network: testnet\naccount: 0.0.12345", "account: 0.0.12345\nnetwork: testnet"),
      text.replace("network: testnet", "network: testnet\nnetwork: testnet"),
      text.replace("network: testnet", "net: testnet"),
      text.replace("network: testnet", "network: Testnet"),
      text.replace("network: testnet", "network: mainnet "),
      text.replace(SPEC_KEY, SPEC_KEY.toUpperCase()),
      text.replace("139e3940e64b5491", "139e3940e64b5491".toUpperCase()),
      text.replace("0.0.12345", "0.0.012345"),
      text.replace("0.0.12345", "hedera:testnet:0.0.12345"),
      text.replace("2026-12-10T18:00:00Z", "2026-12-10T18:00:00.000Z"),
      text.replace("2026-12-10T18:00:00Z", "2026-12-10T18:00:00+00:00"),
      text.replace("2026-12-10T18:00:00Z", "2026-02-29T18:00:00Z"),
      text.replace("9f2c1d0e5a7b4c3d8e6f1a2b3c4d5e6f", "9f2c1d0e5a7b4c3d8e6f1a2b3c4d5e6"),
      text.replace("9f2c1d0e5a7b4c3d8e6f1a2b3c4d5e6f", "9F2C1D0E5A7B4C3D8E6F1A2B3C4D5E6F"),
      text.replace("testnet", "testnét"),
      text.replace("\n\nSigning", "\nSigning"),
      text.replace("transaction.", "transaction. "),
      "",
    ];
    for (const [index, variant] of cases.entries()) {
      expect(parseBindingText(variant), `case ${index}`).toBeNull();
    }
  });

  it("caps each Hedera id component at int64", () => {
    const max = buildBindingText(input({ account: "0.0.9223372036854775807" }));
    expect(parseBindingText(max)?.account).toBe("0.0.9223372036854775807");
    expect(() => buildBindingText(input({ account: "0.0.9223372036854775808" }))).toThrow(
      ProtocolError,
    );
    expect(() => buildBindingText(input({ account: `0.0.${"9".repeat(20)}` }))).toThrow(
      ProtocolError,
    );
    expect(() => buildBindingText(input({ dirTopic: `0.0.${"1".repeat(40)}` }))).toThrow(
      ProtocolError,
    );
  });

  it("accepts mainnet, previewnet, and a leap-year date", () => {
    for (const network of ["mainnet", "previewnet"] as const) {
      const built = buildBindingText(input({ network }));
      expect(parseBindingText(built)?.network).toBe(network);
    }
    const leap = buildBindingText(
      input({ issuedAt: "2024-02-29T00:00:00Z", expiresAt: "2024-03-01T00:00:00Z" }),
    );
    expect(parseBindingText(leap)?.issuedAt).toBe("2024-02-29T00:00:00Z");
  });

  it("round-trips 1k generated bindings and rejects a flipped device-id nibble", () => {
    const hedera = fc
      .tuple(
        fc.constant(0),
        fc.constant(0),
        fc.integer({ min: 0, max: 1_000_000 }),
      )
      .map(([shard, realm, num]) => `${shard}.${realm}.${num}`);
    expect(() => buildBindingText(input({ dirTopic: "0.1.0" }))).toThrow(ProtocolError);
    expect(() => buildBindingText(input({ account: "1.0.1" }))).toThrow(ProtocolError);
    fc.assert(
      fc.property(
        fc.record({
          network: fc.constantFrom("mainnet" as const, "testnet" as const, "previewnet" as const),
          account: hedera,
          inboxTopic: hedera,
          dirTopic: hedera,
          key: fc.uint8Array({ minLength: 32, maxLength: 32 }),
          nonce: fc.uint8Array({ minLength: 16, maxLength: 16 }),
          extraDays: fc.integer({ min: 1, max: 180 }),
        }),
        (value) => {
          const issued = Date.parse("2026-01-01T00:00:00Z");
          const binding: BindingInput = {
            network: value.network,
            account: value.account,
            deviceId: deriveDeviceId(value.key),
            deviceSigningKeyHex: bytesToHexLocal(value.key),
            inboxTopic: value.inboxTopic,
            dirTopic: value.dirTopic,
            issuedAt: "2026-01-01T00:00:00Z",
            expiresAt: stamp(issued + value.extraDays * 86_400_000),
            nonce: bytesToHexLocal(value.nonce),
          };
          const text = buildBindingText(binding);
          const parsed = parseBindingText(text);
          if (parsed === null || text !== buildBindingText(parsed)) return false;
          const tampered = text.replace(binding.deviceId, "0000000000000000");
          return parseBindingText(tampered) === null;
        },
      ),
      { numRuns: 1_000 },
    );
  });
});

function stamp(ms: number): string {
  const date = new Date(ms);
  const pad = (n: number) => n.toString().padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}Z`;
}

function bytesToHexLocal(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
