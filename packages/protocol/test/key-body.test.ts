import { describe, expect, it } from "vitest";
import bindings from "../vectors/bindings.json" with { type: "json" };
import {
  EnvelopeKind,
  MAX_INLINE_BODY_BYTES,
  decodeEnvelope,
  decodeKeyBindingBody,
  decodeKeyRevokeBody,
  encodeBase64Url,
  encodeEnvelope,
  encodeKeyBindingBody,
  encodeKeyRevokeBody,
} from "../src/index.js";

const walletSig = encodeBase64Url(new Uint8Array([0, 1, 2, 3, 250, 251, 252, 253]));
const deviceSig = encodeBase64Url(new Uint8Array(64).map((_, index) => (index * 3 + 1) & 0xff));

describe("KEY_BINDING body", () => {
  it("round-trips canonical JSON and rejects reordered keys, whitespace, and a BOM", () => {
    const body = {
      v: 1 as const,
      kt: "ed25519" as const,
      text: bindings.link.text,
      sig: walletSig,
    };
    const bytes = encodeKeyBindingBody(body);
    const json = new TextDecoder().decode(bytes);
    expect(json).toBe(JSON.stringify(body));
    expect(json.includes("\n")).toBe(false);
    expect(decodeKeyBindingBody(bytes)).toEqual(body);

    const reordered = JSON.stringify({ sig: body.sig, text: body.text, kt: body.kt, v: body.v });
    expect(decodeKeyBindingBody(new TextEncoder().encode(reordered))).toBeNull();
    const pretty = JSON.stringify({ v: 1, kt: "ecdsa", text: body.text, sig: body.sig }, null, 2);
    expect(decodeKeyBindingBody(new TextEncoder().encode(pretty))).toBeNull();
    const bom = new Uint8Array(bytes.length + 3);
    bom.set([0xef, 0xbb, 0xbf]);
    bom.set(bytes, 3);
    expect(decodeKeyBindingBody(bom)).toBeNull();
    expect(
      decodeKeyBindingBody(new TextEncoder().encode(json.replace('"v":1', '"v":1.0'))),
    ).toBeNull();
    expect(
      decodeKeyBindingBody(new TextEncoder().encode(json.replace('"ed25519"', '"\\u0065d25519"'))),
    ).toBeNull();
  });

  it("rejects duplicate keys, unknown keys, bad signatures, and a bad text", () => {
    const text = JSON.stringify(bindings.link.text);
    const sig = JSON.stringify(walletSig);
    expect(
      decodeKeyBindingBody(
        new TextEncoder().encode(`{"v":1,"kt":"ed25519","kt":"ecdsa","text":${text},"sig":${sig}}`),
      ),
    ).toBeNull();
    const extra = JSON.parse(
      JSON.stringify({ v: 1, kt: "ed25519", text: bindings.link.text, sig: walletSig }),
    ) as Record<string, unknown>;
    extra.extra = true;
    expect(decodeKeyBindingBody(new TextEncoder().encode(JSON.stringify(extra)))).toBeNull();
    expect(
      decodeKeyBindingBody(
        new TextEncoder().encode(
          JSON.stringify({ v: "1", kt: "ed25519", text: bindings.link.text, sig: walletSig }),
        ),
      ),
    ).toBeNull();
    expect(
      decodeKeyBindingBody(
        new TextEncoder().encode(
          JSON.stringify({ v: 1, kt: "ED25519", text: bindings.link.text, sig: walletSig }),
        ),
      ),
    ).toBeNull();
    expect(
      decodeKeyBindingBody(
        new TextEncoder().encode(
          JSON.stringify({
            v: 1,
            kt: "ed25519",
            text: bindings.link.text,
            sig: "0011223344556677",
          }),
        ),
      ),
    ).toBeNull();
    expect(
      decodeKeyBindingBody(
        new TextEncoder().encode(
          JSON.stringify({ v: 1, kt: "ed25519", text: bindings.link.text, sig: `${walletSig}=` }),
        ),
      ),
    ).toBeNull();
    expect(
      decodeKeyBindingBody(
        new TextEncoder().encode(
          JSON.stringify({ v: 1, kt: "ed25519", text: "not a binding", sig: walletSig }),
        ),
      ),
    ).toBeNull();
    expect(decodeKeyBindingBody(new Uint8Array([0xff, 0xfe]))).toBeNull();
    expect(decodeKeyBindingBody(new Uint8Array(MAX_INLINE_BODY_BYTES + 1))).toBeNull();
  });

  it("survives envelope framing", () => {
    const body = encodeKeyBindingBody({
      v: 1,
      kt: "ed25519",
      text: bindings.link.text,
      sig: walletSig,
    });
    const decoded = decodeEnvelope(
      encodeEnvelope({ ver: 1, kind: EnvelopeKind.KEY_BINDING, offchain: false, body }),
    );
    expect(decodeKeyBindingBody(decoded?.body ?? new Uint8Array())?.text).toBe(bindings.link.text);
  });
});

describe("KEY_REVOKE body", () => {
  const text = bindings.revoke.text;

  it("round-trips wallet and device variants", () => {
    const wallet = encodeKeyRevokeBody({ v: 1, by: "wallet", kt: "ecdsa", text, sig: walletSig });
    expect(new TextDecoder().decode(wallet)).toBe(
      JSON.stringify({ v: 1, by: "wallet", kt: "ecdsa", text, sig: walletSig }),
    );
    expect(decodeKeyRevokeBody(wallet)).toEqual({
      v: 1,
      by: "wallet",
      kt: "ecdsa",
      text,
      sig: walletSig,
    });

    const signer = "abcdef0123456789";
    const device = encodeKeyRevokeBody({
      v: 1,
      by: "device",
      signerDeviceId: signer,
      text,
      sig: deviceSig,
    });
    expect(decodeKeyRevokeBody(device)).toEqual({
      v: 1,
      by: "device",
      signerDeviceId: signer,
      text,
      sig: deviceSig,
    });
    expect(signer).not.toBe(bindings.revoke.deviceId);
  });

  it("rejects a short device signature, a bad signer id, and mixed fields", () => {
    expect(
      decodeKeyRevokeBody(
        new TextEncoder().encode(
          JSON.stringify({
            v: 1,
            by: "device",
            signerDeviceId: "abcdef0123456789",
            text,
            sig: walletSig,
          }),
        ),
      ),
    ).toBeNull();
    expect(
      decodeKeyRevokeBody(
        new TextEncoder().encode(
          JSON.stringify({
            v: 1,
            by: "device",
            signerDeviceId: "ABCDEF0123456789",
            text,
            sig: deviceSig,
          }),
        ),
      ),
    ).toBeNull();
    expect(
      decodeKeyRevokeBody(
        new TextEncoder().encode(
          JSON.stringify({
            v: 1,
            by: "wallet",
            signerDeviceId: "abcdef0123456789",
            text,
            sig: walletSig,
          }),
        ),
      ),
    ).toBeNull();
    expect(
      decodeKeyRevokeBody(
        new TextEncoder().encode(
          JSON.stringify({
            v: 1,
            by: "device",
            kt: "ed25519",
            signerDeviceId: "abcdef0123456789",
            text,
            sig: deviceSig,
          }),
        ),
      ),
    ).toBeNull();
    expect(
      decodeKeyRevokeBody(
        new TextEncoder().encode(JSON.stringify({ v: 1, by: "stranger", text, sig: walletSig })),
      ),
    ).toBeNull();
    expect(
      decodeKeyRevokeBody(
        new TextEncoder().encode(
          JSON.stringify({
            v: 1,
            by: "wallet",
            kt: "ed25519",
            text: bindings.link.text,
            sig: walletSig,
          }),
        ),
      ),
    ).toBeNull();
  });

  it("frames a device revoke inside an envelope", () => {
    const body = encodeKeyRevokeBody({
      v: 1,
      by: "device",
      signerDeviceId: "abcdef0123456789",
      text,
      sig: deviceSig,
    });
    const decoded = decodeEnvelope(
      encodeEnvelope({ ver: 1, kind: EnvelopeKind.KEY_REVOKE, offchain: false, body }),
    );
    expect(decodeKeyRevokeBody(decoded?.body ?? new Uint8Array())?.by).toBe("device");
  });
});
