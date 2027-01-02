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

describe("CB-02: syncDirectory single-flight, freshness cache & mirror memoization", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("coalesces rapid pollInbox + loadThread + sendText calls without hammering /v1/directory or mirror.getAccount", async () => {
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
    let dirCalls = 0;
    const countingFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/v1/directory")) dirCalls += 1;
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

    // Reset counters after initial setup so we measure the hot messaging loop.
    dirCalls = 0;
    mirrorCalls = 0;

    // 10 rapid sends + 10 rapid pollInbox + 10 rapid loadThread (30 syncDirectory call sites)
    for (let i = 0; i < 10; i += 1) {
      await alice.sendText("0.0.910002", `msg-${i}`);
      await alice.pollInbox();
      await alice.loadThread("0.0.910002");
    }

    // Freshness cache must prevent all 30 redundant /v1/directory + mirror.getAccount calls!
    expect(dirCalls).toBe(0);
    expect(mirrorCalls).toBe(0);

    // Explicit forced refresh (listDevices / refreshAll) MUST bypass the freshness cache and hit /v1/directory.
    await alice.listDevices();
    expect(dirCalls).toBeGreaterThanOrEqual(1);
    const afterListDevices = dirCalls;

    await alice.refreshAll();
    expect(dirCalls).toBeGreaterThan(afterListDevices);
  });

  it("invalidates per-account directory cache immediately on WS dir event", async () => {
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
    const countingFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/v1/directory")) dirCalls += 1;
      return fake.fetch(input, init);
    };

    const alice = createChatService(mirror, null, stores(), undefined, {
      ...apiChatOptions(fake),
      fetch: countingFetch,
    });
    await alice.ensureReady(
      createMemorySession({
        accountId: "0.0.910001",
        signMessage: async (text) => {
          const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
          return { signatureMapB64url: encodeBase64Url(aliceKey.sign(prefix)) };
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(sockets.length).toBeGreaterThanOrEqual(1);

    // Warm cache -> pollInbox makes 0 directory calls.
    dirCalls = 0;
    await alice.pollInbox();
    expect(dirCalls).toBe(0);

    // WS dir event for 0.0.910001 invalidates cache -> next pollInbox fetches fresh directory!
    sockets[sockets.length - 1]!.emit("message", {
      data: JSON.stringify({ type: "dir", account: "0.0.910001" }),
    });
    await alice.pollInbox();
    expect(dirCalls).toBe(1);
  });
});
