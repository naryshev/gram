import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import {
  clearOutboxForAccount,
  enqueueOutbox,
  flushOutbox,
  outboxFor,
  setOutboxAccount,
} from "../src/lib/send-outbox.js";
import { createTopicSync, MAX_WS_SUB_TOPICS } from "../src/lib/ws-sync.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";

class MockSubSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: MockSubSocket[] = [];

  readyState = MockSubSocket.CONNECTING;
  url: string;
  sent: string[] = [];
  listeners: Record<string, Array<(event?: { data?: string }) => void>> = {};

  constructor(url: string) {
    this.url = url;
    MockSubSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (event?: { data?: string }) => void): void {
    this.listeners[type] = [...(this.listeners[type] ?? []), listener];
  }

  emit(type: string, event?: { data?: string }): void {
    if (type === "open") this.readyState = MockSubSocket.OPEN;
    if (type === "close") this.readyState = MockSubSocket.CLOSED;
    for (const listener of this.listeners[type] ?? []) listener(event);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === MockSubSocket.CLOSED) return;
    this.readyState = MockSubSocket.CLOSED;
    this.emit("close");
  }
}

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

describe("WS subscription chunking (<=200 topics)", () => {
  beforeEach(() => {
    MockSubSocket.instances = [];
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("chunks >200 topics into <=200-topic sub frames on open, update, and reconnect resubscribe", async () => {
    expect(MAX_WS_SUB_TOPICS).toBe(200);
    const client = {
      wsTicket: vi.fn(async () => ({ ticket: "t1", expires: new Date().toISOString() })),
      wsUrl: vi.fn((ticket: string) => `wss://ws.gram.test?ticket=${ticket}`),
    } as unknown as Parameters<typeof createTopicSync>[0]["client"];

    const sync = createTopicSync({
      client,
      onEvent: () => {},
      WebSocketImpl: MockSubSocket as unknown as typeof WebSocket,
    });

    const initialTopics = Array.from({ length: 450 }, (_, i) => `0.0.${10_000 + i}`);
    sync.start(initialTopics);
    await vi.advanceTimersByTimeAsync(0);

    const firstSocket = MockSubSocket.instances[0]!;
    firstSocket.emit("open");

    const openFrames = firstSocket.sent.map((raw) => (JSON.parse(raw) as { sub: string[] }).sub);
    expect(openFrames.map((f) => f.length)).toEqual([200, 200, 50]);
    expect(openFrames.every((f) => f.length <= MAX_WS_SUB_TOPICS)).toBe(true);
    expect(openFrames.flat()).toEqual(initialTopics);

    // Update with 405 topics while open
    firstSocket.sent = [];
    const updatedTopics = Array.from({ length: 405 }, (_, i) => `0.0.${20_000 + i}`);
    sync.update(updatedTopics);
    const updateFrames = firstSocket.sent.map((raw) => (JSON.parse(raw) as { sub: string[] }).sub);
    expect(updateFrames.map((f) => f.length)).toEqual([200, 200, 5]);
    expect(updateFrames.flat()).toEqual(updatedTopics);

    // Close and reconnect -> resubscribe must ALSO chunk at <=200
    firstSocket.emit("close");
    await vi.advanceTimersByTimeAsync(600);
    const secondSocket = MockSubSocket.instances[1]!;
    expect(secondSocket).toBeTruthy();
    secondSocket.emit("open");
    const resubFrames = secondSocket.sent.map((raw) => (JSON.parse(raw) as { sub: string[] }).sub);
    expect(resubFrames.map((f) => f.length)).toEqual([200, 200, 5]);
    expect(resubFrames.flat()).toEqual(updatedTopics);

    sync.stop();
  });
});

describe("Authenticated /v1/directory calls & 429 topic submit retry", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    clearOutboxForAccount("0.0.950001");
    setOutboxAccount("0.0.950001");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function makePair(
    interceptAliceFetch?: (
      url: string,
      init: RequestInit | undefined,
      next: typeof fetch,
    ) => Promise<Response>,
  ) {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const aliceKey = PrivateKey.generateED25519();
    const bobKey = PrivateKey.generateED25519();
    const keys = new Map<string, string>([
      ["0.0.950001", aliceKey.publicKey.toStringRaw()],
      ["0.0.950002", bobKey.publicKey.toStringRaw()],
    ]);

    const mirror: MirrorClient = {
      async getAccount(id) {
        const keyHex = keys.get(id);
        if (!keyHex) return null;
        return { accountId: id, tinybars: 500_000_000n, hbar: "5", keyType: "ED25519", keyHex };
      },
      async getMessages() {
        return [];
      },
      async getTransaction() {
        return null;
      },
    };

    const makeSession = (accountId: string, key: typeof aliceKey) =>
      createMemorySession({
        accountId,
        signMessage: async (text) => {
          const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
          return { signatureMapB64url: encodeBase64Url(key.sign(prefix)) };
        },
      });

    const fake = createFakeV1();
    const aliceFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (interceptAliceFetch) return interceptAliceFetch(url, init, fake.fetch);
      return fake.fetch(input, init);
    };

    const alice = createChatService(mirror, null, stores(), undefined, {
      ...apiChatOptions(fake),
      fetch: aliceFetch,
    });
    const bob = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));

    await alice.ensureReady(makeSession("0.0.950001", aliceKey));
    await bob.ensureReady(makeSession("0.0.950002", bobKey));

    const opened = await alice.openPeer("0.0.950002");
    await bob.pollInbox();
    await bob.loadThread("0.0.950001");

    return { alice, bob, topicId: opened.topicId! };
  }

  it("attaches Authorization Bearer token on /v1/directory calls while signed in", async () => {
    const dirAuthHeaders: Array<{ path: string; auth: string | null }> = [];
    const { alice } = await makePair(async (url, init, next) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/v1/directory" || parsed.pathname.startsWith("/v1/directory/")) {
        const h = new Headers(init?.headers);
        dirAuthHeaders.push({ path: parsed.pathname, auth: h.get("authorization") });
      }
      return next(url, init);
    });

    dirAuthHeaders.length = 0;
    await alice.refreshAll();
    expect(dirAuthHeaders.length).toBeGreaterThan(0);
    expect(dirAuthHeaders.every((row) => row.auth?.startsWith("Bearer "))).toBe(true);
  });

  it("queues on 429 from POST /v1/topics/:id/messages, shows pending, retries after Retry-After with same idempotency key, and delivers exactly once in order", async () => {
    let dmTopicId: string | null = null;
    let firstMsg429Injected = false;
    const seenIdempotencyKeys: string[] = [];
    let pendingObservedDuring429 = false;

    const { alice, bob, topicId } = await makePair(async (url, init, next) => {
      const parsed = new URL(url);
      const method = (init?.method ?? "GET").toUpperCase();
      if (dmTopicId && method === "POST" && parsed.pathname === `/v1/topics/${dmTopicId}/messages`) {
        const headers = new Headers(init?.headers);
        const idemKey = headers.get("idempotency-key") ?? "";
        seenIdempotencyKeys.push(idemKey);
        if (!firstMsg429Injected) {
          firstMsg429Injected = true;
          const queued = outboxFor("0.0.950001", "0.0.950002");
          if (queued.some((item) => item.status === "sending")) {
            pendingObservedDuring429 = true;
          }
          return new Response(
            JSON.stringify({ error: { code: "RATE_LIMITED", message: "Too many submits" } }),
            {
              status: 429,
              headers: {
                "content-type": "application/json",
                "retry-after": "1",
              },
            },
          );
        }
      }
      return next(url, init);
    });

    dmTopicId = topicId;
    enqueueOutbox("0.0.950001", "0.0.950002", "ordered-first-429");
    enqueueOutbox("0.0.950001", "0.0.950002", "ordered-second-after-429");

    const startedAt = Date.now();
    await flushOutbox(alice, "0.0.950001", "0.0.950002");
    const elapsedMs = Date.now() - startedAt;

    expect(firstMsg429Injected).toBe(true);
    expect(pendingObservedDuring429).toBe(true);
    // Honored Retry-After: 1 (~1000ms)
    expect(elapsedMs).toBeGreaterThanOrEqual(900);
    // First message attempted twice with the EXACT SAME idempotency key; second message once
    expect(seenIdempotencyKeys.length).toBe(3);
    expect(seenIdempotencyKeys[0]).toBeTruthy();
    expect(seenIdempotencyKeys[0]).toBe(seenIdempotencyKeys[1]);
    expect(seenIdempotencyKeys[2]).not.toBe(seenIdempotencyKeys[0]);
    // Outbox drained cleanly
    expect(outboxFor("0.0.950001", "0.0.950002")).toEqual([]);

    const bobBubbles = await bob.loadThread("0.0.950001");
    const texts = bobBubbles.map((b) => b.text).filter(Boolean);
    expect(texts).toEqual(["ordered-first-429", "ordered-second-after-429"]);
  });

  it("falls back to bounded backoff on 429 when Retry-After header is missing and preserves concurrent thread order", async () => {
    let dmTopicId: string | null = null;
    let first429 = false;
    const { alice, bob, topicId } = await makePair(async (url, init, next) => {
      const parsed = new URL(url);
      const method = (init?.method ?? "GET").toUpperCase();
      if (dmTopicId && method === "POST" && parsed.pathname === `/v1/topics/${dmTopicId}/messages` && !first429) {
        first429 = true;
        return new Response(
          JSON.stringify({ error: { code: "RATE_LIMITED", message: "Slow down" } }),
          { status: 429, headers: { "content-type": "application/json" } },
        );
      }
      return next(url, init);
    });

    dmTopicId = topicId;
    const p1 = alice.sendText("0.0.950002", "backoff-first");
    const p2 = alice.sendText("0.0.950002", "backoff-second");
    await Promise.all([p1, p2]);

    const bobBubbles = await bob.loadThread("0.0.950001");
    const texts = bobBubbles.map((b) => b.text).filter(Boolean);
    expect(texts).toEqual(["backoff-first", "backoff-second"]);
  });
});
