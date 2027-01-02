import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  DEVICE_LOGIN_PROOF_PREFIX,
  WALLET_SIGNIN_BINDING_LIFETIME_MS,
  isoSeconds,
  EnvelopeKind,
  buildManageDevicesListText,
  buildBindingText,
  buildWalletSigninMessage,
  deriveDeviceId,
  encodeBase64Url,
  encodeEnvelope,
  encodeKeyBindingBody,
  encodeKeyRevokeBody,
  type WalletSigninMessageFields,
} from "@gram/protocol";
import { createChatService } from "../src/lib/chat-service.js";
import {
  DeviceCapReachedError,
  WalletLoginNoResponseError,
  WalletLoginRejectedError,
  WalletSigninMismatchError,
  validateWalletSigninChallenge,
} from "../src/lib/wallet-signin-v2.js";
import {
  applyDirectoryMessage,
  verifyDeviceRevocation,
  verifyDirectoryBinding,
} from "../src/lib/directory.js";
import { sessionForStoredAccount } from "../src/lib/multi-account.js";
import { LiveDirectory } from "../src/lib/live-directory.js";
import { memoryKeyStore as createMemoryKeyStore } from "@gram/crypto";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import type { WalletConnector } from "../src/adapters/interfaces.js";
import {
  WALLET_SIGN_REJECTED_MESSAGE,
  WALLET_SIGN_TIMEOUT_MESSAGE,
} from "../src/adapters/wallet-connect.js";
import { DeviceCapPanel } from "../src/components/DeviceCapPanel.js";
import { RuntimeProvider } from "../src/components/RuntimeProvider.js";

const KEY_AA_BYTES = ed25519.getPublicKey(new Uint8Array(32).fill(1));
const KEY_BB_BYTES = ed25519.getPublicKey(new Uint8Array(32).fill(2));
const KEY_CC_BYTES = ed25519.getPublicKey(new Uint8Array(32).fill(3));
const KEY_EE_BYTES = ed25519.getPublicKey(new Uint8Array(32).fill(4));
const KEY_FF_BYTES = ed25519.getPublicKey(new Uint8Array(32).fill(5));
const KEY_AA = hexOf(KEY_AA_BYTES);
const KEY_BB = hexOf(KEY_BB_BYTES);
const KEY_CC = hexOf(KEY_CC_BYTES);
const KEY_EE = hexOf(KEY_EE_BYTES);
const KEY_FF = hexOf(KEY_FF_BYTES);
const DEV_AA = deriveDeviceId(KEY_AA_BYTES);
const DEV_BB = deriveDeviceId(KEY_BB_BYTES);
const DEV_CC = deriveDeviceId(KEY_CC_BYTES);
const DEV_EE = deriveDeviceId(KEY_EE_BYTES);
const DEV_FF = deriveDeviceId(KEY_FF_BYTES);

function hexOf(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function makeTestSession(opts: {
  accountId: string;
  signLogin?: (msg: string) => Promise<{ signatureMapB64url: string }>;
  signManageDevices?: (msg: string) => Promise<{ signatureMapB64url: string }>;
  signMessage?: (msg: string) => Promise<{ signatureMapB64url: string }>;
}) {
  const base = createMemorySession({
    accountId: opts.accountId,
    ...(opts.signMessage ? { signMessage: opts.signMessage } : {}),
  });
  return Object.assign(base, {
    ...(opts.signLogin ? { signLogin: opts.signLogin } : {}),
    ...(opts.signManageDevices ? { signManageDevices: opts.signManageDevices } : {}),
  });
}

function makeWallet(accountId: string) {
  const priv = ed25519.utils.randomSecretKey();
  const pub = ed25519.getPublicKey(priv);
  const pubHex = hexOf(pub);
  const signBytes = (text: string) => {
    const prefixed = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
    return encodeBase64Url(ed25519.sign(prefixed, priv));
  };
  return { accountId, priv, pub, pubHex, signBytes };
}

function makeMirror(wallets: Record<string, { pubHex: string }>): MirrorClient {
  return {
    async getAccount(accountId: string) {
      const w = wallets[accountId];
      if (!w) return null;
      return {
        accountId,
        keyHex: w.pubHex,
        keyType: "ED25519" as const,
        balanceTinybars: 0n,
      };
    },
    async getTransaction() {
      return null;
    },
    async getTopicMessages() {
      return [];
    },
  } as unknown as MirrorClient;
}

function fakeJwt(expOffsetSec = 600): string {
  const header = encodeBase64Url(new TextEncoder().encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = encodeBase64Url(
    new TextEncoder().encode(
      JSON.stringify({ exp: Math.floor(Date.now() / 1000) + expOffsetSec }),
    ),
  );
  return `${header}.${payload}.sig`;
}

function createV2Relay(options: {
  account: string;
  dirTopic?: string;
  inboxTopic?: string;
  domain?: string;
  capOnChallenge?: boolean;
  capOnVerifyWithDevices?: { deviceId: string; inboxTopic: string; linkedAt: string }[];
  tamperChallenge?: (msg: WalletSigninMessageFields) => WalletSigninMessageFields;
  existingDevices?: {
    deviceId: string;
    deviceSigningKeyHex: string;
    inboxTopic: string;
    bindingText: string;
    bindingSig: string;
  }[];
}) {
  const dirTopic = options.dirTopic ?? "0.0.8888";
  const inboxTopic = options.inboxTopic ?? "0.0.9999";
  const domain = options.domain ?? "app.usegram.app";
  const counts = {
    v2Challenge: 0,
    v2Verify: 0,
    v1Prepare: 0,
    v1Register: 0,
    v1AuthChallenge: 0,
    v1AuthToken: 0,
    manageList: 0,
  };
  let lastChallenge: {
    nonce: string;
    message: string;
    deviceId: string;
    revokeDeviceId: string | null;
    expiresAt: string;
  } | null = null;
  let lastVerifyBody: Record<string, unknown> | null = null;
  let capOnChallenge = options.capOnChallenge ?? false;
  const activeDevices = [...(options.existingDevices ?? [])];

  const fetchImpl: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const path = url.pathname;
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });

    if (path === `/v1/directory/${options.account}`) {
      return json({
        devices: activeDevices.map((d, idx) => ({
          deviceId: d.deviceId,
          status: "active",
          binding: { text: d.bindingText, sig: d.bindingSig, keyType: "ed25519" },
          hcs: { topicId: dirTopic, sequence: idx + 1, consensusTimestamp: "1700000000.000000001" },
        })),
        inboxTopics: Object.fromEntries(activeDevices.map((d) => [d.deviceId, d.inboxTopic])),
      });
    }

    if (path === "/v1/auth/wallet/challenge" && req.method === "POST") {
      counts.v2Challenge += 1;
      const body = (await req.json()) as {
        account: string;
        devicePubKey: string;
        revokeDeviceId?: string;
      };
      if (capOnChallenge && !body.revokeDeviceId) {
        // Backend #115: bare 409 with NO devices[]
        return json({ error: { code: "DEVICE_CAP", message: "Device limit reached (5 active devices)." } }, 409);
      }
      const pubBytes = Uint8Array.from(
        atob(body.devicePubKey.replace(/-/g, "+").replace(/_/g, "/")),
        (c) => c.charCodeAt(0),
      );
      const deviceId = deriveDeviceId(pubBytes);
      const issuedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
      const expiresAt = new Date(Date.now() + 300_000).toISOString().replace(/\.\d{3}Z$/, "Z");
      const nonce = "22".repeat(16);
      const revokeTarget = body.revokeDeviceId
        ? activeDevices.find((d) => d.deviceId === body.revokeDeviceId)
        : null;
      const bindingExpiresAt = isoSeconds(new Date(Date.parse(issuedAt) + WALLET_SIGNIN_BINDING_LIFETIME_MS));
      let fields: WalletSigninMessageFields = {
        account: body.account,
        deviceId,
        deviceSigningKeyHex: hexOf(pubBytes),
        inboxTopic,
        dirTopic,
        domain,
        network: "mainnet",
        issuedAt,
        authExpiresAt: expiresAt,
        expiresAt: bindingExpiresAt,
        nonce,
        revokeDeviceId: body.revokeDeviceId ?? null,
        revokeDeviceSigningKeyHex: revokeTarget?.deviceSigningKeyHex ?? (body.revokeDeviceId ? KEY_CC : null),
      };
      if (options.tamperChallenge) fields = options.tamperChallenge(fields);
      const message = buildWalletSigninMessage(fields);
      lastChallenge = {
        nonce: fields.nonce,
        message,
        deviceId: fields.deviceId,
        revokeDeviceId: fields.revokeDeviceId,
        expiresAt: fields.authExpiresAt,
      };
      return json({
        nonce: fields.nonce,
        domain: fields.domain,
        network: "hedera:mainnet",
        issuedAt: fields.issuedAt,
        expiresAt: fields.authExpiresAt,
        message,
        deviceId: fields.deviceId,
        inboxTopic,
        dirTopic: fields.dirTopic,
        revokeDeviceId: fields.revokeDeviceId,
      });
    }

    if (path === "/v1/auth/wallet/verify" && req.method === "POST") {
      counts.v2Verify += 1;
      const body = (await req.json()) as Record<string, unknown>;
      lastVerifyBody = body;
      if (options.capOnVerifyWithDevices) {
        return json(
          {
            error: { code: "DEVICE_CAP", message: "Device limit reached (5 active devices)." },
            devices: options.capOnVerifyWithDevices,
          },
          409,
        );
      }
      if (!lastChallenge) return json({ error: { code: "UNAUTHORIZED", message: "no challenge" } }, 401);
      // Verify deviceSignature over DEVICE_LOGIN_PROOF_PREFIX + message
      const pubB64 = String(body.devicePubKey);
      const pubBytes = Uint8Array.from(
        atob(pubB64.replace(/-/g, "+").replace(/_/g, "/")),
        (c) => c.charCodeAt(0),
      );
      const sigB64 = String(body.deviceSignature);
      const sigBytes = Uint8Array.from(
        atob(sigB64.replace(/-/g, "+").replace(/_/g, "/")),
        (c) => c.charCodeAt(0),
      );
      const proofBytes = new TextEncoder().encode(DEVICE_LOGIN_PROOF_PREFIX + lastChallenge.message);
      if (!ed25519.verify(sigBytes, proofBytes, pubBytes)) {
        return json({ error: { code: "INVALID_DEVICE_SIGNATURE", message: "bad device sig" } }, 401);
      }
      if (lastChallenge.revokeDeviceId) {
        const idx = activeDevices.findIndex((d) => d.deviceId === lastChallenge!.revokeDeviceId);
        if (idx >= 0) activeDevices.splice(idx, 1);
        capOnChallenge = false;
      }
      activeDevices.push({
        deviceId: lastChallenge.deviceId,
        deviceSigningKeyHex: hexOf(pubBytes),
        inboxTopic,
        bindingText: lastChallenge.message,
        bindingSig: String(body.signature),
      });
      return json({
        access: fakeJwt(),
        refresh: fakeJwt(3600),
        deviceId: lastChallenge.deviceId,
        replaced: Boolean(lastChallenge.revokeDeviceId),
      });
    }

    if (path === "/v1/devices/prepare") {
      counts.v1Prepare += 1;
      return json({ error: { code: "UNEXPECTED", message: "v1 prepare called" } }, 500);
    }
    if (path === "/v1/devices/register") {
      counts.v1Register += 1;
      return json({ error: { code: "UNEXPECTED", message: "v1 register called" } }, 500);
    }
    if (path === "/v1/auth/challenge") {
      counts.v1AuthChallenge += 1;
      return json({ nonce: "aa".repeat(16), expiresAt: new Date(Date.now() + 60_000).toISOString() });
    }
    if (path === "/v1/auth/token") {
      counts.v1AuthToken += 1;
      return json({ access: fakeJwt(), refresh: fakeJwt(3600) });
    }
    if (path === "/v1/devices") {
      return json(
        activeDevices.map((d) => ({
          deviceId: d.deviceId,
          inboxTopic: d.inboxTopic,
          linkedAt: "2027-01-01T00:00:00Z",
        })),
      );
    }
    if (path === "/v1/devices/manage/list" && req.method === "POST") {
      counts.manageList += 1;
      return json({
        devices: activeDevices.map((d) => ({
          deviceId: d.deviceId,
          name: "Old laptop",
          linkedAt: "2027-01-01T00:00:00Z",
          lastSeen: "2027-01-01T00:00:00Z",
        })),
      });
    }
    if (path === "/v1/conversations" || path === "/v1/servers" || path === "/v1/friend-requests" || path === "/v1/dm/pending") {
      return json([]);
    }
    if (path.startsWith("/v1/keypackages")) {
      return json({ count: 10 });
    }
    if (path.startsWith("/v1/topics/") && path.endsWith("/messages")) {
      return json({ messages: [] });
    }
    if (path === "/v1/devices/manage/challenge" && req.method === "POST") {
      const nonce = "33".repeat(16);
      const expiresAt = isoSeconds(new Date(Date.now() + 300_000));
      const message = buildManageDevicesListText({
        account: options.account,
        expiresAt,
        nonce,
      });
      return json({ nonce, expiresAt, text: message });
    }
    if (path.startsWith("/v1/invites/") && path.endsWith("/join")) {
      return json({ error: { code: "UNAUTHORIZED", message: "auth required" } }, 401);
    }
    return json({});
  };

  return { fetchImpl, counts, getLastVerifyBody: () => lastVerifyBody };
}

beforeEach(() => {
  localStorage.clear();
});

describe("wallet sign-in v2 client flow", () => {
  it("links a fresh device with exactly 1 signLogin call, valid device proof, and skips v1 /auth/token", async () => {
    const wallet = makeWallet("0.0.9690555");
    const relay = createV2Relay({ account: wallet.accountId });
    const stores = new Map<string, ReturnType<typeof createMemoryKeyStore>>();
    const keyStoreFor = (name: string) => {
      let s = stores.get(name);
      if (!s) {
        s = createMemoryKeyStore();
        stores.set(name, s);
      }
      return s;
    };

    let signLoginCalls = 0;
    const session = makeTestSession({
      accountId: wallet.accountId,
      signLogin: async (msg: string) => {
        signLoginCalls += 1;
        return { signatureMapB64url: wallet.signBytes(msg) };
      },
    });

    const chat = createChatService(
      makeMirror({ [wallet.accountId]: { pubHex: wallet.pubHex } }),
      "0.0.8888",
      keyStoreFor,
      undefined,
      { apiUrl: "https://relay.test", fetch: relay.fetchImpl, walletSigninV2Enabled: true },
    );

    await chat.ensureReady(session, { explicitDeviceLink: true });
    expect(signLoginCalls).toBe(1);
    expect(relay.counts.v2Challenge).toBe(1);
    expect(relay.counts.v2Verify).toBe(1);
    expect(relay.counts.v1Prepare).toBe(0);
    expect(relay.counts.v1Register).toBe(0);
    expect(relay.counts.v1AuthChallenge).toBe(0);
    expect(relay.counts.v1AuthToken).toBe(0);

    // Reload / passive restore on the same device: 0 wallet prompts!
    const chat2 = createChatService(
      makeMirror({ [wallet.accountId]: { pubHex: wallet.pubHex } }),
      "0.0.8888",
      keyStoreFor,
      undefined,
      { apiUrl: "https://relay.test", fetch: relay.fetchImpl, walletSigninV2Enabled: true },
    );
    await chat2.ensureReady(session, { interactiveDeviceLink: false });
    await chat2.pollInbox();
    expect(signLoginCalls).toBe(1);
  });

  it("refuses a malicious server challenge BEFORE touching the wallet", async () => {
    const wallet = makeWallet("0.0.9690555");
    const tamperCases: Array<[string, (f: WalletSigninMessageFields) => WalletSigninMessageFields]> = [
      ["wrong account", (f) => ({ ...f, account: "0.0.666666" })],
      ["wrong domain", (f) => ({ ...f, domain: "evil.example.com" })],
      ["wrong dirTopic", (f) => ({ ...f, dirTopic: "0.0.1234" })],
      ["wrong deviceId & key", (f) => ({ ...f, deviceId: DEV_FF, deviceSigningKeyHex: KEY_FF })],
      ["unexpected revokeDeviceId", (f) => ({ ...f, revokeDeviceId: DEV_EE, revokeDeviceSigningKeyHex: KEY_EE })],
      ["expired authExpiresAt", (f) => ({ ...f, issuedAt: "2020-01-01T00:00:00Z", authExpiresAt: "2020-01-01T00:05:00Z", expiresAt: isoSeconds(new Date(Date.parse("2020-01-01T00:00:00Z") + WALLET_SIGNIN_BINDING_LIFETIME_MS)) })],
    ];

    for (const [label, tamper] of tamperCases) {
      let signCalls = 0;
      const relay = createV2Relay({ account: wallet.accountId, tamperChallenge: tamper });
      const session = makeTestSession({
        accountId: wallet.accountId,
        signLogin: async (msg: string) => {
          signCalls += 1;
          return { signatureMapB64url: wallet.signBytes(msg) };
        },
      });
      const chat = createChatService(
        makeMirror({ [wallet.accountId]: { pubHex: wallet.pubHex } }),
        "0.0.8888",
        () => createMemoryKeyStore(),
        undefined,
        { apiUrl: "https://relay.test", fetch: relay.fetchImpl, walletSigninV2Enabled: true },
      );
      await expect(chat.ensureReady(session, { explicitDeviceLink: true }), label).rejects.toBeInstanceOf(
        WalletSigninMismatchError,
      );
      expect(signCalls, label).toBe(0);
    }
  });

  it("handles Backend #115 cap contract: bare 409 on /challenge -> list (1 sig) + replace (1 sig) = 2 sigs total", async () => {
    const wallet = makeWallet("0.0.9690555");
    const oldKey = KEY_CC;
    const oldBinding = buildBindingText({
      network: "mainnet",
      account: wallet.accountId,
      deviceId: DEV_CC,
      deviceSigningKeyHex: KEY_CC,
      inboxTopic: "0.0.7001",
      dirTopic: "0.0.8888",
      issuedAt: "2026-12-01T00:00:00Z",
      expiresAt: isoSeconds(new Date(Date.parse("2026-12-01T00:00:00Z") + WALLET_SIGNIN_BINDING_LIFETIME_MS)),
      nonce: "99".repeat(16),
    });
    const relay = createV2Relay({
      account: wallet.accountId,
      capOnChallenge: true,
      existingDevices: [
        {
          deviceId: DEV_CC,
          deviceSigningKeyHex: oldKey,
          inboxTopic: "0.0.7001",
          bindingText: oldBinding,
          bindingSig: wallet.signBytes(oldBinding),
        },
      ],
    });
    let signLoginCalls = 0;
    let manageCalls = 0;
    const session = makeTestSession({
      accountId: wallet.accountId,
      signLogin: async (msg: string) => {
        signLoginCalls += 1;
        return { signatureMapB64url: wallet.signBytes(msg) };
      },
      signManageDevices: async (msg: string) => {
        manageCalls += 1;
        return { signatureMapB64url: wallet.signBytes(msg) };
      },
    });
    const stores = new Map<string, ReturnType<typeof createMemoryKeyStore>>();
    const keyStoreFor = (name: string) => {
      let s = stores.get(name);
      if (!s) {
        s = createMemoryKeyStore();
        stores.set(name, s);
      }
      return s;
    };
    const chat = createChatService(
      makeMirror({ [wallet.accountId]: { pubHex: wallet.pubHex } }),
      "0.0.8888",
      keyStoreFor,
      undefined,
      { apiUrl: "https://relay.test", fetch: relay.fetchImpl, walletSigninV2Enabled: true },
    );

    // Step 1: initial connect hits bare 409 DEVICE_CAP on /challenge (0 wallet sigs)
    await expect(chat.ensureReady(session, { explicitDeviceLink: true })).rejects.toBeInstanceOf(
      DeviceCapReachedError,
    );
    expect(signLoginCalls + manageCalls).toBe(0);

    // Step 2: list devices (1 wallet sig)
    const listed = await chat.listDevicesWithWallet!(session);
    expect(listed.map((d) => d.deviceId)).toEqual([DEV_CC]);
    expect(manageCalls).toBe(1);

    // Step 3: atomic replace + sign-in (1 wallet sig) -> total 2 signatures
    await chat.ensureReady(session, {
      explicitDeviceLink: true,
      revokeDeviceId: DEV_CC,
    });
    expect(signLoginCalls).toBe(1);
    expect(signLoginCalls + manageCalls).toBe(2);
  });

  it("parses devices[] from /verify 409 DEVICE_CAP race and renders them in DeviceCapPanel", async () => {
    const wallet = makeWallet("0.0.9690555");
    const capList = [
      { deviceId: "0102030405060703", inboxTopic: "0.0.7002", linkedAt: "2026-12-01T00:00:00Z" },
    ];
    const relay = createV2Relay({ account: wallet.accountId, capOnVerifyWithDevices: capList });
    const session = makeTestSession({
      accountId: wallet.accountId,
      signLogin: async (msg: string) => ({ signatureMapB64url: wallet.signBytes(msg) }),
    });
    const chat = createChatService(
      makeMirror({ [wallet.accountId]: { pubHex: wallet.pubHex } }),
      "0.0.8888",
      () => createMemoryKeyStore(),
      undefined,
      { apiUrl: "https://relay.test", fetch: relay.fetchImpl, walletSigninV2Enabled: true },
    );
    let caught: unknown = null;
    try {
      await chat.ensureReady(session, { explicitDeviceLink: true });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DeviceCapReachedError);
    expect((caught as DeviceCapReachedError).devices).toEqual(capList);

    // DeviceCapPanel shows those devices immediately without needing a list signature.
    const onReplace = vi.fn();
    render(
      <RuntimeProvider
        runtime={{ chat: {} as never, connector: {} as never, profileProviders: [], projectId: "p", apiUrl: "" } as never}
      >
        <DeviceCapPanel
          wallet={session}
          onContinue={vi.fn()}
          onReplace={onReplace}
          initialDevices={(caught as DeviceCapReachedError).devices}
        />
      </RuntimeProvider>,
    );
    expect(screen.getByTestId("device-cap-row")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show linked devices" })).toBeNull();
  });

  it("classifies rejected vs no-response cleanly, never auto-reconnects, and accepts a late signature while nonce is valid", async () => {
    const wallet = makeWallet("0.0.9690555");
    const relay = createV2Relay({ account: wallet.accountId });
    let resolveLate!: (v: { signatureMapB64url: string }) => void;
    let signCalls = 0;
    const session = makeTestSession({
      accountId: wallet.accountId,
      signLogin: async (msg: string) => {
        signCalls += 1;
        if (signCalls === 1) throw new Error(WALLET_SIGN_REJECTED_MESSAGE);
        if (signCalls === 2) throw new Error(WALLET_SIGN_TIMEOUT_MESSAGE);
        return new Promise((resolve) => {
          resolveLate = () => resolve({ signatureMapB64url: wallet.signBytes(msg) });
        });
      },
    });
    const chat = createChatService(
      makeMirror({ [wallet.accountId]: { pubHex: wallet.pubHex } }),
      "0.0.8888",
      () => createMemoryKeyStore(),
      undefined,
      { apiUrl: "https://relay.test", fetch: relay.fetchImpl, walletSigninV2Enabled: true },
    );

    await expect(chat.ensureReady(session, { explicitDeviceLink: true })).rejects.toBeInstanceOf(
      WalletLoginRejectedError,
    );
    await expect(chat.ensureReady(session, { explicitDeviceLink: true })).rejects.toBeInstanceOf(
      WalletLoginNoResponseError,
    );

    // Start attempt 3 (lagging wallet); concurrent call joins the SAME in-flight prompt.
    const p1 = chat.ensureReady(session, { explicitDeviceLink: true });
    const p2 = chat.ensureReady(session, { explicitDeviceLink: true });
    await vi.waitFor(() => expect(signCalls).toBe(3));
    resolveLate({ signatureMapB64url: "" });
    await Promise.all([p1, p2]);
    expect(signCalls).toBe(3);
  });

  it("does not prompt the wallet on passive invite redeem when unlinked", async () => {
    const wallet = makeWallet("0.0.9690555");
    const relay = createV2Relay({ account: wallet.accountId });
    let signCalls = 0;
    const session = makeTestSession({
      accountId: wallet.accountId,
      signLogin: async (msg: string) => {
        signCalls += 1;
        return { signatureMapB64url: wallet.signBytes(msg) };
      },
    });
    const chat = createChatService(
      makeMirror({ [wallet.accountId]: { pubHex: wallet.pubHex } }),
      "0.0.8888",
      () => createMemoryKeyStore(),
      undefined,
      { apiUrl: "https://relay.test", fetch: relay.fetchImpl, walletSigninV2Enabled: true },
    );
    await chat.ensureReady(session, { interactiveDeviceLink: false });
    await chat.redeemInvite("TESTCODE").catch(() => {});
    expect(signCalls).toBe(0);
  });

  it("enforces mainnet-only + accountId match + sessionState !== gone on multi-account switch", async () => {
    const entry = {
      accountId: "0.0.9690555",
      network: "mainnet" as const,
      addedAt: "2027-01-01T00:00:00Z",
      lastActiveAt: "2027-01-01T00:00:00Z",
    };
    let connectCalls = 0;
    const goneConnector = {
      sessionState: () => "gone",
      connect: async () => {
        connectCalls += 1;
        throw new Error("Reconnect required");
      },
    } as unknown as WalletConnector;
    const wrapped = sessionForStoredAccount(entry, goneConnector);
    expect(wrapped.accountId).toBe("0.0.9690555");
    expect(wrapped.network).toBe("mainnet");
    await expect(wrapped.signMessage("hello")).rejects.toThrow(/Reconnect required/);
    expect(connectCalls).toBe(1);
  });

  it("verifies v1 & v2 peer bindings, ignores expired auth-expires-at, enforces domain allowlist, and verifies v2 revocations", async () => {
    const wallet = makeWallet("0.0.9690555");
    const mirror = makeMirror({ [wallet.accountId]: { pubHex: wallet.pubHex } });

    // Issued 2 hours ago: authExpiresAt (5 min after issuedAt) is ALREADY EXPIRED,
    // while binding expiresAt (180 days) is still valid. Peers MUST accept it!
    const issuedMs = Date.now() - 2 * 60 * 60 * 1000;
    const issuedAt = isoSeconds(new Date(issuedMs));
    const authExpiresAt = isoSeconds(new Date(issuedMs + 5 * 60 * 1000)); // in the past!
    const bindingExpiresAt = isoSeconds(new Date(issuedMs + WALLET_SIGNIN_BINDING_LIFETIME_MS));
    const consensusTs = `${Math.floor(issuedMs / 1000)}.000000001`;

    const oldV2Text = buildWalletSigninMessage({
      account: wallet.accountId,
      deviceId: DEV_AA,
      deviceSigningKeyHex: KEY_AA,
      inboxTopic: "0.0.9999",
      dirTopic: "0.0.8888",
      domain: "app.usegram.app",
      network: "mainnet",
      issuedAt,
      authExpiresAt,
      expiresAt: bindingExpiresAt,
      nonce: "11".repeat(16),
      revokeDeviceId: null,
      revokeDeviceSigningKeyHex: null,
    });
    const oldV2Sig = wallet.signBytes(oldV2Text);

    const directory = new LiveDirectory();
    const activeDevices = new Map<string, Set<string>>();
    const revokedSet = new Set<string>();
    const verifiedV2 = await verifyDirectoryBinding({
      mirror,
      directory,
      directoryTopic: "0.0.8888",
      account: wallet.accountId,
      deviceId: DEV_AA,
      text: oldV2Text,
      sig: oldV2Sig,
      keyType: "ed25519",
      topicId: "0.0.8888",
      sequence: 1,
      consensusTimestamp: consensusTs,
      status: "active",
      activeDevices,
      revoked: revokedSet,
    });
    expect(verifiedV2?.deviceId).toBe(DEV_AA);

    // 2. Disallowed domain is rejected by peers!
    const evilV2Text = buildWalletSigninMessage({
      account: wallet.accountId,
      deviceId: DEV_BB,
      deviceSigningKeyHex: KEY_BB,
      inboxTopic: "0.0.9999",
      dirTopic: "0.0.8888",
      domain: "evil.example.com",
      network: "mainnet",
      issuedAt,
      authExpiresAt,
      expiresAt: bindingExpiresAt,
      nonce: "22".repeat(16),
      revokeDeviceId: null,
      revokeDeviceSigningKeyHex: null,
    });
    const verifiedEvil = await verifyDirectoryBinding({
      mirror,
      directory,
      directoryTopic: "0.0.8888",
      account: wallet.accountId,
      deviceId: DEV_BB,
      text: evilV2Text,
      sig: wallet.signBytes(evilV2Text),
      keyType: "ed25519",
      topicId: "0.0.8888",
      sequence: 2,
      consensusTimestamp: consensusTs,
      status: "active",
      activeDevices,
      revoked: revokedSet,
    });
    expect(verifiedEvil).toBeNull();

    // 3. v2 combined KEY_REVOKE removes the revoked device from directory state!
    const revV2Text = buildWalletSigninMessage({
      account: wallet.accountId,
      deviceId: DEV_CC,
      deviceSigningKeyHex: KEY_CC,
      inboxTopic: "0.0.9999",
      dirTopic: "0.0.8888",
      domain: "app.usegram.app",
      network: "mainnet",
      issuedAt,
      authExpiresAt,
      expiresAt: bindingExpiresAt,
      nonce: "33".repeat(16),
      revokeDeviceId: DEV_AA,
      revokeDeviceSigningKeyHex: KEY_AA,
    });
    const revV2Sig = wallet.signBytes(revV2Text);
    const revEnv = encodeBase64Url(
      encodeEnvelope({
        ver: 1,
        kind: EnvelopeKind.KEY_REVOKE,
        offchain: false,
        body: new Uint8Array(
          encodeKeyRevokeBody({ v: 1, by: "wallet", kt: "ed25519", text: revV2Text, sig: revV2Sig }),
        ),
      }),
    );
    expect(
      await verifyDeviceRevocation({
        mirror,
        directoryTopic: "0.0.8888",
        account: wallet.accountId,
        deviceId: DEV_AA,
        signingPublicKey: KEY_AA_BYTES,
        devices: [
          {
            deviceId: DEV_AA,
            status: "revoked",
            binding: { text: oldV2Text, sig: oldV2Sig, keyType: "ed25519" },
            hcs: { topicId: "0.0.8888", sequence: 1, consensusTimestamp: consensusTs },
            revocation: {
              envelope: revEnv,
              hcs: { topicId: "0.0.8888", sequence: 2, consensusTimestamp: consensusTs },
            },
          },
        ],
      }),
    ).toBe(true);

    // Directory replay: add v2 binding, then revoke via v2 KEY_REVOKE -> device is removed!
    const replayDir = new LiveDirectory();
    const revoked = new Set<string>();
    const replayActive = new Map<string, Set<string>>();
    const bindEnvBytes = encodeEnvelope({
      ver: 1,
      kind: EnvelopeKind.KEY_BINDING,
      offchain: false,
      body: new Uint8Array(
        encodeKeyBindingBody({ v: 1, kt: "ed25519", text: oldV2Text, sig: oldV2Sig }),
      ),
    });
    const boundMsg = await applyDirectoryMessage({
      mirror,
      directory: replayDir,
      directoryTopic: "0.0.8888",
      message: {
        topicId: "0.0.8888",
        firstSeq: 1,
        lastSeq: 1,
        consensusTimestamp: consensusTs,
        payload: bindEnvBytes,
      },
      revoked,
      activeDevices: replayActive,
    });
    expect(boundMsg?.deviceId).toBe(DEV_AA);
    expect(replayActive.get(wallet.accountId)?.has(DEV_AA)).toBe(true);

    // applyDirectoryMessage must also reject a v2 binding with a disallowed domain!
    const evilEnvBytes = encodeEnvelope({
      ver: 1,
      kind: EnvelopeKind.KEY_BINDING,
      offchain: false,
      body: new Uint8Array(
        encodeKeyBindingBody({ v: 1, kt: "ed25519", text: evilV2Text, sig: wallet.signBytes(evilV2Text) }),
      ),
    });
    const evilBoundMsg = await applyDirectoryMessage({
      mirror,
      directory: replayDir,
      directoryTopic: "0.0.8888",
      message: {
        topicId: "0.0.8888",
        firstSeq: 2,
        lastSeq: 2,
        consensusTimestamp: consensusTs,
        payload: evilEnvBytes,
      },
      revoked,
      activeDevices: replayActive,
    });
    expect(evilBoundMsg).toBeNull();
    expect(replayActive.get(wallet.accountId)?.has(DEV_BB)).toBe(false);
    expect(revoked.has(`${wallet.accountId}/${DEV_AA}`)).toBe(false);

    const revEnvBytes = encodeEnvelope({
      ver: 1,
      kind: EnvelopeKind.KEY_REVOKE,
      offchain: false,
      body: new Uint8Array(
        encodeKeyRevokeBody({ v: 1, by: "wallet", kt: "ed25519", text: revV2Text, sig: revV2Sig }),
      ),
    });
    await applyDirectoryMessage({
      mirror,
      directory: replayDir,
      directoryTopic: "0.0.8888",
      message: {
        topicId: "0.0.8888",
        firstSeq: 3,
        lastSeq: 3,
        consensusTimestamp: consensusTs,
        payload: revEnvBytes,
      },
      revoked,
      activeDevices: replayActive,
    });
    expect(revoked.has(`${wallet.accountId}/${DEV_AA}`)).toBe(true);
  });

  it("validateWalletSigninChallenge enforces every field match between envelope and message", () => {
    const msg = buildWalletSigninMessage({
      account: "0.0.9690555",
      deviceId: DEV_AA,
      deviceSigningKeyHex: KEY_AA,
      inboxTopic: "0.0.9999",
      dirTopic: "0.0.8888",
      domain: "app.usegram.app",
      network: "mainnet",
      issuedAt: "2027-01-01T00:00:00Z",
      authExpiresAt: "2027-01-01T00:05:00Z",
      expiresAt: isoSeconds(new Date(Date.parse("2027-01-01T00:00:00Z") + WALLET_SIGNIN_BINDING_LIFETIME_MS)),
      nonce: "11".repeat(16),
      revokeDeviceId: null,
      revokeDeviceSigningKeyHex: null,
    });
    expect(() =>
      validateWalletSigninChallenge(
        {
          nonce: "22".repeat(16), // disagrees with message nonce!
          domain: "app.usegram.app",
          network: "hedera:mainnet",
          issuedAt: "2027-01-01T00:00:00Z",
          expiresAt: "2027-01-01T00:05:00Z",
          message: msg,
          deviceId: DEV_AA,
          inboxTopic: "0.0.9999",
          dirTopic: "0.0.8888",
          revokeDeviceId: null,
        },
        {
          accountId: "0.0.9690555",
          deviceId: DEV_AA,
          deviceSigningKeyHex: KEY_AA,
          expectedDomain: "app.usegram.app",
          expectedDirTopic: "0.0.8888",
          nowMs: Date.parse("2027-01-01T00:01:00Z"),
        },
      ),
    ).toThrow(WalletSigninMismatchError);
  });
});

// ---------------------------------------------------------------------------
// Security review nits (REVIEW_PR129 N1/N2): tests that pin each surviving guard.
// ---------------------------------------------------------------------------

import { cleanup, waitFor } from "@testing-library/react";
import {
  clearLiveWalletSessionsForTests,
  registerLiveWalletSession,
} from "../src/lib/multi-account.js";
import { renderApp } from "./render-app.js";
import { composerRuntime } from "./composer-runtime.js";
import { useSession } from "../src/state/session.js";

type VerifyHook = (
  body: Record<string, unknown>,
  fallback: () => Promise<Response>,
) => Promise<Response>;

/** Wraps the relay fetch so a test can fail or alter /verify responses and record them. */
function withVerifyHook(base: typeof fetch, hook: VerifyHook) {
  const verifyBodies: Record<string, unknown>[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const req = new Request(url, { ...init, method });
    if (new URL(url).pathname === "/v1/auth/wallet/verify" && method === "POST") {
      const body = (await req.clone().json()) as Record<string, unknown>;
      verifyBodies.push(body);
      return hook(body, async () => base(req));
    }
    return base(req);
  };
  return { fetchImpl, verifyBodies };
}

function oldDeviceRow(account: string, wallet: ReturnType<typeof makeWallet>) {
  const text = buildBindingText({
    network: "mainnet",
    account,
    deviceId: DEV_CC,
    deviceSigningKeyHex: KEY_CC,
    inboxTopic: "0.0.7001",
    dirTopic: "0.0.8888",
    issuedAt: "2026-12-01T00:00:00Z",
    expiresAt: isoSeconds(new Date(Date.parse("2026-12-01T00:00:00Z") + WALLET_SIGNIN_BINDING_LIFETIME_MS)),
    nonce: "99".repeat(16),
  });
  return {
    deviceId: DEV_CC,
    deviceSigningKeyHex: KEY_CC,
    inboxTopic: "0.0.7001",
    bindingText: text,
    bindingSig: wallet.signBytes(text),
  };
}

function sharedKeyStores() {
  const stores = new Map<string, ReturnType<typeof createMemoryKeyStore>>();
  return (name: string) => {
    let s = stores.get(name);
    if (!s) {
      s = createMemoryKeyStore();
      stores.set(name, s);
    }
    return s;
  };
}

describe("wallet sign-in v2 security nits", () => {
  it("M14: a stored replace signature is never reused for a retry with a different replace choice", async () => {
    const wallet = makeWallet("0.0.9690555");
    const relay = createV2Relay({
      account: wallet.accountId,
      existingDevices: [oldDeviceRow(wallet.accountId, wallet)],
    });
    let failVerify = true;
    const hooked = withVerifyHook(relay.fetchImpl, async (_body, fallback) => {
      if (failVerify) {
        throw new TypeError("Failed to fetch");
      }
      return fallback();
    });
    const signedMessages: string[] = [];
    const session = makeTestSession({
      accountId: wallet.accountId,
      signLogin: async (msg: string) => {
        signedMessages.push(msg);
        return { signatureMapB64url: wallet.signBytes(msg) };
      },
    });
    const chat = createChatService(
      makeMirror({ [wallet.accountId]: { pubHex: wallet.pubHex } }),
      "0.0.8888",
      sharedKeyStores(),
      undefined,
      { apiUrl: "https://relay.test", fetch: hooked.fetchImpl, walletSigninV2Enabled: true },
    );

    // Replace DEV_CC: signed, but /verify fails on the network. The signature is kept.
    await expect(
      chat.ensureReady(session, { explicitDeviceLink: true, revokeDeviceId: DEV_CC }),
    ).rejects.toThrow();
    expect(signedMessages).toHaveLength(1);
    expect(hooked.verifyBodies.length).toBeGreaterThanOrEqual(1);

    failVerify = false;
    // Retry WITHOUT a replacement: must not submit the stored "replace DEV_CC" signature.
    await chat.ensureReady(session, { explicitDeviceLink: true });
    expect(signedMessages).toHaveLength(2);
    expect(relay.counts.v2Challenge).toBe(2);
    expect(hooked.verifyBodies.length).toBeGreaterThanOrEqual(2);
    expect(hooked.verifyBodies.at(-1)!.signature).not.toBe(hooked.verifyBodies[0]!.signature);
    expect(hooked.verifyBodies.at(-1)!.signature).toBe(wallet.signBytes(signedMessages[1]!));
  });

  it("M14b: a stored plain signature is never reused for a retry that replaces a device", async () => {
    const wallet = makeWallet("0.0.9690555");
    const relay = createV2Relay({
      account: wallet.accountId,
      existingDevices: [oldDeviceRow(wallet.accountId, wallet)],
    });
    let failVerify = true;
    const hooked = withVerifyHook(relay.fetchImpl, async (_body, fallback) => {
      if (failVerify) {
        throw new TypeError("Failed to fetch");
      }
      return fallback();
    });
    let signCalls = 0;
    const session = makeTestSession({
      accountId: wallet.accountId,
      signLogin: async (msg: string) => {
        signCalls += 1;
        return { signatureMapB64url: wallet.signBytes(msg) };
      },
    });
    const chat = createChatService(
      makeMirror({ [wallet.accountId]: { pubHex: wallet.pubHex } }),
      "0.0.8888",
      sharedKeyStores(),
      undefined,
      { apiUrl: "https://relay.test", fetch: hooked.fetchImpl, walletSigninV2Enabled: true },
    );
    await expect(chat.ensureReady(session, { explicitDeviceLink: true })).rejects.toThrow();
    expect(signCalls).toBe(1);
    failVerify = false;
    await chat.ensureReady(session, { explicitDeviceLink: true, revokeDeviceId: DEV_CC });
    expect(signCalls).toBe(2);
    expect(hooked.verifyBodies.at(-1)!.signature).not.toBe(hooked.verifyBodies[0]!.signature);
  });

  it("M14c: a matching stored signature IS reused on retry (no second prompt)", async () => {
    const wallet = makeWallet("0.0.9690555");
    const relay = createV2Relay({ account: wallet.accountId });
    let failVerify = true;
    const hooked = withVerifyHook(relay.fetchImpl, async (_body, fallback) => {
      if (failVerify) {
        throw new TypeError("Failed to fetch");
      }
      return fallback();
    });
    let signCalls = 0;
    const session = makeTestSession({
      accountId: wallet.accountId,
      signLogin: async (msg: string) => {
        signCalls += 1;
        return { signatureMapB64url: wallet.signBytes(msg) };
      },
    });
    const chat = createChatService(
      makeMirror({ [wallet.accountId]: { pubHex: wallet.pubHex } }),
      "0.0.8888",
      sharedKeyStores(),
      undefined,
      { apiUrl: "https://relay.test", fetch: hooked.fetchImpl, walletSigninV2Enabled: true },
    );
    await expect(chat.ensureReady(session, { explicitDeviceLink: true })).rejects.toThrow();
    failVerify = false;
    await chat.ensureReady(session, { explicitDeviceLink: true });
    expect(signCalls).toBe(1);
    expect(hooked.verifyBodies.length).toBeGreaterThanOrEqual(2);
    expect(hooked.verifyBodies.at(-1)!.signature).toBe(hooked.verifyBodies[0]!.signature);
  });

  it("M15: a /verify response naming another device is rejected on the fresh and the stored-signature path", async () => {
    const wallet = makeWallet("0.0.9690555");
    const relay = createV2Relay({ account: wallet.accountId });
    const hooked = withVerifyHook(relay.fetchImpl, async () =>
      new Response(
        JSON.stringify({ access: fakeJwt(), refresh: fakeJwt(3600), deviceId: DEV_FF, replaced: false }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    let signCalls = 0;
    const session = makeTestSession({
      accountId: wallet.accountId,
      signLogin: async (msg: string) => {
        signCalls += 1;
        return { signatureMapB64url: wallet.signBytes(msg) };
      },
    });
    const chat = createChatService(
      makeMirror({ [wallet.accountId]: { pubHex: wallet.pubHex } }),
      "0.0.8888",
      sharedKeyStores(),
      undefined,
      { apiUrl: "https://relay.test", fetch: hooked.fetchImpl, walletSigninV2Enabled: true },
    );
    // Fresh signature path.
    await expect(chat.ensureReady(session, { explicitDeviceLink: true })).rejects.toBeInstanceOf(
      WalletSigninMismatchError,
    );
    expect(signCalls).toBe(1);
    // Stored signature path (mismatch keeps the pending signature for retry).
    await expect(chat.ensureReady(session, { explicitDeviceLink: true })).rejects.toBeInstanceOf(
      WalletSigninMismatchError,
    );
    expect(hooked.verifyBodies.length).toBeGreaterThanOrEqual(2);
    expect(signCalls).toBe(1);
    expect(chat.deviceLinkPending?.()).toBe(true);
  });

  it("N2: a late signature from an older attempt never overwrites the newest attempt's pending signature", async () => {
    const wallet = makeWallet("0.0.9690555");
    const relay = createV2Relay({
      account: wallet.accountId,
      existingDevices: [oldDeviceRow(wallet.accountId, wallet)],
    });
    let failVerify = true;
    const hooked = withVerifyHook(relay.fetchImpl, async (_body, fallback) => {
      if (failVerify) throw new TypeError("Failed to fetch");
      return fallback();
    });
    const pendingSigns: Array<{ msg: string; resolve: () => void; reject: (e: Error) => void }> = [];
    const session = makeTestSession({
      accountId: wallet.accountId,
      signLogin: (msg: string) =>
        new Promise<{ signatureMapB64url: string }>((resolve, reject) => {
          pendingSigns.push({
            msg,
            resolve: () => resolve({ signatureMapB64url: wallet.signBytes(msg) }),
            reject,
          });
        }),
    });
    const chat = createChatService(
      makeMirror({ [wallet.accountId]: { pubHex: wallet.pubHex } }),
      "0.0.8888",
      sharedKeyStores(),
      undefined,
      { apiUrl: "https://relay.test", fetch: hooked.fetchImpl, walletSigninV2Enabled: true },
    );

    // Attempt A: replace DEV_CC. The user taps Reconnect, which aborts the wait,
    // but HashPack may still deliver A's approval later.
    const abortA = new AbortController();
    const attemptA = chat
      .ensureReady(session, { explicitDeviceLink: true, revokeDeviceId: DEV_CC, signal: abortA.signal })
      .catch((cause: unknown) => cause);
    await vi.waitFor(() => expect(pendingSigns).toHaveLength(1));
    abortA.abort();
    await Promise.race([attemptA, new Promise((r) => setTimeout(r, 50))]);

    // Attempt B: plain sign-in (different replace choice). Signed; /verify fails on the network.
    const attemptB = chat.ensureReady(session, { explicitDeviceLink: true }).catch((cause: unknown) => cause);
    await vi.waitFor(() => expect(pendingSigns).toHaveLength(2));
    pendingSigns[1]!.resolve();
    await attemptB;
    expect(hooked.verifyBodies.length).toBeGreaterThanOrEqual(1);
    failVerify = false;
    const signatureB = wallet.signBytes(pendingSigns[1]!.msg);

    // A is approved late. It must not replace B's pending signature.
    pendingSigns[0]!.resolve();
    await new Promise((r) => setTimeout(r, 20));

    // Retry B's choice: submits B's signature with no new prompt.
    await chat.ensureReady(session, { explicitDeviceLink: true });
    expect(pendingSigns).toHaveLength(2);
    expect(hooked.verifyBodies.length).toBeGreaterThanOrEqual(2);
    expect(hooked.verifyBodies.at(-1)!.signature).toBe(signatureB);
  });

  it("N2b: an older attempt that completes after a newer one started is not submitted", async () => {
    const wallet = makeWallet("0.0.9690555");
    const relay = createV2Relay({
      account: wallet.accountId,
      existingDevices: [oldDeviceRow(wallet.accountId, wallet)],
    });
    const hooked = withVerifyHook(relay.fetchImpl, async (_body, fallback) => fallback());
    const pendingSigns: Array<{ msg: string; resolve: () => void }> = [];
    const session = makeTestSession({
      accountId: wallet.accountId,
      signLogin: (msg: string) =>
        new Promise<{ signatureMapB64url: string }>((resolve) => {
          pendingSigns.push({ msg, resolve: () => resolve({ signatureMapB64url: wallet.signBytes(msg) }) });
        }),
    });
    const chat = createChatService(
      makeMirror({ [wallet.accountId]: { pubHex: wallet.pubHex } }),
      "0.0.8888",
      sharedKeyStores(),
      undefined,
      { apiUrl: "https://relay.test", fetch: hooked.fetchImpl, walletSigninV2Enabled: true },
    );
    const attemptA = chat
      .ensureReady(session, { explicitDeviceLink: true, revokeDeviceId: DEV_CC })
      .then(() => "ok", (cause: unknown) => cause);
    await vi.waitFor(() => expect(pendingSigns).toHaveLength(1));
    const attemptB = chat.ensureReady(session, { explicitDeviceLink: true }).catch((cause: unknown) => cause);
    await vi.waitFor(() => expect(pendingSigns).toHaveLength(2));
    // Older A is approved while newer B is still waiting: A must not be verified.
    pendingSigns[0]!.resolve();
    const resultA = await attemptA;
    expect(resultA).toBeInstanceOf(WalletLoginNoResponseError);
    expect(hooked.verifyBodies).toHaveLength(0);
    pendingSigns[1]!.resolve();
    await attemptB;
    expect(hooked.verifyBodies.length).toBeGreaterThanOrEqual(1);
    expect(hooked.verifyBodies[0]!.signature).toBe(wallet.signBytes(pendingSigns[1]!.msg));
  });
});

function v2Fields(wallet: { accountId: string }, over: Partial<WalletSigninMessageFields> & {
  deviceId: string;
  deviceSigningKeyHex: string;
}): WalletSigninMessageFields {
  const issuedMs = over.issuedAt ? Date.parse(over.issuedAt) : Date.now() - 60_000;
  return {
    account: wallet.accountId,
    inboxTopic: "0.0.9999",
    dirTopic: "0.0.8888",
    domain: "app.usegram.app",
    network: "mainnet",
    issuedAt: isoSeconds(new Date(issuedMs)),
    authExpiresAt: isoSeconds(new Date(issuedMs + 5 * 60 * 1000)),
    expiresAt: isoSeconds(new Date(issuedMs + WALLET_SIGNIN_BINDING_LIFETIME_MS)),
    nonce: "44".repeat(16),
    revokeDeviceId: null,
    revokeDeviceSigningKeyHex: null,
    ...over,
  };
}

function consensusFor(issuedAt: string): string {
  return `${Math.floor(Date.parse(issuedAt) / 1000)}.000000001`;
}

function bindingEnvelope(text: string, sig: string): Uint8Array {
  return encodeEnvelope({
    ver: 1,
    kind: EnvelopeKind.KEY_BINDING,
    offchain: false,
    body: new Uint8Array(encodeKeyBindingBody({ v: 1, kt: "ed25519", text, sig })),
  });
}

function revokeEnvelope(text: string, sig: string): string {
  return encodeBase64Url(
    encodeEnvelope({
      ver: 1,
      kind: EnvelopeKind.KEY_REVOKE,
      offchain: false,
      body: new Uint8Array(encodeKeyRevokeBody({ v: 1, by: "wallet", kt: "ed25519", text, sig })),
    }),
  );
}

async function applyLive(
  mirror: MirrorClient,
  directory: LiveDirectory,
  payload: Uint8Array,
  seq: number,
  consensusTimestamp: string,
  revoked: Set<string>,
  activeDevices: Map<string, Set<string>>,
) {
  return applyDirectoryMessage({
    mirror,
    directory,
    directoryTopic: "0.0.8888",
    message: { topicId: "0.0.8888", firstSeq: seq, lastSeq: seq, consensusTimestamp, payload },
    revoked,
    activeDevices,
  });
}

describe("wallet sign-in v2 peer verification nits", () => {
  it("M17: applyDirectoryMessage rejects a v2 binding whose binding expires-at has passed", async () => {
    const wallet = makeWallet("0.0.9690555");
    const mirror = makeMirror({ [wallet.accountId]: { pubHex: wallet.pubHex } });
    const issuedAt = isoSeconds(new Date(Date.now() - 200 * 24 * 60 * 60 * 1000));
    const expiredText = buildWalletSigninMessage(
      v2Fields(wallet, {
        deviceId: DEV_AA,
        deviceSigningKeyHex: KEY_AA,
        issuedAt,
        expiresAt: isoSeconds(new Date(Date.parse(issuedAt) + WALLET_SIGNIN_BINDING_LIFETIME_MS)),
      }),
    );
    const dir = new LiveDirectory();
    const revoked = new Set<string>();
    const active = new Map<string, Set<string>>();
    const result = await applyLive(
      mirror,
      dir,
      bindingEnvelope(expiredText, wallet.signBytes(expiredText)),
      1,
      consensusFor(issuedAt),
      revoked,
      active,
    );
    expect(result).toBeNull();
    expect(active.get(wallet.accountId)?.has(DEV_AA) ?? false).toBe(false);

    // Control: the same binding while unexpired is accepted on the live path.
    const freshIssued = isoSeconds(new Date(Date.now() - 60_000));
    const freshText = buildWalletSigninMessage(
      v2Fields(wallet, { deviceId: DEV_BB, deviceSigningKeyHex: KEY_BB, issuedAt: freshIssued }),
    );
    const ok = await applyLive(
      mirror,
      dir,
      bindingEnvelope(freshText, wallet.signBytes(freshText)),
      2,
      consensusFor(freshIssued),
      revoked,
      active,
    );
    expect(ok?.deviceId).toBe(DEV_BB);
  });

  it("M16: a v2 KEY_REVOKE from a disallowed domain revokes nothing (live message and snapshot paths)", async () => {
    const wallet = makeWallet("0.0.9690555");
    const mirror = makeMirror({ [wallet.accountId]: { pubHex: wallet.pubHex } });
    const issuedAt = isoSeconds(new Date(Date.now() - 60_000));
    const ts = consensusFor(issuedAt);
    const bindText = buildWalletSigninMessage(
      v2Fields(wallet, { deviceId: DEV_AA, deviceSigningKeyHex: KEY_AA, issuedAt }),
    );
    const bindSig = wallet.signBytes(bindText);
    const revokeFor = (domain: string, nonce: string) =>
      buildWalletSigninMessage(
        v2Fields(wallet, {
          deviceId: DEV_CC,
          deviceSigningKeyHex: KEY_CC,
          issuedAt,
          domain,
          nonce,
          revokeDeviceId: DEV_AA,
          revokeDeviceSigningKeyHex: KEY_AA,
        }),
      );
    const evilRev = revokeFor("evil.example.com", "55".repeat(16));
    const goodRev = revokeFor("app.usegram.app", "66".repeat(16));

    // Live message path.
    const dir = new LiveDirectory();
    const revoked = new Set<string>();
    const active = new Map<string, Set<string>>();
    expect(
      (await applyLive(mirror, dir, bindingEnvelope(bindText, bindSig), 1, ts, revoked, active))?.deviceId,
    ).toBe(DEV_AA);
    const evilBytes = Uint8Array.from(
      atob(revokeEnvelope(evilRev, wallet.signBytes(evilRev)).replace(/-/g, "+").replace(/_/g, "/")),
      (c) => c.charCodeAt(0),
    );
    await applyLive(mirror, dir, evilBytes, 2, ts, revoked, active);
    expect(revoked.has(`${wallet.accountId}/${DEV_AA}`)).toBe(false);
    expect(active.get(wallet.accountId)?.has(DEV_AA)).toBe(true);

    // Snapshot path (verifyDeviceRevocation replays applyDirectorySnapshot).
    const snapshotRow = (revText: string) => ({
      deviceId: DEV_AA,
      status: "revoked" as const,
      binding: { text: bindText, sig: bindSig, keyType: "ed25519" as const },
      hcs: { topicId: "0.0.8888", sequence: 1, consensusTimestamp: ts },
      revocation: {
        envelope: revokeEnvelope(revText, wallet.signBytes(revText)),
        hcs: { topicId: "0.0.8888", sequence: 2, consensusTimestamp: ts },
      },
    });
    const check = (revText: string) =>
      verifyDeviceRevocation({
        mirror,
        directoryTopic: "0.0.8888",
        account: wallet.accountId,
        deviceId: DEV_AA,
        signingPublicKey: KEY_AA_BYTES,
        devices: [snapshotRow(revText)],
      });
    expect(await check(evilRev)).toBe(false);
    // Control: the allowed-domain v2 revocation is honored on the snapshot path.
    expect(await check(goodRev)).toBe(true);

    // Control: the allowed-domain v2 revocation is honored on the live path.
    const goodBytes = Uint8Array.from(
      atob(revokeEnvelope(goodRev, wallet.signBytes(goodRev)).replace(/-/g, "+").replace(/_/g, "/")),
      (c) => c.charCodeAt(0),
    );
    await applyLive(mirror, dir, goodBytes, 3, ts, revoked, active);
    expect(revoked.has(`${wallet.accountId}/${DEV_AA}`)).toBe(true);
  });
});

describe("wallet sign-in v2 multi-account and restore nits", () => {
  const entry = {
    accountId: "0.0.9690555",
    network: "mainnet" as const,
    addedAt: "2027-01-01T00:00:00Z",
    lastActiveAt: "2027-01-01T00:00:00Z",
  };

  function liveSession(accountId: string, network: "mainnet" | "testnet") {
    let signed = 0;
    const session = Object.assign(
      createMemorySession({
        accountId,
        signMessage: async () => {
          signed += 1;
          return { signatureMapB64url: "live" };
        },
      }),
      { network },
    );
    return { session, signed: () => signed };
  }

  beforeEach(() => {
    clearLiveWalletSessionsForTests();
  });

  it("M19: a live session whose WalletConnect pairing is gone is not reused", async () => {
    const live = liveSession(entry.accountId, "mainnet");
    registerLiveWalletSession(live.session);
    let connectCalls = 0;
    const goneConnector = {
      sessionState: () => "gone",
      connect: async () => {
        connectCalls += 1;
        throw new Error("Reconnect required");
      },
    } as unknown as WalletConnector;
    const wrapped = sessionForStoredAccount(entry, goneConnector);
    expect(wrapped).not.toBe(live.session);
    await expect(wrapped.signMessage("hello")).rejects.toThrow(/Reconnect required/);
    expect(connectCalls).toBe(1);
    expect(live.signed()).toBe(0);
  });

  it("M20: a live session on a non-mainnet network is not reused", async () => {
    const live = liveSession(entry.accountId, "testnet");
    registerLiveWalletSession(live.session as never);
    let connectCalls = 0;
    const connector = {
      sessionState: () => "live",
      connect: async () => {
        connectCalls += 1;
        throw new Error("Reconnect required");
      },
    } as unknown as WalletConnector;
    const wrapped = sessionForStoredAccount(entry, connector);
    expect(wrapped).not.toBe(live.session);
    await expect(wrapped.signMessage("hello")).rejects.toThrow(/Reconnect required/);
    expect(connectCalls).toBe(1);
    expect(live.signed()).toBe(0);
  });

  it("control: a live mainnet session that is not gone IS reused", async () => {
    const live = liveSession(entry.accountId, "mainnet");
    registerLiveWalletSession(live.session);
    const connector = {
      sessionState: () => "live",
      connect: async () => {
        throw new Error("Reconnect required");
      },
    } as unknown as WalletConnector;
    const wrapped = sessionForStoredAccount(entry, connector);
    expect(wrapped).toBe(live.session);
    await wrapped.signMessage("hello");
    expect(live.signed()).toBe(1);
  });

  it("M13: App startup restore calls ensureReady passively (interactiveDeviceLink: false)", async () => {
    const restored = createMemorySession({ accountId: "0.0.9690555" });
    const calls: unknown[] = [];
    const base = composerRuntime();
    const runtime = {
      ...base,
      connector: { ...base.connector, restore: async () => restored },
      chat: {
        ...base.chat,
        ensureReady: async (_s: unknown, options?: unknown) => {
          calls.push(options);
        },
        openSelf: async () => ({ topicId: null, status: "" }),
      },
    };
    try {
      renderApp("/", runtime as never);
      await waitFor(() => expect(calls.length).toBeGreaterThan(0));
      for (const options of calls) {
        expect(options).toEqual({ interactiveDeviceLink: false });
      }
    } finally {
      cleanup();
      useSession.getState().setSession(null);
    }
  });
});
