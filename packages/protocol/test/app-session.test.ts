import { sha256 } from "@noble/hashes/sha2.js";
import { describe, expect, it } from "vitest";
import bindings from "../vectors/bindings.json" with { type: "json" };
import {
  APP_SESSION_DEFAULT_TTL_MS,
  APP_SESSION_DEVICE_SIGNATURE_BYTES,
  APP_SESSION_DOMAIN,
  APP_SESSION_GRANT_EXTENSION_TYPE,
  APP_SESSION_GRANT_TIME_SKEW_NS,
  APP_SESSION_GRANTOR_DEVICE,
  APP_SESSION_GRANTOR_WALLET,
  APP_SESSION_GROUP_EXTENSION_TYPE,
  APP_SESSION_HEADER,
  APP_SESSION_LEAF_MAX_BYTES,
  APP_SESSION_LEAF_MAX_GRANTS,
  APP_SESSION_MAX_TTL_MS,
  APP_SESSION_POP_BYTES,
  APP_SESSION_POP_DOMAIN,
  APP_SESSION_PREFIX,
  APP_SESSION_REVOKE_DOMAIN,
  APP_SESSION_REVOKE_HEADER,
  APP_SESSION_REVOKE_PREFIX,
  APP_SESSION_SCOPE,
  APP_SESSION_SERVICE_REVOKE_HEADER,
  APP_SESSION_SERVICE_REVOKE_PREFIX,
  DEVICE_CONTEXT_KEY_DOMAIN,
  DEVICE_RESET_HEADER,
  EMBED_SESSIONS_ENABLED,
  HISTORY_BACKUP_HEADER,
  MANAGE_DEVICES_HEADER,
  SESSION_CONTEXT_KEY_DOMAIN,
  WALLET_SIGNIN_HEADER,
  type AppSessionGrantFields,
  type AppSessionRevokeFields,
  type AppSessionServiceRevokeFields,
  ProtocolError,
  appSessionDeviceSigningBytes,
  appSessionGrantIssuedAtWithinSkew,
  appSessionLeafRenewalAppends,
  appSessionPopBytes,
  appSessionRenewalPreservesGrant,
  appSessionRevokeDeviceSigningBytes,
  appSessionStarRevocationCovers,
  appSessionTimeWithinSkew,
  buildAppSessionGrantText,
  buildAppSessionRevokeText,
  buildAppSessionServiceRevokeText,
  buildBindingText,
  decodeAppSessionLeafExtension,
  deriveDeviceId,
  encodeAppSessionCredential,
  encodeAppSessionIdentity,
  encodeAppSessionLeafExtension,
  governingAppSessionGrant,
  parseAppSessionCredential,
  parseAppSessionGrantText,
  parseAppSessionIdentity,
  parseAppSessionRevokeText,
  parseAppSessionServiceRevokeText,
  parseBindingText,
  parseDeviceIdentity,
  parseRevocationText,
  sessionContextKeySigningBytes,
  validateAppSessionLeafExtensions,
} from "../src/index.js";
import { hexToBytes } from "./hex.js";

const SESSION_SIGNING_KEY = "3b6a27bcceb6a42d62a3a8d02a6f0d73653215771de243a63ac048a18b59da29";
const SESSION_ID = deriveDeviceId(hexToBytes(SESSION_SIGNING_KEY));
const OTHER_SIGNING_KEY = "1111111111111111111111111111111111111111111111111111111111111111";
const CONTEXT_KEY = "aa".repeat(32);
const APP_ID = "dapp_0123456789abcdef0123456789abcdef";
const OTHER_APP_ID = "dapp_ffffffffffffffffffffffffffffffff";
const ACCOUNT = "0.0.9690555";
const ORIGIN = "https://hashpop.io";
const NONCE = "ab".repeat(16);
const REQUEST_ID = "cd".repeat(16);

const FOREIGN_HEADERS = [
  HISTORY_BACKUP_HEADER,
  WALLET_SIGNIN_HEADER,
  "gram: link device",
  "gram: revoke device",
  MANAGE_DEVICES_HEADER,
  DEVICE_RESET_HEADER,
  APP_SESSION_HEADER,
  APP_SESSION_REVOKE_HEADER,
  APP_SESSION_SERVICE_REVOKE_HEADER,
];

const FOREIGN_DOMAINS = [
  "gram/revoke/v1",
  "gram/login-device/v2",
  "gram/restore-device/v1",
  "gram/app-session/v1",
  "gram/app-session-revoke/v1",
  "gram/app-session-pop/v1",
  SESSION_CONTEXT_KEY_DOMAIN,
  DEVICE_CONTEXT_KEY_DOMAIN,
];

function grantInput(overrides: Partial<AppSessionGrantFields> = {}): AppSessionGrantFields {
  return {
    network: "mainnet",
    account: ACCOUNT,
    appId: APP_ID,
    origin: ORIGIN,
    sessionId: SESSION_ID,
    sessionSigningKeyHex: SESSION_SIGNING_KEY,
    sessionContextKeyHex: CONTEXT_KEY,
    scope: APP_SESSION_SCOPE,
    purpose: "new",
    firstIssuedAt: "2027-01-01T19:00:00Z",
    requestId: REQUEST_ID,
    grantor: "wallet",
    issuedAt: "2027-01-01T19:00:00Z",
    expiresAt: "2027-01-08T19:00:00Z",
    nonce: NONCE,
    ...overrides,
  };
}

function renewalInput(overrides: Partial<AppSessionGrantFields> = {}): AppSessionGrantFields {
  return grantInput({
    purpose: "renew",
    requestId: null,
    issuedAt: "2027-01-08T19:00:00Z",
    expiresAt: "2027-01-15T19:00:00Z",
    nonce: "ef".repeat(16),
    ...overrides,
  });
}

function revokeInput(overrides: Partial<AppSessionRevokeFields> = {}): AppSessionRevokeFields {
  return {
    network: "mainnet",
    account: ACCOUNT,
    appId: APP_ID,
    sessionId: SESSION_ID,
    grantor: "device:0123456789abcdef",
    issuedAt: "2027-01-02T10:00:00Z",
    nonce: NONCE,
    ...overrides,
  };
}

function serviceInput(
  overrides: Partial<AppSessionServiceRevokeFields> = {},
): AppSessionServiceRevokeFields {
  return {
    network: "mainnet",
    keyId: "0123456789abcdef",
    account: ACCOUNT,
    appId: APP_ID,
    sessionId: SESSION_ID,
    origin: null,
    reason: "consent-revoked",
    issuedAt: "2027-01-02T10:00:00Z",
    nonce: NONCE,
    ...overrides,
  };
}

function dummySig(length = APP_SESSION_DEVICE_SIGNATURE_BYTES): Uint8Array {
  return new Uint8Array(length).fill(7);
}

function dummyPop(): Uint8Array {
  return new Uint8Array(APP_SESSION_POP_BYTES).fill(9);
}

function writeU16be(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = (value >>> 8) & 0xff;
  bytes[offset + 1] = value & 0xff;
}

/** Encode `0xff02` bytes without sequence checks so the decoder can reject them. */
function handBuiltLeaf(
  entries: ReadonlyArray<{
    grantText: string;
    signature: Uint8Array;
    pop: Uint8Array;
    grantorKind?: number;
  }>,
): Uint8Array {
  const parts: Uint8Array[] = [];
  let total = 2;
  for (const entry of entries) {
    const text = new TextEncoder().encode(entry.grantText);
    const part = new Uint8Array(2 + text.length + 1 + 2 + entry.signature.length + entry.pop.length);
    writeU16be(part, 0, text.length);
    part.set(text, 2);
    const kindOffset = 2 + text.length;
    const parsed = parseAppSessionGrantText(entry.grantText);
    part[kindOffset] =
      entry.grantorKind ??
      (parsed?.grantor === "wallet" ? APP_SESSION_GRANTOR_WALLET : APP_SESSION_GRANTOR_DEVICE);
    const sigLenOffset = kindOffset + 1;
    writeU16be(part, sigLenOffset, entry.signature.length);
    part.set(entry.signature, sigLenOffset + 2);
    part.set(entry.pop, sigLenOffset + 2 + entry.signature.length);
    parts.push(part);
    total += part.length;
  }
  const out = new Uint8Array(total);
  out[0] = 1;
  out[1] = entries.length;
  let offset = 2;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function parsersReject(text: string): void {
  expect(parseAppSessionGrantText(text)).toBeNull();
  expect(parseAppSessionRevokeText(text)).toBeNull();
  expect(parseAppSessionServiceRevokeText(text)).toBeNull();
}

describe("app session flags and headers", () => {
  it("defaults the embed-sessions flag off and exports the signed-off headers", () => {
    expect(EMBED_SESSIONS_ENABLED).toBe(false);
    expect(APP_SESSION_HEADER).toBe("gram: app session v1");
    expect(APP_SESSION_PREFIX).toBe("gram: app session v1\n");
    expect(APP_SESSION_REVOKE_HEADER).toBe("gram: revoke app session v1");
    expect(APP_SESSION_REVOKE_PREFIX).toBe("gram: revoke app session v1\n");
    expect(APP_SESSION_SERVICE_REVOKE_HEADER).toBe("gram: service revoke app session v1");
    expect(APP_SESSION_SERVICE_REVOKE_PREFIX).toBe("gram: service revoke app session v1\n");
    expect(APP_SESSION_DOMAIN).toBe("gram/app-session/v1\n");
    expect(APP_SESSION_REVOKE_DOMAIN).toBe("gram/app-session-revoke/v1\n");
    expect(APP_SESSION_POP_DOMAIN).toBe("gram/app-session-pop/v1\n");
    expect(SESSION_CONTEXT_KEY_DOMAIN).toBe("gram/context/session-key/v1");
    expect(APP_SESSION_GRANT_EXTENSION_TYPE).toBe(0xff02);
    expect(APP_SESSION_GROUP_EXTENSION_TYPE).toBe(0xff03);
    expect(APP_SESSION_LEAF_MAX_GRANTS).toBe(4);
    expect(APP_SESSION_LEAF_MAX_BYTES).toBe(16 * 1024);
    expect(APP_SESSION_GRANTOR_WALLET).toBe(0);
    expect(APP_SESSION_GRANTOR_DEVICE).toBe(1);
    expect(APP_SESSION_MAX_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000);
    expect(APP_SESSION_DEFAULT_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });
});

describe("app session grant text", () => {
  it("round-trips the canonical grant vector", () => {
    const text = buildAppSessionGrantText(grantInput());
    expect(text.startsWith(APP_SESSION_PREFIX)).toBe(true);
    expect(text.endsWith("\n")).toBe(false);
    expect(text).toContain("session-context-key: " + CONTEXT_KEY);
    expect(text).toContain("request-id: " + REQUEST_ID);
    expect(text).toContain("first-issued-at: 2027-01-01T19:00:00Z");
    expect(parseAppSessionGrantText(text)).toEqual(grantInput());
    expect(parseAppSessionGrantText(buildAppSessionGrantText(grantInput({ sessionContextKeyHex: null, requestId: null })))?.sessionContextKeyHex).toBeNull();
  });

  it("accepts a 30-day lifetime and rejects one second more", () => {
    const exact = grantInput({
      issuedAt: "2027-01-01T00:00:00Z",
      firstIssuedAt: "2027-01-01T00:00:00Z",
      expiresAt: "2027-01-31T00:00:00Z",
    });
    expect(parseAppSessionGrantText(buildAppSessionGrantText(exact))?.expiresAt).toBe(
      "2027-01-31T00:00:00Z",
    );
    expect(() =>
      buildAppSessionGrantText(
        grantInput({
          issuedAt: "2027-01-01T00:00:00Z",
          firstIssuedAt: "2027-01-01T00:00:00Z",
          expiresAt: "2027-01-31T00:00:01Z",
        }),
      ),
    ).toThrow(ProtocolError);
  });

  it("rejects a renewal whose expires-at is more than 30 days after first-issued-at", () => {
    const renewal = renewalInput({
      firstIssuedAt: "2027-01-01T00:00:00Z",
      issuedAt: "2027-01-20T00:00:00Z",
      expiresAt: "2027-01-31T00:00:00Z",
    });
    expect(parseAppSessionGrantText(buildAppSessionGrantText(renewal))?.purpose).toBe("renew");
    expect(() =>
      buildAppSessionGrantText(
        renewalInput({
          firstIssuedAt: "2027-01-01T00:00:00Z",
          issuedAt: "2027-01-20T00:00:00Z",
          expiresAt: "2027-01-31T00:00:01Z",
        }),
      ),
    ).toThrow(ProtocolError);
  });

  it("rejects purpose new when first-issued-at differs from issued-at", () => {
    expect(() =>
      buildAppSessionGrantText(
        grantInput({
          purpose: "new",
          firstIssuedAt: "2027-01-01T18:00:00Z",
          issuedAt: "2027-01-01T19:00:00Z",
        }),
      ),
    ).toThrow(ProtocolError);
    const text = buildAppSessionGrantText(grantInput());
    expect(
      parseAppSessionGrantText(text.replace("first-issued-at: 2027-01-01T19:00:00Z", "first-issued-at: 2027-01-01T18:00:00Z")),
    ).toBeNull();
  });

  it("rejects malformed and non-canonical grants", () => {
    const text = buildAppSessionGrantText(grantInput());
    const cases = [
      `${text}\n`,
      `\n${text}`,
      text.replaceAll("\n", "\r\n"),
      text.replace("network: mainnet", "network: testnet"),
      text.replace("scope: chat:app-threads", "scope: chat:all"),
      text.replace("purpose: new", "purpose: renew"),
      text.replace("grantor: wallet", "grantor: Wallet"),
      text.replace(SESSION_SIGNING_KEY, SESSION_SIGNING_KEY.toUpperCase()),
      text.replace(`session-id: ${SESSION_ID}`, "session-id: 0000000000000000"),
      text.replace("origin: https://hashpop.io", "origin: https://hashpop.io/"),
      text.replace("origin: https://hashpop.io", "origin: http://hashpop.io"),
      text.replace("expires-at: 2027-01-08T19:00:00Z", "expires-at: 2027-01-01T19:00:00Z"),
      `${text}\ngram: link device`,
      text.replace("v: 1", "v: 2"),
      text + "\u00e9",
    ];
    for (const mutated of cases) {
      expect(parseAppSessionGrantText(mutated), mutated).toBeNull();
    }
  });
});

describe("app session revocation texts", () => {
  it("round-trips user and service revocation vectors", () => {
    const user = buildAppSessionRevokeText(revokeInput());
    expect(parseAppSessionRevokeText(user)).toEqual(revokeInput());
    expect(user.endsWith("\n")).toBe(false);
    const star = buildAppSessionRevokeText(revokeInput({ sessionId: "*" }));
    expect(parseAppSessionRevokeText(star)?.sessionId).toBe("*");

    const service = buildAppSessionServiceRevokeText(serviceInput());
    expect(parseAppSessionServiceRevokeText(service)).toEqual(serviceInput());
    const blocked = buildAppSessionServiceRevokeText(serviceInput({ reason: "owner-blocked" }));
    expect(parseAppSessionServiceRevokeText(blocked)?.reason).toBe("owner-blocked");
    const originRemoved = buildAppSessionServiceRevokeText(
      serviceInput({ reason: "origin-removed", origin: ORIGIN, sessionId: "*" }),
    );
    expect(parseAppSessionServiceRevokeText(originRemoved)?.origin).toBe(ORIGIN);
  });

  it("rejects service statements whose origin does not match the reason", () => {
    expect(() =>
      buildAppSessionServiceRevokeText(serviceInput({ reason: "origin-removed", origin: null })),
    ).toThrow(ProtocolError);
    expect(() =>
      buildAppSessionServiceRevokeText(serviceInput({ reason: "consent-revoked", origin: ORIGIN })),
    ).toThrow(ProtocolError);
    expect(() =>
      buildAppSessionServiceRevokeText(serviceInput({ reason: "owner-blocked", origin: ORIGIN })),
    ).toThrow(ProtocolError);
  });
});

describe("cross-rejection of headers and domains", () => {
  it("rejects every other gram header and domain", () => {
    const grant = buildAppSessionGrantText(grantInput());
    const revoke = buildAppSessionRevokeText(revokeInput());
    const service = buildAppSessionServiceRevokeText(serviceInput());
    expect(parseAppSessionGrantText(revoke)).toBeNull();
    expect(parseAppSessionGrantText(service)).toBeNull();
    expect(parseAppSessionRevokeText(grant)).toBeNull();
    expect(parseAppSessionRevokeText(service)).toBeNull();
    expect(parseAppSessionServiceRevokeText(grant)).toBeNull();
    expect(parseAppSessionServiceRevokeText(revoke)).toBeNull();

    for (const header of FOREIGN_HEADERS) {
      if (header !== APP_SESSION_HEADER) {
        expect(parseAppSessionGrantText(`${header}\n${grant.slice(grant.indexOf("\n") + 1)}`)).toBeNull();
      }
      if (header !== APP_SESSION_REVOKE_HEADER) {
        expect(parseAppSessionRevokeText(`${header}\n${revoke.slice(revoke.indexOf("\n") + 1)}`)).toBeNull();
      }
      if (header !== APP_SESSION_SERVICE_REVOKE_HEADER) {
        expect(
          parseAppSessionServiceRevokeText(`${header}\n${service.slice(service.indexOf("\n") + 1)}`),
        ).toBeNull();
      }
      parsersReject(`${header}\nv: 1\nnetwork: mainnet`);
    }
    for (const domain of FOREIGN_DOMAINS) {
      parsersReject(`${domain}\n${grant}`);
      parsersReject(domain);
    }

    expect(parseBindingText(grant)).toBeNull();
    expect(parseRevocationText(revoke)).toBeNull();
    expect(parseAppSessionGrantText(bindings.link.text)).toBeNull();
    expect(parseAppSessionRevokeText(bindings.revoke.text)).toBeNull();
    expect(parseAppSessionGrantText(buildBindingText({
      network: "mainnet",
      account: "0.0.12345",
      deviceId: bindings.link.deviceId,
      deviceSigningKeyHex: bindings.link.deviceSigningKeyHex,
      inboxTopic: bindings.link.inboxTopic,
      dirTopic: bindings.link.dirTopic,
      issuedAt: bindings.link.issuedAt,
      expiresAt: bindings.link.expiresAt,
      nonce: bindings.link.nonce,
    }))).toBeNull();
  });
});

describe("signing domains and session context key", () => {
  it("prefixes device signatures and hashes the grant for PoP", () => {
    const grant = buildAppSessionGrantText(grantInput());
    const signed = appSessionDeviceSigningBytes(grant);
    expect(new TextDecoder().decode(signed).startsWith(APP_SESSION_DOMAIN)).toBe(true);
    expect(new TextDecoder().decode(signed).slice(APP_SESSION_DOMAIN.length)).toBe(grant);
    const pop = appSessionPopBytes(grant);
    expect(new TextDecoder().decode(pop.subarray(0, APP_SESSION_POP_DOMAIN.length))).toBe(
      APP_SESSION_POP_DOMAIN,
    );
    expect(pop.length).toBe(APP_SESSION_POP_DOMAIN.length + 32);
    const digest = pop.subarray(APP_SESSION_POP_DOMAIN.length);
    expect(digest).toEqual(sha256(new TextEncoder().encode(grant)));
    expect(digest).not.toEqual(new Uint8Array(32));
    const revoke = buildAppSessionRevokeText(revokeInput());
    expect(new TextDecoder().decode(appSessionRevokeDeviceSigningBytes(revoke)).startsWith(APP_SESSION_REVOKE_DOMAIN)).toBe(
      true,
    );
    expect(() => appSessionDeviceSigningBytes(revoke)).toThrow(ProtocolError);
    expect(() => appSessionPopBytes(revoke)).toThrow(ProtocolError);
  });

  it("uses a session context-key domain distinct from the device domain", () => {
    const bytes = sessionContextKeySigningBytes({
      account: ACCOUNT,
      appId: APP_ID,
      sessionId: SESSION_ID,
      publicKeyHex: CONTEXT_KEY,
    });
    const payload = JSON.parse(new TextDecoder().decode(bytes)) as unknown[];
    expect(payload[0]).toBe(SESSION_CONTEXT_KEY_DOMAIN);
    expect(payload[0]).not.toBe(DEVICE_CONTEXT_KEY_DOMAIN);
    expect(payload).toEqual([
      "gram/context/session-key/v1",
      "hedera:mainnet",
      ACCOUNT,
      APP_ID,
      SESSION_ID,
      CONTEXT_KEY,
    ]);
  });
});

describe("renewal preservation and star revocation bound", () => {
  it("accepts a renewal that keeps first-issued-at, account, app, origin, and session key", () => {
    const original = grantInput();
    const renewal = renewalInput();
    expect(appSessionRenewalPreservesGrant(original, renewal)).toBe(true);
    expect(governingAppSessionGrant([original, renewal])?.expiresAt).toBe(renewal.expiresAt);
  });

  it("rejects a renewal that changes first-issued-at, account, app, origin, or session key", () => {
    const original = grantInput();
    expect(
      appSessionRenewalPreservesGrant(original, renewalInput({ firstIssuedAt: "2027-01-01T18:00:00Z" })),
    ).toBe(false);
    expect(appSessionRenewalPreservesGrant(original, renewalInput({ account: "0.0.1" }))).toBe(false);
    expect(appSessionRenewalPreservesGrant(original, renewalInput({ appId: OTHER_APP_ID }))).toBe(false);
    expect(
      appSessionRenewalPreservesGrant(original, renewalInput({ origin: "https://app2.example" })),
    ).toBe(false);
    const otherId = deriveDeviceId(hexToBytes(OTHER_SIGNING_KEY));
    expect(
      appSessionRenewalPreservesGrant(
        original,
        renewalInput({ sessionSigningKeyHex: OTHER_SIGNING_KEY, sessionId: otherId }),
      ),
    ).toBe(false);
    expect(
      appSessionRenewalPreservesGrant(original, renewalInput({ sessionId: "0000000000000000" })),
    ).toBe(false);
  });

  it("covers a renewed session with a later star revocation using first-issued-at", () => {
    const original = grantInput({
      firstIssuedAt: "2027-01-01T00:00:00Z",
      issuedAt: "2027-01-01T00:00:00Z",
      expiresAt: "2027-01-08T00:00:00Z",
    });
    const renewal = renewalInput({
      firstIssuedAt: "2027-01-01T00:00:00Z",
      issuedAt: "2027-01-08T00:00:00Z",
      expiresAt: "2027-01-15T00:00:00Z",
    });
    const star = revokeInput({ sessionId: "*", issuedAt: "2027-01-10T00:00:00Z" });
    expect(renewal.issuedAt > star.issuedAt).toBe(false);
    expect(appSessionStarRevocationCovers(original, star)).toBe(true);
    expect(appSessionStarRevocationCovers(renewal, star)).toBe(true);
    expect(governingAppSessionGrant([original, renewal])?.issuedAt).toBe(renewal.issuedAt);
  });

  it("does not let a renewal issued after the star revocation escape via issued-at", () => {
    const renewal = renewalInput({
      firstIssuedAt: "2027-01-01T00:00:00Z",
      issuedAt: "2027-01-12T00:00:00Z",
      expiresAt: "2027-01-19T00:00:00Z",
    });
    const star = {
      account: ACCOUNT,
      appId: APP_ID,
      sessionId: "*" as const,
      issuedAt: "2027-01-10T00:00:00Z",
    };
    expect(renewal.issuedAt > star.issuedAt).toBe(true);
    expect(appSessionStarRevocationCovers(renewal, star)).toBe(true);
  });

  it("covers a star revocation at the first-issued-at boundary and not one second later", () => {
    const onBoundary = grantInput({
      firstIssuedAt: "2027-01-10T00:00:00Z",
      issuedAt: "2027-01-10T00:00:00Z",
      expiresAt: "2027-01-17T00:00:00Z",
    });
    const afterBoundary = grantInput({
      firstIssuedAt: "2027-01-10T00:00:01Z",
      issuedAt: "2027-01-10T00:00:01Z",
      expiresAt: "2027-01-17T00:00:01Z",
    });
    const star = {
      account: ACCOUNT,
      appId: APP_ID,
      sessionId: "*" as const,
      issuedAt: "2027-01-10T00:00:00Z",
    };
    expect(appSessionStarRevocationCovers(onBoundary, star)).toBe(true);
    expect(appSessionStarRevocationCovers(afterBoundary, star)).toBe(false);
  });

  it("does not apply a star revocation to a session first issued after it", () => {
    const later = grantInput({
      firstIssuedAt: "2027-01-11T00:00:00Z",
      issuedAt: "2027-01-11T00:00:00Z",
      expiresAt: "2027-01-18T00:00:00Z",
    });
    expect(
      appSessionStarRevocationCovers(later, {
        account: ACCOUNT,
        appId: APP_ID,
        sessionId: "*",
        issuedAt: "2027-01-10T00:00:00Z",
      }),
    ).toBe(false);
    expect(
      appSessionStarRevocationCovers(grantInput(), {
        account: ACCOUNT,
        appId: APP_ID,
        sessionId: SESSION_ID,
        issuedAt: "2027-01-10T00:00:00Z",
      }),
    ).toBe(false);
  });
});

describe("ses credential identity", () => {
  it("encodes and parses /ses: credentials and full identities", () => {
    expect(encodeAppSessionCredential(APP_ID, SESSION_ID)).toBe(`/ses:${APP_ID}:${SESSION_ID}`);
    expect(parseAppSessionCredential(`/ses:${APP_ID}:${SESSION_ID}`)).toEqual({
      dappId: APP_ID,
      sessionId: SESSION_ID,
    });
    const identity = encodeAppSessionIdentity({
      network: "mainnet",
      account: ACCOUNT,
      dappId: APP_ID,
      sessionId: SESSION_ID,
    });
    expect(identity).toBe(`hedera:mainnet:${ACCOUNT}/ses:${APP_ID}:${SESSION_ID}`);
    expect(parseAppSessionIdentity(identity)?.sessionId).toBe(SESSION_ID);
    expect(parseAppSessionIdentity(`hedera:mainnet:${ACCOUNT}/dev:${SESSION_ID}`)).toBeNull();
    expect(parseDeviceIdentity(`hedera:mainnet:${ACCOUNT}/dev:${SESSION_ID}`)?.deviceId).toBe(SESSION_ID);
    expect(parseAppSessionCredential(`/dev:${SESSION_ID}`)).toBeNull();
    expect(() => encodeAppSessionCredential("dapp_zz", SESSION_ID)).toThrow(ProtocolError);
  });
});

describe("leaf grant extension codec", () => {
  it("round-trips a deterministic grant, signature, and PoP encoding", () => {
    const grantText = buildAppSessionGrantText(grantInput({ grantor: "device:0123456789abcdef" }));
    const encoded = encodeAppSessionLeafExtension({
      grants: [{ grantText, signature: dummySig(), pop: dummyPop() }],
    });
    const decoded = decodeAppSessionLeafExtension(encoded);
    expect(decoded?.grants).toHaveLength(1);
    expect(decoded?.grants[0]?.grantText).toBe(grantText);
    expect(decoded?.grants[0]?.signature).toEqual(dummySig());
    expect(decoded?.grants[0]?.pop).toEqual(dummyPop());
    expect(decoded?.grants[0]?.grantorKind).toBe(APP_SESSION_GRANTOR_DEVICE);
    expect(encoded[2 + 2 + grantText.length]).toBe(APP_SESSION_GRANTOR_DEVICE);
    expect(encodeAppSessionLeafExtension({
      grants: [{ grantText, signature: dummySig(), pop: dummyPop() }],
    })).toEqual(encoded);
  });

  it("accepts 4 grants and rejects a fifth", () => {
    const grants = [
      {
        grantText: buildAppSessionGrantText(
          grantInput({
            firstIssuedAt: "2027-01-01T00:00:00Z",
            issuedAt: "2027-01-01T00:00:00Z",
            expiresAt: "2027-01-08T00:00:00Z",
          }),
        ),
        signature: dummySig(80),
        pop: dummyPop(),
      },
      {
        grantText: buildAppSessionGrantText(
          renewalInput({
            firstIssuedAt: "2027-01-01T00:00:00Z",
            issuedAt: "2027-01-08T00:00:00Z",
            expiresAt: "2027-01-15T00:00:00Z",
            nonce: "11".repeat(16),
          }),
        ),
        signature: dummySig(80),
        pop: dummyPop(),
      },
      {
        grantText: buildAppSessionGrantText(
          renewalInput({
            firstIssuedAt: "2027-01-01T00:00:00Z",
            issuedAt: "2027-01-15T00:00:00Z",
            expiresAt: "2027-01-22T00:00:00Z",
            nonce: "22".repeat(16),
          }),
        ),
        signature: dummySig(80),
        pop: dummyPop(),
      },
      {
        grantText: buildAppSessionGrantText(
          renewalInput({
            firstIssuedAt: "2027-01-01T00:00:00Z",
            issuedAt: "2027-01-22T00:00:00Z",
            expiresAt: "2027-01-29T00:00:00Z",
            nonce: "33".repeat(16),
          }),
        ),
        signature: dummySig(80),
        pop: dummyPop(),
      },
    ];
    const encoded = encodeAppSessionLeafExtension({ grants });
    expect(decodeAppSessionLeafExtension(encoded)?.grants).toHaveLength(4);
    expect(encoded[1]).toBe(4);
    const fifth = {
      grantText: buildAppSessionGrantText(
        renewalInput({
          firstIssuedAt: "2027-01-01T00:00:00Z",
          issuedAt: "2027-01-29T00:00:00Z",
          expiresAt: "2027-01-31T00:00:00Z",
          nonce: "44".repeat(16),
        }),
      ),
      signature: dummySig(80),
      pop: dummyPop(),
    };
    expect(() => encodeAppSessionLeafExtension({ grants: [...grants, fifth] })).toThrow(ProtocolError);
    const tooMany = encoded.slice();
    tooMany[1] = 5;
    expect(decodeAppSessionLeafExtension(tooMany)).toBeNull();
  });

  it("accepts a 16 KiB extension and rejects 16 KiB plus one byte", () => {
    const grantText = buildAppSessionGrantText(grantInput());
    const base = encodeAppSessionLeafExtension({
      grants: [{ grantText, signature: dummySig(80), pop: dummyPop() }],
    });
    const pad = APP_SESSION_LEAF_MAX_BYTES - base.length;
    const exact = encodeAppSessionLeafExtension({
      grants: [{ grantText, signature: dummySig(80 + pad), pop: dummyPop() }],
    });
    expect(exact.length).toBe(APP_SESSION_LEAF_MAX_BYTES);
    expect(decodeAppSessionLeafExtension(exact)?.grants).toHaveLength(1);
    expect(() =>
      encodeAppSessionLeafExtension({
        grants: [{ grantText, signature: dummySig(81 + pad), pop: dummyPop() }],
      }),
    ).toThrow(ProtocolError);
    const over = new Uint8Array(APP_SESSION_LEAF_MAX_BYTES + 1);
    over.set(exact);
    expect(decodeAppSessionLeafExtension(over)).toBeNull();
  });

  it("rejects a grantorKind that does not match the grant text", () => {
    const grantText = buildAppSessionGrantText(grantInput());
    const encoded = encodeAppSessionLeafExtension({
      grants: [{ grantText, signature: dummySig(80), pop: dummyPop() }],
    });
    const kindOffset = 2 + 2 + grantText.length;
    expect(encoded[kindOffset]).toBe(APP_SESSION_GRANTOR_WALLET);
    const mismatched = encoded.slice();
    mismatched[kindOffset] = APP_SESSION_GRANTOR_DEVICE;
    expect(decodeAppSessionLeafExtension(mismatched)).toBeNull();
  });

  it("accepts a renewal that appends one grant and rejects a dropped original", () => {
    const original = {
      grantText: buildAppSessionGrantText(grantInput()),
      signature: dummySig(80),
      pop: dummyPop(),
    };
    const renewal = {
      grantText: buildAppSessionGrantText(renewalInput()),
      signature: dummySig(80),
      pop: dummyPop(),
    };
    const first = encodeAppSessionLeafExtension({ grants: [original] });
    const renewed = encodeAppSessionLeafExtension({ grants: [original, renewal] });
    expect(appSessionLeafRenewalAppends(first, renewed)).toBe(true);
    expect(appSessionLeafRenewalAppends(renewed, first)).toBe(false);
    const replaced = encodeAppSessionLeafExtension({
      grants: [
        {
          grantText: buildAppSessionGrantText(grantInput({ nonce: "99".repeat(16) })),
          signature: dummySig(80),
          pop: dummyPop(),
        },
      ],
    });
    expect(appSessionLeafRenewalAppends(first, replaced)).toBe(false);
  });

  it("rejects a renewal update that changes earlier grant text, signature, or PoP", () => {
    const original = {
      grantText: buildAppSessionGrantText(grantInput()),
      signature: dummySig(80),
      pop: dummyPop(),
    };
    const renewal = {
      grantText: buildAppSessionGrantText(renewalInput()),
      signature: dummySig(80),
      pop: dummyPop(),
    };
    const first = encodeAppSessionLeafExtension({ grants: [original] });
    const changedText = handBuiltLeaf([
      {
        grantText: buildAppSessionGrantText(grantInput({ nonce: "99".repeat(16) })),
        signature: original.signature,
        pop: original.pop,
      },
      renewal,
    ]);
    const changedSig = handBuiltLeaf([
      { ...original, signature: new Uint8Array(80).fill(1) },
      renewal,
    ]);
    const changedPop = handBuiltLeaf([
      { ...original, pop: new Uint8Array(APP_SESSION_POP_BYTES).fill(3) },
      renewal,
    ]);
    expect(decodeAppSessionLeafExtension(changedText)?.grants).toHaveLength(2);
    expect(appSessionLeafRenewalAppends(first, changedText)).toBe(false);
    expect(appSessionLeafRenewalAppends(first, changedSig)).toBe(false);
    expect(appSessionLeafRenewalAppends(first, changedPop)).toBe(false);
  });

  it("rejects hand-built leaves whose later grant shortens expiry, rewinds issued-at, or reuses a nonce", () => {
    const original = {
      grantText: buildAppSessionGrantText(
        grantInput({
          firstIssuedAt: "2027-01-01T00:00:00Z",
          issuedAt: "2027-01-01T00:00:00Z",
          expiresAt: "2027-01-08T00:00:00Z",
          nonce: "aa".repeat(16),
        }),
      ),
      signature: dummySig(80),
      pop: dummyPop(),
    };
    const renewal1 = {
      grantText: buildAppSessionGrantText(
        renewalInput({
          firstIssuedAt: "2027-01-01T00:00:00Z",
          issuedAt: "2027-01-08T00:00:00Z",
          expiresAt: "2027-01-21T00:00:00Z",
          nonce: "bb".repeat(16),
        }),
      ),
      signature: dummySig(80),
      pop: dummyPop(),
    };
    const shortened = {
      grantText: buildAppSessionGrantText(
        renewalInput({
          firstIssuedAt: "2027-01-01T00:00:00Z",
          issuedAt: "2027-01-10T00:00:00Z",
          expiresAt: "2027-01-11T00:00:00Z",
          nonce: "cc".repeat(16),
        }),
      ),
      signature: dummySig(80),
      pop: dummyPop(),
    };
    const reusedNonce = {
      grantText: buildAppSessionGrantText(
        renewalInput({
          firstIssuedAt: "2027-01-01T00:00:00Z",
          issuedAt: "2027-01-10T00:00:00Z",
          expiresAt: "2027-01-22T00:00:00Z",
          nonce: "aa".repeat(16),
        }),
      ),
      signature: dummySig(80),
      pop: dummyPop(),
    };
    const renewal2 = {
      grantText: buildAppSessionGrantText(
        renewalInput({
          firstIssuedAt: "2027-01-01T00:00:00Z",
          issuedAt: "2027-01-12T00:00:00Z",
          expiresAt: "2027-01-22T00:00:00Z",
          nonce: "dd".repeat(16),
        }),
      ),
      signature: dummySig(80),
      pop: dummyPop(),
    };
    const rewoundThird = {
      grantText: buildAppSessionGrantText(
        renewalInput({
          firstIssuedAt: "2027-01-01T00:00:00Z",
          issuedAt: "2027-01-09T00:00:00Z",
          expiresAt: "2027-01-23T00:00:00Z",
          nonce: "ee".repeat(16),
        }),
      ),
      signature: dummySig(80),
      pop: dummyPop(),
    };
    expect(decodeAppSessionLeafExtension(handBuiltLeaf([original, renewal1, shortened]))).toBeNull();
    expect(decodeAppSessionLeafExtension(handBuiltLeaf([original, renewal1, reusedNonce]))).toBeNull();
    expect(decodeAppSessionLeafExtension(handBuiltLeaf([original, renewal1, renewal2]))?.grants).toHaveLength(
      3,
    );
    expect(
      decodeAppSessionLeafExtension(handBuiltLeaf([original, renewal1, renewal2, rewoundThird])),
    ).toBeNull();
  });

  it("rejects a /ses: leaf whose grant account or session id does not match the credential", () => {
    const grantText = buildAppSessionGrantText(grantInput());
    const data = handBuiltLeaf([{ grantText, signature: dummySig(80), pop: dummyPop() }]);
    const matching = encodeAppSessionIdentity({
      network: "mainnet",
      account: ACCOUNT,
      dappId: APP_ID,
      sessionId: SESSION_ID,
    });
    const wrongAccount = encodeAppSessionIdentity({
      network: "mainnet",
      account: "0.0.1",
      dappId: APP_ID,
      sessionId: SESSION_ID,
    });
    const otherKey = "1111111111111111111111111111111111111111111111111111111111111111";
    const wrongSession = encodeAppSessionIdentity({
      network: "mainnet",
      account: ACCOUNT,
      dappId: APP_ID,
      sessionId: deriveDeviceId(hexToBytes(otherKey)),
    });
    const grantExt = { extensionType: APP_SESSION_GRANT_EXTENSION_TYPE, extensionData: data };
    expect(validateAppSessionLeafExtensions(matching, [grantExt])?.kind).toBe("session");
    expect(validateAppSessionLeafExtensions(wrongAccount, [grantExt])).toBeNull();
    expect(validateAppSessionLeafExtensions(wrongSession, [grantExt])).toBeNull();
  });

  it("rejects trailing bytes, truncated input, and a bad version", () => {
    const grantText = buildAppSessionGrantText(grantInput());
    const encoded = encodeAppSessionLeafExtension({
      grants: [{ grantText, signature: dummySig(80), pop: dummyPop() }],
    });
    const trailing = new Uint8Array(encoded.length + 1);
    trailing.set(encoded);
    trailing[encoded.length] = 0;
    expect(decodeAppSessionLeafExtension(trailing)).toBeNull();
    expect(decodeAppSessionLeafExtension(encoded.subarray(0, encoded.length - 1))).toBeNull();
    const badVersion = encoded.slice();
    badVersion[0] = 2;
    expect(decodeAppSessionLeafExtension(badVersion)).toBeNull();
  });

  it("requires exactly one grant extension on a /ses: leaf and none on a /dev: leaf", () => {
    const grantText = buildAppSessionGrantText(grantInput());
    const data = encodeAppSessionLeafExtension({
      grants: [{ grantText, signature: dummySig(80), pop: dummyPop() }],
    });
    const sessionId = encodeAppSessionIdentity({
      network: "mainnet",
      account: ACCOUNT,
      dappId: APP_ID,
      sessionId: SESSION_ID,
    });
    const deviceId = `hedera:mainnet:${ACCOUNT}/dev:${SESSION_ID}`;
    const grantExt = { extensionType: APP_SESSION_GRANT_EXTENSION_TYPE, extensionData: data };
    expect(validateAppSessionLeafExtensions(sessionId, [grantExt])?.kind).toBe("session");
    expect(validateAppSessionLeafExtensions(sessionId, [])).toBeNull();
    expect(validateAppSessionLeafExtensions(sessionId, [grantExt, grantExt])).toBeNull();
    expect(validateAppSessionLeafExtensions(deviceId, [])?.kind).toBe("device");
    expect(validateAppSessionLeafExtensions(deviceId, [grantExt])).toBeNull();
    const trailing = new Uint8Array(data.length + 1);
    trailing.set(data);
    expect(
      validateAppSessionLeafExtensions(sessionId, [
        { extensionType: APP_SESSION_GRANT_EXTENSION_TYPE, extensionData: trailing },
      ]),
    ).toBeNull();
  });

  it("allows issued-at exactly 5 min after validation and rejects one nanosecond later", () => {
    const validation = "1798826400.000000000";
    expect(appSessionGrantIssuedAtWithinSkew("2027-01-01T18:05:00Z", validation)).toBe(true);
    expect(appSessionGrantIssuedAtWithinSkew("2027-01-01T18:05:01Z", validation)).toBe(false);
    const validationNs = 1798826400n * 1_000_000_000n;
    expect(appSessionTimeWithinSkew(validationNs + APP_SESSION_GRANT_TIME_SKEW_NS, validationNs)).toBe(
      true,
    );
    expect(
      appSessionTimeWithinSkew(validationNs + APP_SESSION_GRANT_TIME_SKEW_NS + 1n, validationNs),
    ).toBe(false);
  });

  it("rejects a leaf whose renewal changes origin or first-issued-at", () => {
    const original = buildAppSessionGrantText(grantInput());
    const badOrigin = buildAppSessionGrantText(renewalInput({ origin: "https://app2.example" }));
    expect(() =>
      encodeAppSessionLeafExtension({
        grants: [
          { grantText: original, signature: dummySig(80), pop: dummyPop() },
          { grantText: badOrigin, signature: dummySig(80), pop: dummyPop() },
        ],
      }),
    ).toThrow(ProtocolError);
  });
});
