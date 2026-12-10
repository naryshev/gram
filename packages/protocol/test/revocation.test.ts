import { describe, expect, it } from "vitest";
import bindings from "../vectors/bindings.json" with { type: "json" };
import {
  DEVICE_REVOKE_DOMAIN,
  type Network,
  type RevocationInput,
  buildRevocationText,
  deviceRevokeSigningBytes,
  parseBindingText,
  parseRevocationText,
} from "../src/index.js";

function input(): RevocationInput {
  return {
    network: bindings.revoke.network as Network,
    account: bindings.revoke.account,
    deviceId: bindings.revoke.deviceId,
    deviceSigningKeyHex: bindings.revoke.deviceSigningKeyHex,
    dirTopic: bindings.revoke.dirTopic,
    issuedAt: bindings.revoke.issuedAt,
    nonce: bindings.revoke.nonce,
  };
}

describe("revocation text", () => {
  it("round-trips the corrected §4.9 example", () => {
    expect(buildRevocationText(input())).toBe(bindings.revoke.text);
    expect(parseRevocationText(bindings.revoke.text)).toEqual(input());
    expect(bindings.revoke.text.endsWith("\n")).toBe(false);
    expect(new TextEncoder().encode(bindings.revoke.text).length).toBeLessThanOrEqual(600);
  });

  it("rejects a link-device text and a CRLF revocation", () => {
    expect(parseRevocationText(bindings.link.text)).toBeNull();
    expect(parseBindingText(bindings.revoke.text)).toBeNull();
    expect(parseRevocationText(bindings.revoke.text.replaceAll("\n", "\r\n"))).toBeNull();
    expect(parseRevocationText(`${bindings.revoke.text}\n`)).toBeNull();
  });

  it("builds the device-signed domain-separated input", () => {
    const text = bindings.revoke.text;
    const bytes = deviceRevokeSigningBytes(text);
    const prefix = new TextEncoder().encode(DEVICE_REVOKE_DOMAIN);
    expect(DEVICE_REVOKE_DOMAIN).toBe("gram/revoke/v1\n");
    expect(bytes.subarray(0, prefix.length)).toEqual(prefix);
    expect(new TextDecoder().decode(bytes.subarray(prefix.length))).toBe(text);
    expect(() => deviceRevokeSigningBytes(bindings.link.text)).toThrow();
    expect(() => deviceRevokeSigningBytes("gram: revoke device")).toThrow();
  });
});
