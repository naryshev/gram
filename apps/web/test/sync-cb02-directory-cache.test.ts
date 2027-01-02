import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";

function stores(): (name: string) => KeyStore {
  const map = new Map<string, KeyStore>();
  return (name) => {
    const existing = map.get(name);
    if (existing) return existing;
    const created = memoryKeyStore();
    map.set(name, created);
    return created;
  };
}

class MockSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = MockSocket.OPEN;
  listeners: Record<string, Array<(event?: { data?: string }) => void>> = {};
  addEventListener(type: string, listener: (event?: { data?: string }) => void): void {
    this.listeners[type] = [...(this.listeners[type] ?? []), listener];
  }
  emit(type: string, event?: { data?: string }): void {
    for (const l of this.listeners[type] ?? []) l(event);
  }
  send(): void {}
  close(): void {
    this.readyState = MockSocket.CLOSED;
  }
}

describe("CB-02: syncDirectory single-flight, freshness cache & forced security reads", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("caches UI/poll loadThread reads within 15s while forcing cache:no-store directory reads on sends & security paths (F1, F3)", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const aliceKey = PrivateKey.generateED25519();
    const bobKey = PrivateKey.generateED25519();
    const keys = new Map<string, string>([
      ["0.0.910001", aliceKey.publicKey.toStringRaw()],
      ["0.0.910002", bobKey.publicKey.toStringRaw()],
    ]);

    let mirrorCalls = 0;
    const mirror: MirrorClient = {
      async getAccount(accountId) {
        mirrorCalls += 1;
        const keyHex = keys.get(accountId);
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

    const fake = createFakeV1();
    const dirRequests: Array<{ url: string; cache: RequestCache | undefined }> = [];
    const countingFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/v1/directory")) {
        dirRequests.push({ url, cache: init?.cache });
      }
      return fake.fetch(input, init);
    };

    const makeSession = (accountId: string, key: typeof aliceKey) =>
      createMemorySession({
        accountId,
        signMessage: async (text) => {
          const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
          return { signatureMapB64url: encodeBase64Url(key.sign(prefix)) };
        },
      });

    const alice = createChatService(mirror, null, stores(), undefined, {
      ...apiChatOptions(fake),
      fetch: countingFetch,
    });
    const bob = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await alice.ensureReady(makeSession("0.0.910001", aliceKey));
    await bob.ensureReady(makeSession("0.0.910002", bobKey));

    const opened = await alice.openPeer("0.0.910002");
    expect(opened.topicId).toBeTruthy();

    // 1. UI/poll reads (10x loadThread within 15s) must use the freshness cache (0 directory/mirror calls).
    dirRequests.length = 0;
    mirrorCalls = 0;
    for (let i = 0; i < 10; i += 1) {
      await alice.loadThread("0.0.910002");
    }
    expect(dirRequests.length).toBe(0);
    expect(mirrorCalls).toBe(0);

    // 2. Security-critical sendText MUST force a fresh directory read with cache: "no-store" (F1 + F3).
    await alice.sendText("0.0.910002", "msg-forced");
    expect(dirRequests.length).toBeGreaterThanOrEqual(1);
    expect(dirRequests.every((r) => r.cache === "no-store")).toBe(true);

    // 3. pollInbox MUST force a fresh directory read with cache: "no-store" (F1 + F3).
    dirRequests.length = 0;
    await alice.pollInbox();
    expect(dirRequests.length).toBeGreaterThanOrEqual(1);
    expect(dirRequests.every((r) => r.cache === "no-store")).toBe(true);

    // 4. listDevices and refreshAll force fresh directory reads with cache: "no-store".
    dirRequests.length = 0;
    await alice.listDevices();
    expect(dirRequests.length).toBeGreaterThanOrEqual(1);
    expect(dirRequests.every((r) => r.cache === "no-store")).toBe(true);

    dirRequests.length = 0;
    await alice.refreshAll();
    expect(dirRequests.length).toBeGreaterThanOrEqual(1);
    expect(dirRequests.every((r) => r.cache === "no-store")).toBe(true);
  });

  it("coalesces concurrent forced directory reads into 1 single-flight request", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const aliceKey = PrivateKey.generateED25519();
    const keyHex = aliceKey.publicKey.toStringRaw();

    const mirror: MirrorClient = {
      async getAccount(accountId) {
        return { accountId, tinybars: 500_000_000n, hbar: "5", keyType: "ED25519", keyHex };
      },
      async getMessages() {
        return [];
      },
      async getTransaction() {
        return null;
      },
    };

    const fake = createFakeV1();
    let dirCalls = 0;
    let releaseDir: () => void = () => {};
    let holdDir = false;
    const controlledFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/v1/directory")) {
        dirCalls += 1;
        if (holdDir) {
          await new Promise<void>((resolve) => {
            releaseDir = resolve;
          });
        }
      }
      return fake.fetch(input, init);
    };

    const alice = createChatService(mirror, null, stores(), undefined, {
      ...apiChatOptions(fake),
      fetch: controlledFetch,
    });
    await alice.ensureReady(
      createMemorySession({
        accountId: "0.0.910003",
        signMessage: async (text) => {
          const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
          return { signatureMapB64url: encodeBase64Url(aliceKey.sign(prefix)) };
        },
      }),
    );

    dirCalls = 0;
    holdDir = true;
    const concurrent = Promise.all([
      alice.listDevices(),
      alice.listDevices(),
      alice.listDevices(),
      alice.listDevices(),
      alice.listDevices(),
    ]);
    await new Promise((r) => setTimeout(r, 15));
    expect(dirCalls).toBe(1);
    holdDir = false;
    releaseDir();
    await concurrent;
    expect(dirCalls).toBe(1);
  });

  it("F2: does not overwrite WS dir invalidation when an in-flight sync finishes after the event", async () => {
    const sockets: MockSocket[] = [];
    class TrackedSocket extends MockSocket {
      constructor() {
        super();
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", TrackedSocket);

    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const aliceKey = PrivateKey.generateED25519();
    const bobKey = PrivateKey.generateED25519();
    const keys = new Map<string, string>([
      ["0.0.910004", aliceKey.publicKey.toStringRaw()],
      ["0.0.910005", bobKey.publicKey.toStringRaw()],
    ]);

    const mirror: MirrorClient = {
      async getAccount(accountId) {
        const keyHex = keys.get(accountId);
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

    const fake = createFakeV1();
    let dirCalls = 0;
    let holdNextDir = false;
    let releaseDir: () => void = () => {};
    const countingFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/v1/directory")) {
        dirCalls += 1;
        if (holdNextDir) {
          holdNextDir = false;
          await new Promise<void>((resolve) => {
            releaseDir = resolve;
          });
        }
      }
      return fake.fetch(input, init);
    };

    const makeSession = (accountId: string, key: typeof aliceKey) =>
      createMemorySession({
        accountId,
        signMessage: async (text) => {
          const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
          return { signatureMapB64url: encodeBase64Url(key.sign(prefix)) };
        },
      });

    const alice = createChatService(mirror, null, stores(), undefined, {
      ...apiChatOptions(fake),
      fetch: countingFetch,
    });
    const bob = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await alice.ensureReady(makeSession("0.0.910004", aliceKey));
    await new Promise((r) => setTimeout(r, 20));
    const aliceSocket = sockets[sockets.length - 1]!;
    expect(aliceSocket).toBeTruthy();
    await bob.ensureReady(makeSession("0.0.910005", bobKey));
    await alice.openPeer("0.0.910005");

    // Start a directory sync and pause it mid-flight.
    dirCalls = 0;
    holdNextDir = true;
    const inFlightSync = alice.listDevices();
    await new Promise((r) => setTimeout(r, 15));
    expect(dirCalls).toBe(1);

    // While that sync is in flight, a WS "dir" invalidation arrives for Bob (0.0.910005).
    aliceSocket.emit("message", {
      data: JSON.stringify({ type: "dir", account: "0.0.910005" }),
    });

    // Now let the pre-invalidation sync finish. It MUST NOT mark 0.0.910005 fresh!
    releaseDir();
    await inFlightSync;

    // A subsequent cached UI/poll read (loadThread) MUST fetch fresh directory state for 0.0.910005.
    await alice.loadThread("0.0.910005");
    expect(dirCalls).toBe(2);
  });
});
