import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { ed25519 } from "@noble/curves/ed25519.js";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import { PENDING_BIND_TTL_MS, readPendingBind } from "../src/lib/pending-bind.js";
import { devicePkB64, loadDevice } from "../src/lib/device-keys.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";
import { DeviceLinkRetryBanner, DEVICE_LINK_RESUMED_MESSAGE } from "../src/components/DeviceLinkRetryBanner.js";
import { RuntimeProvider } from "../src/components/RuntimeProvider.js";
import { useSession } from "../src/state/session.js";

const wcMock = vi.hoisted(() => ({ live: true, deeplinks: 0 }));
vi.mock("../src/adapters/wallet-connect.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/adapters/wallet-connect.js")>();
  return {
    ...actual,
    openHashPackApp: () => {
      wcMock.deeplinks += 1;
      return true;
    },
    walletSessionIsLive: () => wcMock.live,
  };
});

function hexOf(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function makeWallet(accountId: string) {
  const priv = ed25519.utils.randomSecretKey();
  const pub = ed25519.getPublicKey(priv);
  const keyHex = hexOf(pub);
  const signRaw = (text: string) => {
    const prefixed = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
    return encodeBase64Url(ed25519.sign(prefixed, priv));
  };
  return { accountId, keyHex, signRaw };
}

function makeMirror(accounts: Record<string, { keyHex: string }>): MirrorClient {
  return {
    async getAccount(accountId: string) {
      const a = accounts[accountId];
      if (!a) return null;
      return {
        accountId,
        keyHex: a.keyHex,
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

function sharedStores() {
  const map = new Map<string, KeyStore>();
  return (name: string) => {
    let s = map.get(name);
    if (!s) {
      s = memoryKeyStore();
      map.set(name, s);
    }
    return s;
  };
}

function countFetch(fake: ReturnType<typeof createFakeV1>) {
  const counts = { prepare: 0, register: 0, authToken: 0 };
  const fetchImpl: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const path = new URL(req.url).pathname;
    if (path === "/v1/devices/prepare") counts.prepare += 1;
    if (path === "/v1/devices/register") counts.register += 1;
    if (path === "/v1/auth/token") counts.authToken += 1;
    return fake.fetch(req);
  };
  return { fetchImpl, counts };
}

beforeEach(() => {
  localStorage.clear();
  wcMock.live = true;
  wcMock.deeplinks = 0;
  useSession.getState().setSession(null);
});

afterEach(() => {
  useSession.getState().setSession(null);
});

describe("CB-11: passive device bind on load and persisted single-flight resume", () => {
  it("causes ZERO prepare/sign prompts on load for an unlinked device, and prompts ONCE on explicit Link tap", async () => {
    const wallet = makeWallet("0.0.10857167");
    const fake = createFakeV1();
    const { fetchImpl, counts } = countFetch(fake);
    const stores = sharedStores();
    let signCalls = 0;
    const session = createMemorySession({
      accountId: wallet.accountId,
      signMessage: async (text) => {
        signCalls += 1;
        return { signatureMapB64url: wallet.signRaw(text) };
      },
    });
    const chat = createChatService(
      makeMirror({ [wallet.accountId]: { keyHex: wallet.keyHex } }),
      null,
      stores,
      undefined,
      { ...apiChatOptions(fake), fetch: fetchImpl },
    );

    // 1. Passive load (App.tsx restore) + background poll: ZERO prompts, ZERO prepare!
    await chat.ensureReady(session, { interactiveDeviceLink: false });
    await chat.pollInbox();
    expect(counts.prepare).toBe(0);
    expect(counts.register).toBe(0);
    expect(counts.authToken).toBe(0);
    expect(signCalls).toBe(0);
    expect(chat.deviceLinkPending?.()).toBe(true);
    expect(chat.hasPendingDeviceBind?.()).toBe(false);

    // 2. Banner offers clear "Link this device" button; explicit tap links in 1 prompt!
    useSession.getState().setSession(session);
    render(
      <RuntimeProvider
        runtime={{ chat, connector: {} as never, profileProviders: [], projectId: "p", apiUrl: "https://relay.test" } as never}
      >
        <DeviceLinkRetryBanner />
      </RuntimeProvider>,
    );
    const linkBtn = await screen.findByRole("button", { name: "Link this device" });
    fireEvent.click(linkBtn);
    await vi.waitFor(() => expect(chat.deviceLinkPending?.()).toBe(false), { timeout: 5000 });
    expect(wcMock.deeplinks).toBe(1);
    expect(counts.prepare).toBe(1);
    expect(signCalls).toBe(1);
    expect(counts.register).toBe(1);
  });

  it("persists an in-flight bind across reload: no second prompt on reload, shows resumed state, and reuses prepare on Retry", async () => {
    const wallet = makeWallet("0.0.10857168");
    const fake = createFakeV1();
    const { fetchImpl, counts } = countFetch(fake);
    const stores = sharedStores();
    let signCalls = 0;
    let hangFirstSign = true;
    const session = createMemorySession({
      accountId: wallet.accountId,
      signMessage: async (text) => {
        signCalls += 1;
        if (hangFirstSign) {
          // Simulate page reload before wallet answers (promise never resolves in tab 1).
          await new Promise<never>(() => undefined);
        }
        return { signatureMapB64url: wallet.signRaw(text) };
      },
    });
    const mirror = makeMirror({ [wallet.accountId]: { keyHex: wallet.keyHex } });

    // Tab 1: user taps "Link this device" -> prepare runs and persists BEFORE sign hangs.
    const tab1 = createChatService(mirror, null, stores, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    void tab1.ensureReady(session, { explicitDeviceLink: true });
    await vi.waitFor(() => expect(signCalls).toBe(1), { timeout: 5000 });
    expect(counts.prepare).toBe(1);
    expect(counts.register).toBe(0);

    // Verify persisted pending bind exists in localStorage.
    const device = (await loadDevice(stores(`${wallet.accountId}:device`), wallet.accountId))!;
    const stored = readPendingBind(wallet.accountId, device.material.deviceId, devicePkB64(device));
    expect(stored).not.toBeNull();
    expect(stored!.accountId).toBe(wallet.accountId);

    // Tab 2 (simulated reload): passive load MUST NOT prompt or call prepare again!
    hangFirstSign = false;
    const tab2 = createChatService(mirror, null, stores, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await tab2.ensureReady(session, { interactiveDeviceLink: false });
    expect(counts.prepare).toBe(1);
    expect(signCalls).toBe(1);
    expect(tab2.deviceLinkPending?.()).toBe(true);
    expect(tab2.hasPendingDeviceBind?.()).toBe(true);

    // Banner shows resumed "Waiting for HashPack approval..." + Open HashPack + Retry.
    useSession.getState().setSession(session);
    render(
      <RuntimeProvider
        runtime={{ chat: tab2, connector: {} as never, profileProviders: [], projectId: "p", apiUrl: "https://relay.test" } as never}
      >
        <DeviceLinkRetryBanner />
      </RuntimeProvider>,
    );
    expect(await screen.findByText(DEVICE_LINK_RESUMED_MESSAGE)).toBeTruthy();
    const retryBtn = screen.getByRole("button", { name: "Retry" });

    // Explicit Retry reuses the persisted prepare template (NO second /v1/devices/prepare!) and finishes!
    fireEvent.click(retryBtn);
    await vi.waitFor(() => expect(tab2.deviceLinkPending?.()).toBe(false), { timeout: 5000 });
    expect(counts.prepare).toBe(1);
    expect(signCalls).toBe(2);
    expect(counts.register).toBe(1);
    expect(readPendingBind(wallet.accountId, device.material.deviceId, devicePkB64(device))).toBeNull();
  });

  it("reuses the exact same persisted challenge on Retry within the 300s TTL (no new prepare)", async () => {
    const wallet = makeWallet("0.0.10857169");
    const fake = createFakeV1();
    const { fetchImpl, counts } = countFetch(fake);
    const stores = sharedStores();
    const mirror = makeMirror({ [wallet.accountId]: { keyHex: wallet.keyHex } });

    const signedTexts: string[] = [];
    let hangFirst = true;
    const session = createMemorySession({
      accountId: wallet.accountId,
      signMessage: async (text) => {
        signedTexts.push(text);
        if (hangFirst) await new Promise<never>(() => undefined);
        return { signatureMapB64url: wallet.signRaw(text) };
      },
    });

    const tab1 = createChatService(mirror, null, stores, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    void tab1.ensureReady(session, { explicitDeviceLink: true });
    await vi.waitFor(() => expect(signedTexts).toHaveLength(1), { timeout: 5000 });
    expect(counts.prepare).toBe(1);

    // Reload within 300s TTL: passive load causes 0 prompts and 0 new prepares.
    hangFirst = false;
    const tab2 = createChatService(mirror, null, stores, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await tab2.ensureReady(session, { interactiveDeviceLink: false });
    expect(counts.prepare).toBe(1);
    expect(signedTexts).toHaveLength(1);
    expect(tab2.hasPendingDeviceBind?.()).toBe(true);

    // Explicit Retry within TTL re-signs the EXACT same persisted challenge (0 new prepare!).
    await tab2.ensureReady(session, { explicitDeviceLink: true });
    expect(counts.prepare).toBe(1);
    expect(signedTexts).toHaveLength(2);
    expect(signedTexts[1]).toBe(signedTexts[0]);
    expect(counts.register).toBe(1);
    expect(tab2.deviceLinkPending?.()).toBe(false);
  });

  it("clears an expired pending bind on load and re-offers Link this device without prompting", async () => {
    const wallet = makeWallet("0.0.10857170");
    const fake = createFakeV1();
    const { fetchImpl, counts } = countFetch(fake);
    const stores = sharedStores();
    const mirror = makeMirror({ [wallet.accountId]: { keyHex: wallet.keyHex } });

    let signCalls = 0;
    let hang = true;
    const session = createMemorySession({
      accountId: wallet.accountId,
      signMessage: async (text) => {
        signCalls += 1;
        if (hang) await new Promise<never>(() => undefined);
        return { signatureMapB64url: wallet.signRaw(text) };
      },
    });

    const tab1 = createChatService(mirror, null, stores, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    void tab1.ensureReady(session, { explicitDeviceLink: true });
    await vi.waitFor(() => expect(signCalls).toBe(1), { timeout: 5000 });

    // Expire the persisted record in localStorage.
    const device = (await loadDevice(stores(`${wallet.accountId}:device`), wallet.accountId))!;
    const key = `gram-pending-bind:v1:${wallet.accountId}:${device.material.deviceId}`;
    const raw = JSON.parse(localStorage.getItem(key)!) as Record<string, unknown>;
    raw.createdAtMs = Date.now() - PENDING_BIND_TTL_MS - 10_000;
    raw.expiresAtMs = Date.now() - 10_000;
    localStorage.setItem(key, JSON.stringify(raw));

    // Tab 2: passive load clears the expired bind, causes 0 prompts, and offers "Link this device".
    hang = false;
    const tab2 = createChatService(mirror, null, stores, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await tab2.ensureReady(session, { interactiveDeviceLink: false });
    expect(localStorage.getItem(key)).toBeNull();
    expect(tab2.hasPendingDeviceBind?.()).toBe(false);
    expect(tab2.deviceLinkPending?.()).toBe(true);
    expect(counts.prepare).toBe(1);
    expect(signCalls).toBe(1);

    // Explicit tap now runs a fresh prepare + 1 prompt and links!
    await tab2.ensureReady(session, { explicitDeviceLink: true });
    expect(counts.prepare).toBe(2);
    expect(signCalls).toBe(2);
    expect(counts.register).toBe(1);
    expect(tab2.deviceLinkPending?.()).toBe(false);
  });

  it("App.tsx startup restore always passes interactiveDeviceLink: false", async () => {
    // Static + runtime contract check: App.tsx must never call ensureReady(session) interactively on load.
    const [fs, path] = await Promise.all([import("node:fs"), import("node:path")]);
    const appSource = fs.readFileSync(path.resolve(process.cwd(), "src/App.tsx"), "utf8");
    expect(appSource).toMatch(/ensureReady\(\s*session\s*,\s*\{\s*interactiveDeviceLink:\s*false\s*\}\s*\)/);
  });

  it("enforces single-flight per (account, device): concurrent explicit taps send only 1 prepare and 1 sign", async () => {
    const wallet = makeWallet("0.0.10857171");
    const fake = createFakeV1();
    const { fetchImpl, counts } = countFetch(fake);
    const stores = sharedStores();
    const mirror = makeMirror({ [wallet.accountId]: { keyHex: wallet.keyHex } });

    let signCalls = 0;
    let releaseSign!: () => void;
    const session = createMemorySession({
      accountId: wallet.accountId,
      signMessage: async (text) => {
        signCalls += 1;
        await new Promise<void>((resolve) => {
          releaseSign = resolve;
        });
        return { signatureMapB64url: wallet.signRaw(text) };
      },
    });

    const chat = createChatService(mirror, null, stores, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    // Initial passive load creates the local device with 0 wallet prompts.
    await chat.ensureReady(session, { interactiveDeviceLink: false });
    expect(counts.prepare).toBe(0);
    expect(signCalls).toBe(0);
    // Two concurrent explicit taps share ONE prepare + ONE sign (single-flight).
    const p1 = chat.ensureReady(session, { explicitDeviceLink: true });
    const p2 = chat.ensureReady(session, { explicitDeviceLink: true });
    await vi.waitFor(() => expect(signCalls).toBe(1), { timeout: 5000 });
    await act(async () => {
      releaseSign();
    });
    await Promise.all([p1, p2]);
    expect(counts.prepare).toBe(1);
    expect(signCalls).toBe(1);
    expect(counts.register).toBe(1);
  });
});
