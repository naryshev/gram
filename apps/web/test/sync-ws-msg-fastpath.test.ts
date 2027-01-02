import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { EnvelopeKind, encodeBase64Url, encodeEnvelope } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService, type ChatBubble } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { resetSyncTimingsForTests, syncLatencyStats } from "../src/lib/sync-timing.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";

class LoopbackSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: LoopbackSocket[] = [];

  readyState = LoopbackSocket.CONNECTING;
  url: string;
  listeners: Record<string, Array<(event?: { data?: string }) => void>> = {};

  constructor(url: string) {
    this.url = url;
    LoopbackSocket.instances.push(this);
    queueMicrotask(() => {
      if (this.readyState === LoopbackSocket.CONNECTING) {
        this.readyState = LoopbackSocket.OPEN;
        this.emit("open");
      }
    });
  }

  addEventListener(type: string, listener: (event?: { data?: string }) => void): void {
    this.listeners[type] = [...(this.listeners[type] ?? []), listener];
  }

  emit(type: string, event?: { data?: string }): void {
    for (const listener of this.listeners[type] ?? []) listener(event);
  }

  send(_data: string): void {}

  close(): void {
    if (this.readyState === LoopbackSocket.CLOSED) return;
    this.readyState = LoopbackSocket.CLOSED;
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

interface CapturedFrame {
  topicId: string;
  firstSeq: number;
  lastSeq: number;
  consensusTimestamp: string;
  payload: string;
}

async function setupPair() {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const aliceKey = PrivateKey.generateED25519();
  const bobKey = PrivateKey.generateED25519();
  const keys = new Map<string, string>([
    ["0.0.940001", aliceKey.publicKey.toStringRaw()],
    ["0.0.940002", bobKey.publicKey.toStringRaw()],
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
  const posted: CapturedFrame[] = [];
  const aliceFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const res = await fake.fetch(input, init);
    if (
      (init?.method ?? "GET").toUpperCase() === "POST" &&
      /\/v1\/topics\/[^/]+\/messages$/.test(new URL(url).pathname)
    ) {
      const cloned = (await res.clone().json()) as {
        firstSeq?: number;
        lastSeq?: number;
        consensusTimestamp?: string;
      };
      const reqBody = JSON.parse(String(init?.body ?? "{}")) as { envelope?: string };
      const m = new URL(url).pathname.match(/\/v1\/topics\/([^/]+)\/messages$/);
      if (m && cloned.firstSeq && cloned.lastSeq && cloned.consensusTimestamp && reqBody.envelope) {
        posted.push({
          topicId: m[1]!,
          firstSeq: cloned.firstSeq,
          lastSeq: cloned.lastSeq,
          consensusTimestamp: cloned.consensusTimestamp,
          payload: reqBody.envelope,
        });
      }
    }
    return res;
  };

  let bobHttpCalls = 0;
  const bobFetch: typeof fetch = async (input, init) => {
    bobHttpCalls += 1;
    return fake.fetch(input, init);
  };

  const alice = createChatService(mirror, null, stores(), undefined, {
    ...apiChatOptions(fake),
    fetch: aliceFetch,
  });
  const bob = createChatService(mirror, null, stores(), undefined, {
    ...apiChatOptions(fake),
    fetch: bobFetch,
  });

  await alice.ensureReady(makeSession("0.0.940001", aliceKey));
  await bob.ensureReady(makeSession("0.0.940002", bobKey));

  const opened = await alice.openPeer("0.0.940002");
  const topicId = opened.topicId!;
  await alice.sendText("0.0.940002", "initial-warmup");
  await bob.pollInbox();
  await bob.loadThread("0.0.940001");
  await new Promise((r) => setTimeout(r, 15));

  const bobSocket = LoopbackSocket.instances[LoopbackSocket.instances.length - 1]!;
  expect(bobSocket).toBeTruthy();

  return {
    alice,
    bob,
    bobSocket,
    topicId,
    posted,
    getBobHttpCalls: () => bobHttpCalls,
    resetBobHttpCalls: () => {
      bobHttpCalls = 0;
    },
  };
}

describe("WS msg fast path (D2 instant)", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    resetSyncTimingsForTests();
    LoopbackSocket.instances = [];
    vi.stubGlobal("WebSocket", LoopbackSocket as unknown as typeof WebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("decrypts consecutive WS msg frames directly with 0 HTTP round-trips, skips notifyRealtime, and records ws-to-render timing", async () => {
    const { alice, bob, bobSocket, posted, getBobHttpCalls, resetBobHttpCalls } = await setupPair();
    let realtimeWakes = 0;
    const offRt = bob.onRealtime(() => {
      realtimeWakes += 1;
    });
    const received: ChatBubble[] = [];
    const offMsg = bob.onThreadMessage?.((key, bubble) => {
      if (key === "0.0.940001") received.push(bubble);
    });

    await alice.sendText("0.0.940002", "fast-1");
    await alice.sendText("0.0.940002", "fast-2");
    const [f1, f2] = posted.slice(-2);
    expect(f1 && f2).toBeTruthy();

    resetBobHttpCalls();
    resetSyncTimingsForTests();

    // Emit both consecutive frames back-to-back without awaiting in between
    bobSocket.emit("message", { data: JSON.stringify({ type: "msg", ...f1! }) });
    bobSocket.emit("message", { data: JSON.stringify({ type: "msg", ...f2! }) });

    await vi.waitFor(() => {
      expect(received.length).toBe(2);
    });

    expect(received.map((b) => b.text)).toEqual(["fast-1", "fast-2"]);
    expect(received.map((b) => b.from)).toEqual(["0.0.940001", "0.0.940001"]);
    expect(getBobHttpCalls()).toBe(0);
    expect(realtimeWakes).toBe(0);
    expect(syncLatencyStats("ws-to-render").count).toBeGreaterThanOrEqual(1);

    // Replaying an already-processed older sequence must NOT emit duplicates or wake HTTP
    bobSocket.emit("message", { data: JSON.stringify({ type: "msg", ...f1! }) });
    await new Promise((r) => setTimeout(r, 20));
    expect(received.length).toBe(2);
    expect(getBobHttpCalls()).toBe(0);
    expect(realtimeWakes).toBe(0);

    offRt();
    offMsg?.();
  });

  it("falls back to loadThread on a sequence gap (firstSeq > cursor + 1) and never skips the missing message", async () => {
    const { alice, bob, bobSocket, posted } = await setupPair();
    let realtimeWakes = 0;
    const offRt = bob.onRealtime(() => {
      realtimeWakes += 1;
    });
    const fastReceived: ChatBubble[] = [];
    const offMsg = bob.onThreadMessage?.((_k, b) => fastReceived.push(b));

    await alice.sendText("0.0.940002", "missed-msg-1");
    await alice.sendText("0.0.940002", "later-msg-2");
    const f2 = posted[posted.length - 1]!;

    // Push only f2 (creating a gap: firstSeq === cursor + 2)
    bobSocket.emit("message", { data: JSON.stringify({ type: "msg", ...f2 }) });
    await vi.waitFor(() => {
      expect(realtimeWakes).toBe(1);
    });

    expect(fastReceived.length).toBe(0);
    // Fallback loadThread recovers BOTH messages in order
    const recovered = await bob.loadThread("0.0.940001");
    expect(recovered.map((b) => b.text)).toContain("missed-msg-1");
    expect(recovered.map((b) => b.text)).toContain("later-msg-2");

    offRt();
    offMsg?.();
  });

  it("rejects a forged MLS_APP WS frame without advancing cursor or emitting a bubble, and falls back to loadThread", async () => {
    const { alice, bob, bobSocket, topicId, posted } = await setupPair();
    let realtimeWakes = 0;
    const offRt = bob.onRealtime(() => {
      realtimeWakes += 1;
    });
    const fastReceived: ChatBubble[] = [];
    const offMsg = bob.onThreadMessage?.((_k, b) => fastReceived.push(b));

    await alice.sendText("0.0.940002", "genuine-after-forgery");
    const genuine = posted[posted.length - 1]!;

    // Craft a forged MLS_APP envelope at the exact next sequence number
    const forgedPayload = encodeBase64Url(
      encodeEnvelope({
        ver: 1,
        offchain: false,
        kind: EnvelopeKind.MLS_APP,
        body: new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9]),
      }),
    );
    bobSocket.emit("message", {
      data: JSON.stringify({
        type: "msg",
        topicId,
        firstSeq: genuine.firstSeq,
        lastSeq: genuine.lastSeq,
        consensusTimestamp: genuine.consensusTimestamp,
        payload: forgedPayload,
      }),
    });

    await vi.waitFor(() => {
      expect(realtimeWakes).toBe(1);
    });
    expect(fastReceived.length).toBe(0);

    // Because cursor was NOT advanced by the forged frame, loadThread still decrypts the genuine server message!
    const loaded = await bob.loadThread("0.0.940001");
    expect(loaded.map((b) => b.text)).toContain("genuine-after-forgery");

    offRt();
    offMsg?.();
  });

  it("falls back to loadThread for MLS_COMMIT frames to stay out of #114 pendingCommit/deferral logic", async () => {
    const { alice, bob, bobSocket, topicId, posted } = await setupPair();
    let realtimeWakes = 0;
    const offRt = bob.onRealtime(() => {
      realtimeWakes += 1;
    });
    const fastReceived: ChatBubble[] = [];
    const offMsg = bob.onThreadMessage?.((_k, b) => fastReceived.push(b));

    await alice.sendText("0.0.940002", "after-commit-probe");
    const nextFrame = posted[posted.length - 1]!;

    const commitPayload = encodeBase64Url(
      encodeEnvelope({
        ver: 1,
        offchain: false,
        kind: EnvelopeKind.MLS_COMMIT,
        body: new Uint8Array([1, 2, 3, 4]),
      }),
    );
    bobSocket.emit("message", {
      data: JSON.stringify({
        type: "msg",
        topicId,
        firstSeq: nextFrame.firstSeq,
        lastSeq: nextFrame.lastSeq,
        consensusTimestamp: nextFrame.consensusTimestamp,
        payload: commitPayload,
      }),
    });

    await vi.waitFor(() => {
      expect(realtimeWakes).toBe(1);
    });
    expect(fastReceived.length).toBe(0);
    // Cursor untouched: loadThread still fetches the genuine message
    const loaded = await bob.loadThread("0.0.940001");
    expect(loaded.map((b) => b.text)).toContain("after-commit-probe");

    offRt();
    offMsg?.();
  });
});
