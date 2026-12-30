import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import {
  enqueuePendingDmMessage,
  loadPendingDmQueue,
  readPendingFlushedMarkers,
  readPendingUpsertFailures,
} from "../src/lib/pending-dms.js";
import { useSession } from "../src/state/session.js";
import { createFakeV1 } from "./fake-v1.js";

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
      const prefix = new TextEncoder().encode("\x19Hedera Signed Message:\n" + text.length + text);
      return { signatureMapB64url: encodeBase64Url(wallet.sign(prefix)) };
    },
  });
}

const A = "0.0.9690555";
const B = "0.0.10857167";

interface Row {
  id: string;
  recipient: string;
  count: number;
  recipientReady: boolean;
  flushed: boolean;
}

function pendingServer(options: { ready: boolean; upsertStatus?: number; flushedFailures?: number }) {
  const rows = new Map<string, Row>();
  const calls = { upsert: 0, flushed: 0, list: 0 };
  let flushedFailures = options.flushedFailures ?? 0;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const handle = async (method: string, path: string, body: unknown): Promise<Response | null> => {
    if (method === "POST" && path === "/v1/pending-dms") {
      calls.upsert += 1;
      if (options.upsertStatus) return json(options.upsertStatus, { error: { code: "RATE_LIMITED", message: "full" } });
      const recipient = (body as { recipient: string }).recipient;
      const existing = [...rows.values()].find((r) => r.recipient === recipient && !r.flushed);
      const row = existing ?? {
        id: "pdm_" + rows.size,
        recipient,
        count: 0,
        recipientReady: options.ready,
        flushed: false,
      };
      row.count += 1;
      rows.set(row.id, row);
      const now = new Date().toISOString();
      return json(200, {
        pending: {
          id: row.id,
          recipient,
          count: row.count,
          firstAt: now,
          lastAt: now,
          expiresAt: now,
          recipientReady: options.ready,
        },
      });
    }
    if (method === "GET" && path === "/v1/pending-dms") {
      calls.list += 1;
      const now = new Date().toISOString();
      return json(200, {
        outgoing: [...rows.values()]
          .filter((r) => !r.flushed)
          .map((r) => ({
            id: r.id,
            recipient: r.recipient,
            count: r.count,
            firstAt: now,
            lastAt: now,
            expiresAt: now,
            recipientReady: options.ready,
          })),
        incoming: [],
      });
    }
    const m = path.match(/^\/v1\/pending-dms\/([^/]+)\/flushed$/);
    if (method === "POST" && m) {
      calls.flushed += 1;
      if (flushedFailures > 0) {
        flushedFailures -= 1;
        return json(503, { error: { code: "UNAVAILABLE", message: "try later" } });
      }
      const row = rows.get(decodeURIComponent(m[1]!));
      if (!row || row.flushed) return json(404, { error: { code: "NOT_FOUND", message: "pending DM not found" } });
      row.flushed = true;
      return json(200, { flushed: true, id: row.id });
    }
    return null;
  };
  return { rows, calls, handle };
}

async function setup(server: ReturnType<typeof pendingServer>) {
  const fake = createFakeV1();
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    let body: unknown;
    const raw = init?.body;
    if (typeof raw === "string" && raw.length > 0) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = undefined;
      }
    }
    const res = await server.handle(method, url.pathname, body);
    if (res) return res;
    return fake.fetch(input, init);
  };
  const a = createChatService(mirror(), null, sharedStores(), undefined, {
    apiUrl: "https://gram.test",
    fetch: fetchImpl,
  });
  const b = createChatService(mirror(), null, sharedStores(), undefined, {
    apiUrl: "https://gram.test",
    fetch: fetchImpl,
  });
  const sa = await walletSession(A);
  const sb = await walletSession(B);
  await a.ensureReady(sa);
  await b.ensureReady(sb);
  return { a, b };
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  useSession.getState().reset();
});

describe("Pending DM flush, retry and delivery", () => {
  it("retries a failed /flushed call on the next sync using the per-account marker", async () => {
    const server = pendingServer({ ready: true, flushedFailures: 1 });
    const { a, b } = await setup(server);
    await b.openPeer(A).catch(() => null);

    const bubble = await a.sendPendingDm!(B, "queued hello");
    expect(bubble.pending).toBe(true);
    await vi.waitFor(async () => {
      expect(server.calls.flushed).toBeGreaterThanOrEqual(1);
    });
    expect((await loadPendingDmQueue(A))[B] ?? []).toHaveLength(0);
    expect(readPendingFlushedMarkers(A)).toHaveLength(1);

    await a.syncPendingDms!();
    expect(server.calls.flushed).toBeGreaterThanOrEqual(2);
    expect(readPendingFlushedMarkers(A)).toHaveLength(0);
    expect([...server.rows.values()][0]?.flushed).toBe(true);

    await b.pollInbox();
    expect((await b.loadThread(A)).map((m) => m.text)).toContain("queued hello");
  });

  it("surfaces upsert failure and still delivers locally queued messages once the peer is ready", async () => {
    const server = pendingServer({ ready: true, upsertStatus: 429 });
    const { a, b } = await setup(server);
    await b.openPeer(A).catch(() => null);

    const bubble = await a.sendPendingDm!(B, "queued despite 429");
    expect(bubble.queueFailed).toBe(true);
    expect(readPendingUpsertFailures(A)).toEqual([B]);
    const shown = await a.loadThread(B);
    expect(shown.find((m) => m.text === "queued despite 429")?.queueFailed).toBe(true);

    // Server has no outgoing row for B, yet sync delivers from the local queue.
    await a.syncPendingDms!();
    await vi.waitFor(async () => {
      expect((await loadPendingDmQueue(A))[B] ?? []).toHaveLength(0);
    });
    await b.pollInbox();
    expect((await b.loadThread(A)).map((m) => m.text)).toContain("queued despite 429");
  });

  it("two tabs flushing at once deliver each queued message once (Web Locks)", async () => {
    const server = pendingServer({ ready: true });
    const chains = new Map<string, Promise<unknown>>();
    const names: string[] = [];
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: (name: string, cb: () => Promise<unknown>) => {
          names.push(name);
          const prev = chains.get(name) ?? Promise.resolve();
          const next = prev.then(() => cb());
          chains.set(name, next.catch(() => undefined));
          return next;
        },
      },
    });
    const { a, b } = await setup(server);
    await b.openPeer(A).catch(() => null);
    // Queue locally without a server row so the flush is driven by the local queue.
    await enqueuePendingDmMessage(A, B, "only once");

    await Promise.all([a.syncPendingDms!(), a.syncPendingDms!()]);
    await vi.waitFor(async () => {
      expect((await loadPendingDmQueue(A))[B] ?? []).toHaveLength(0);
    });
    expect(names.some((n) => n === "gram-pending-dm-flush:" + A + ":" + B)).toBe(true);
    await b.pollInbox();
    const texts = (await b.loadThread(A)).map((m) => m.text).filter((t) => t === "only once");
    expect(texts).toHaveLength(1);
    Reflect.deleteProperty(navigator, "locks");
  });
});

