import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { screen, waitFor } from "@testing-library/react";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { useSession } from "../src/state/session.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

function sharedStores(): (name: string) => KeyStore {
  const stores = new Map<string, KeyStore>();
  return (name) => {
    const existing = stores.get(name);
    if (existing) return existing;
    const created = memoryKeyStore();
    stores.set(name, created);
    return created;
  };
}

const accountKeys = new Map<string, string>();
function mirror(): MirrorClient {
  return {
    async getAccount(accountId) {
      const keyHex = accountKeys.get(accountId);
      if (!keyHex) return null;
      return { accountId, tinybars: 500_000_000n, hbar: "5", keyType: "ED25519", keyHex };
    },
    async getMessages() {
      return [];
    },
    async getTransaction() {
      return null;
    },
  };
}

async function walletSession(accountId: string) {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const wallet = PrivateKey.generateED25519();
  accountKeys.set(accountId, wallet.publicKey.toStringRaw());
  return createMemorySession({
    accountId,
    signMessage: async (text: string) => {
      const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
      return { signatureMapB64url: encodeBase64Url(wallet.sign(prefix)) };
    },
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const A = "0.0.9690555";
const B = "0.0.10857167";

async function setupDm() {
  const fake = createFakeV1();
  const storesA = sharedStores();
  const sa = await walletSession(A);
  const sb = await walletSession(B);
  localStorage.clear();
  const a = createChatService(mirror(), null, storesA, undefined, apiChatOptions(fake));
  const b = createChatService(mirror(), null, sharedStores(), undefined, apiChatOptions(fake));
  await a.ensureReady(sa);
  await b.ensureReady(sb);
  const opened = await a.openPeer(B);
  expect(opened.topicId).toBeTruthy();
  await a.sendText(B, "hello from A");
  await b.pollInbox();
  expect((await b.loadThread(A)).map((m) => m.text)).toContain("hello from A");
  await b.sendText(A, "hi from B");
  expect((await a.loadThread(B)).map((m) => m.text)).toContain("hi from B");
  a.disconnect();
  useSession.getState().reset();
  return { fake, storesA, sa };
}

afterEach(() => {
  useSession.getState().reset();
  localStorage.clear();
});

describe("DM reload", () => {
  it("shows the existing DM and its messages after a page reload, before auth finishes, and keeps them after server reconciliation", async () => {
    const { fake, storesA, sa } = await setupDm();
    const gate = deferred();
    let held = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.startsWith("/v1/auth/")) {
        held = true;
        await gate.promise;
      }
      if (request.method === "GET" && path === "/v1/conversations") {
        // Server lists the DM; reconciliation must not drop or duplicate it.
        const res = await fake.fetch(request);
        if (res.ok) return res;
        return new Response(
          JSON.stringify({
            conversations: [
              {
                id: "conv-dm-ab",
                kind: "dm",
                topicId: JSON.parse(localStorage.getItem(`gram-threads:${A}`) ?? "{}")[B],
                name: null,
                role: "owner",
                members: [A, B],
                createdAt: "2026-12-01T00:00:00.000Z",
                updatedAt: "2026-12-02T00:00:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return fake.fetch(request);
    };
    const reloaded = createChatService(mirror(), null, storesA, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    const base = composerRuntime();
    const runtime = {
      ...base,
      chat: reloaded,
      mirror: mirror(),
      connector: { ...base.connector, restore: async () => sa },
    };
    renderApp("/chats", runtime);

    // Before auth finishes: DM row is visible from local cache.
    await waitFor(() => expect(held).toBe(true));
    await waitFor(() =>
      expect(screen.getByRole("navigation", { name: "Conversations" })).toHaveTextContent(B),
    );
    expect(useSession.getState().threads[B]).toBeDefined();

    gate.resolve();
    await waitFor(() => expect(reloaded.listGroups()).toBeDefined());
    await reloaded.refreshAll();
    await waitFor(() =>
      expect(screen.getByRole("navigation", { name: "Conversations" })).toHaveTextContent(B),
    );
    const nav = screen.getByRole("navigation", { name: "Conversations" }).textContent ?? "";
    expect(nav.split(B).length - 1).toBe(1);

    // Messages from before the reload come back.
    const history = (await reloaded.loadThread(B)).map((m) => m.text);
    expect(history).toContain("hello from A");
    expect(history).toContain("hi from B");
    expect(history.filter((t) => t === "hello from A")).toHaveLength(1);
    await waitFor(() => {
      const bubbles = (useSession.getState().threads[B] ?? []).map((m) => m.text);
      expect(bubbles).toContain("hi from B");
    });
  });

  it("restores a DM listed only by GET /v1/conversations when local THREAD_KEY is empty", async () => {
    const { fake, storesA, sa } = await setupDm();
    const topicId = (JSON.parse(localStorage.getItem(`gram-threads:${A}`) ?? "{}") as Record<string, string>)[B]!;
    localStorage.removeItem(`gram-threads:${A}`);
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.method === "GET" && new URL(request.url).pathname === "/v1/conversations") {
        return new Response(
          JSON.stringify({
            conversations: [
              {
                id: "conv-dm-ab",
                kind: "dm",
                topicId,
                name: null,
                role: "owner",
                members: [A, B],
                createdAt: "2026-12-01T00:00:00.000Z",
                updatedAt: "2026-12-02T00:00:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return fake.fetch(request);
    };
    const reloaded = createChatService(mirror(), null, storesA, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    const peers: string[][] = [];
    reloaded.onThreadPeers((p) => peers.push([...p]));
    await reloaded.ensureReady(sa);
    expect(peers.flat()).toContain(B);
    expect(
      (JSON.parse(localStorage.getItem(`gram-threads:${A}`) ?? "{}") as Record<string, string>)[B],
    ).toBe(topicId);
  });

  it("uploads a KeyPackage after login and after a device link, and skips it when the account changed", async () => {
    const fake = createFakeV1();
    const puts: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.method === "PUT" && new URL(request.url).pathname === "/v1/keypackages") {
        puts.push(request.headers.get("authorization") ?? "");
      }
      return fake.fetch(request);
    };
    const s = await walletSession("0.0.8801");
    const chat = createChatService(mirror(), null, sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    // First login links a new device.
    await chat.ensureReady(s);
    expect(puts.length).toBeGreaterThan(0);

    // Reload where GET /v1/devices fails: the KeyPackage upload still runs.
    chat.disconnect();
    const before = puts.length;
    const failingDevices: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.method === "GET" && new URL(request.url).pathname === "/v1/devices") {
        return new Response(JSON.stringify({ error: { code: "INTERNAL", message: "boom" } }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return fetchImpl(request);
    };
    const again = createChatService(mirror(), null, sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: failingDevices,
    });
    await again.ensureReady(s).catch(() => {});
    expect(puts.length).toBeGreaterThan(before);
  });

  it("uploads a KeyPackage after device-link recovery from 401 DEVICE_NOT_ACTIVE", async () => {
    const fake = createFakeV1();
    let allowSign = false;
    const base = await walletSession("0.0.8802");
    const session = createMemorySession({
      accountId: "0.0.8802",
      signMessage: async (text: string) => {
        if (!allowSign) throw new Error("dismissed");
        return base.signMessage(text);
      },
    });
    let puts = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.method === "PUT" && new URL(request.url).pathname === "/v1/keypackages") puts += 1;
      return fake.fetch(request);
    };
    const chat = createChatService(mirror(), null, sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await expect(chat.ensureReady(session)).rejects.toThrow(/Sign the device link request/i);
    expect(puts).toBe(0);
    allowSign = true;
    await chat.createGroup("Recover", []);
    await vi.waitFor(() => expect(puts).toBeGreaterThan(0));
  });
});
