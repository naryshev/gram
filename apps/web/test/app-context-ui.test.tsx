import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { ed25519 } from "@noble/curves/ed25519.js";
import { CipherSuite, DhkemX25519HkdfSha256, HkdfSha256, Aes128Gcm } from "@hpke/core";
import { encodeBase64Url } from "@gram/protocol";

const stores = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../src/lib/keystore-idb.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/lib/keystore-idb.js")>();
  const { memoryKeyStore: mem } = await import("@gram/crypto");
  return {
    ...orig,
    indexedDbKeyStore: (namespace: string) => {
      if (!stores.has(namespace)) stores.set(namespace, mem());
      return stores.get(namespace);
    },
  };
});

import { createMemorySession } from "../src/adapters/hedera-session.js";
import { useSession } from "../src/state/session.js";
import { writeStoredTokens } from "../src/lib/api-session.js";
import { resetAppConsent } from "../src/lib/app-consent-store.js";
import { createDevice, saveDevice } from "../src/lib/device-keys.js";
import { indexedDbKeyStore } from "../src/lib/keystore-idb.js";
import { composerRuntime } from "./composer-runtime.js";
const leafApps = vi.hoisted(() => ({ apps: [] as string[] }));
vi.mock("../src/lib/app-session-leaves.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/app-session-leaves.js")>()),
  readThreadSessionApps: async () => leafApps.apps,
}));
import { renderApp } from "./render-app.js";

const SELF = "0.0.1234";
const PEER = "0.0.5678";
const OWNER = "0.0.4242";
const APP = "dapp_" + "a".repeat(32);
const CONV = "convAAAAAAAAAAAAAAAAAA";
const HANDLE = "handleBBBBBBBBBBBBBBBB";
const SUITE = "HPKE-v1-0020-0001-0001";
const te = new TextEncoder();
const b64 = (b: Uint8Array) => encodeBase64Url(b);

let appSk: Uint8Array;
let registry: Record<string, unknown>;
let ownerKeyHex: string;
let published: { publicKey: string } | null;
let sealed: unknown;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function makeRegistry() {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const wallet = PrivateKey.generateED25519();
  appSk = ed25519.utils.randomSecretKey();
  const signingPub = b64(ed25519.getPublicKey(appSk));
  const text = [
    "gram: register notification dapp",
    "v: 1",
    "server: app.usegram.app",
    "network: mainnet",
    `dapp-id: ${APP}`,
    `account: ${OWNER}`,
    "name: Hashpop",
    "domains: hashpop.io",
    `signing-key-ed25519: ${signingPub}`,
    `nonce: ${"0".repeat(32)}`,
    "expires-at: 2027-01-01T00:00:00Z",
    "Signing this message registers the dApp, domains and signing key above with Gram. It does not move funds or authorize any transaction.",
  ].join("\n");
  const prefix = te.encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
  const keyId = b64(new Uint8Array(await crypto.subtle.digest("SHA-256", ed25519.getPublicKey(appSk))).subarray(0, 16));
  ownerKeyHex = wallet.publicKey.toStringRaw();
  registry = {
    dappId: APP,
    name: "Hashpop",
    account: OWNER,
    domains: ["hashpop.io"],
    status: "approved",
    senderClass: "standard",
    signingKey: { keyId, publicKey: signingPub, alg: "Ed25519" },
    registration: {
      text,
      walletSignature: b64(wallet.sign(prefix)),
      walletKeyType: "ed25519",
      walletPublicKeyHex: ownerKeyHex,
    },
    signingKeySignature: b64(ed25519.sign(te.encode("gram/notify/register-key/v1\n" + text), appSk)),
    revision: 1,
    approvedAt: "2026-12-30T00:00:00Z",
  };
  return keyId;
}

async function sealContext(pubB64: string, deviceId: string, keyId: string, appKeyId: string, title: string) {
  const pub = Uint8Array.from(atob(pubB64.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const context = { kind: "listing", externalId: "123", title, url: null };
  const contextJson = JSON.stringify(context);
  const sigInput = ["gram/context/sig/v1", SUITE, "hedera:mainnet", HANDLE, APP, "1", "app", appKeyId, contextJson];
  const sig = b64(ed25519.sign(te.encode(JSON.stringify(sigInput)), appSk));
  const inner = te.encode(JSON.stringify({ context, signerType: "app", signerId: appKeyId, sig }));
  const padded = new Uint8Array(1024);
  padded[0] = inner.length >> 8;
  padded[1] = inner.length & 0xff;
  padded.set(inner, 2);
  const suite = new CipherSuite({ kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes128Gcm() });
  const recipientPublicKey = await suite.kem.deserializePublicKey(pub as unknown as ArrayBuffer);
  const fields = [HANDLE, APP, "1", SELF, deviceId, keyId];
  const info = te.encode(JSON.stringify(["gram/context/hpke/v1", "hedera:mainnet", ...fields]));
  const aad = te.encode(JSON.stringify(["gram/context/aad/v1", SUITE, "hedera:mainnet", ...fields]));
  const out = await suite.seal({ recipientPublicKey, info: info as unknown as ArrayBuffer }, padded as unknown as ArrayBuffer, aad as unknown as ArrayBuffer);
  return {
    v: 1,
    suite: SUITE,
    account: SELF,
    deviceId,
    keyId,
    enc: b64(new Uint8Array(out.enc)),
    ct: b64(new Uint8Array(out.ct)),
  };
}

let deviceId = "";

beforeEach(async () => {
  stores.clear();
  published = null;
  sealed = null;
  realtime.length = 0;
  sessionStorage.clear();
  localStorage.clear();
  writeStoredTokens(SELF, { access: "access-self", refresh: "refresh-self" });
  useSession.getState().setSession(createMemorySession({ accountId: SELF }));
  useSession.setState({ threads: { [PEER]: [{ from: PEER, text: "hello from peer", id: "m1" }] } });
  const device = await createDevice(SELF);
  await saveDevice(indexedDbKeyStore(SELF + ":device"), device);
  deviceId = device.material.deviceId;
  await makeRegistry();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "https://gram.test");
      const method = init?.method ?? "GET";
      const p = url.pathname;
      if (p === "/v1/capabilities") return json({ appConsent: true, conversationContext: true });
      if (p === `/v1/notify/dapps/${APP}`) return json(registry);
      if (p === "/v1/me/apps") return json({ apps: [{ appId: APP, chat: "allowed", notify: "none", app: null, updatedAt: null }], nextCursor: null });
      if (p === "/v1/me/context-keys/current" && method === "PUT") {
        published = JSON.parse(String(init?.body));
        return json({ ok: true });
      }
      if (p === "/v1/conversations") return json({ conversations: [{ id: CONV, kind: "dm", members: [SELF, PEER] }] });
      if (p === `/v1/conversations/${CONV}/context`) {
        return json({ contexts: [{ conversationId: CONV, conversationHandle: HANDLE, appId: APP, revision: 1, updatedAt: null, sealed }] });
      }
      if (p.startsWith("/v1/directory/")) return json({ devices: [] });
      return json({}, 404);
    }),
  );
});

afterEach(() => {
  resetAppConsent();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const realtime: Array<() => void> = [];

function runtime() {
  const rt = composerRuntime();
  (rt.chat as { onRealtime?: unknown }).onRealtime = (listener: () => void) => {
    realtime.push(listener);
    return () => undefined;
  };
  rt.apiUrl = "https://gram.test";
  rt.mirror = {
    async getAccount(accountId: string) {
      return { accountId, tinybars: 1n, hbar: "0", keyType: "ED25519", keyHex: ownerKeyHex } as never;
    },
    async getMessages() {
      return [];
    },
    async getTransaction() {
      return null;
    },
  };
  leafApps.apps = [APP];
  return rt;
}

async function publishKey(): Promise<{ keyId: string }> {
  renderApp(`/chats/${PEER}`, runtime());
  await waitFor(() => expect(published).not.toBeNull());
  const pub = Uint8Array.from(atob(published!.publicKey.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const keyId = b64(new Uint8Array(await crypto.subtle.digest("SHA-256", pub)).subarray(0, 16));
  return { keyId };
}

describe("decrypted context titles in the thread banner", () => {
  it("shows a valid decrypted title with the Provided by label", async () => {
    const { keyId } = await publishKey();
    const appKeyId = (registry.signingKey as { keyId: string }).keyId;
    sealed = await sealContext(published!.publicKey, deviceId, keyId, appKeyId, "Listing #123");
    for (const l of realtime) l();
    expect(await screen.findByText("Listing #123", {}, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.getByText("Provided by Hashpop (hashpop.io)")).toBeInTheDocument();
  });

  it.each([
    ["bidi", "Listing \u202E321#"],
    ["zero-width", "Listing\u200B #123"],
    ["tag", "\u{E0041}Listing #123"],
    ["control", "Listing\u0007 #123"],
    ["soft hyphen", "List\u00ADing #123"],
  ])("rejects a decrypted title with %s characters and keeps Provided by", async (_name, title) => {
    const { keyId } = await publishKey();
    const appKeyId = (registry.signingKey as { keyId: string }).keyId;
    sealed = await sealContext(published!.publicKey, deviceId, keyId, appKeyId, title);
    for (const l of realtime) l();
    await new Promise((r) => setTimeout(r, 600));
    expect(screen.getByText("Provided by Hashpop (hashpop.io)")).toBeInTheDocument();
    expect(document.querySelector(".app-context-title")).toBeNull();
    expect(document.body.textContent).not.toContain("Listing");
    expect(document.body.textContent).not.toContain("List");
  });
});

describe("app-facing surfaces", () => {
  it("never sends the global conversation id or handle to a parent frame", async () => {
    const spy = vi.spyOn(window, "postMessage");
    const parentSpy = vi.fn();
    Object.defineProperty(window, "parent", { value: { postMessage: parentSpy }, configurable: true });
    const { keyId } = await publishKey();
    const appKeyId = (registry.signingKey as { keyId: string }).keyId;
    sealed = await sealContext(published!.publicKey, deviceId, keyId, appKeyId, "Listing #123");
    for (const l of realtime) l();
    await screen.findByText("Listing #123", {}, { timeout: 4000 });
    const payloads = [...spy.mock.calls.map((c) => c[0]), ...parentSpy.mock.calls.map((c) => c[0])].map((p) =>
      JSON.stringify(p) ?? "",
    );
    for (const p of payloads) {
      expect(p).not.toContain(CONV);
      expect(p).not.toContain(HANDLE);
    }
    expect(document.body.innerHTML).not.toContain(CONV);
    expect(document.body.innerHTML).not.toContain(HANDLE);
    expect(window.location.href).not.toContain(CONV);
  });
});

