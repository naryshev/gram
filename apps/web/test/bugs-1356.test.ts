import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { createFakeV1, apiChatOptions } from "./fake-v1.js";
import { openOrStartDm, getPendingDmsSnapshot } from "../src/lib/pending-dms-store.js";
import { loadPendingDmQueue } from "../src/lib/pending-dms.js";
import { isPhantomSelfGroup } from "../src/lib/groups.js";
import { useSession } from "../src/state/session.js";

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
const mirror = (): MirrorClient => ({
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
});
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

function pendingServer() {
  const rows = new Map<string, { id: string; recipient: string; count: number; flushed: boolean }>();
  const calls = { upsert: 0, flushed: 0 };
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const handle = async (method: string, path: string, body: unknown): Promise<Response | null> => {
    const now = new Date().toISOString();
    const view = (r: { id: string; recipient: string; count: number }) => ({
      id: r.id,
      recipient: r.recipient,
      count: r.count,
      firstAt: now,
      lastAt: now,
      expiresAt: now,
      recipientReady: true,
    });
    if (method === "POST" && path === "/v1/pending-dms") {
      calls.upsert += 1;
      const recipient = (body as { recipient: string }).recipient;
      const existing = [...rows.values()].find((r) => r.recipient === recipient && !r.flushed);
      const row = existing ?? { id: "pdm_" + rows.size, recipient, count: 0, flushed: false };
      row.count += 1;
      rows.set(row.id, row);
      return json(200, { pending: view(row) });
    }
    if (method === "GET" && path === "/v1/pending-dms") {
      return json(200, { outgoing: [...rows.values()].filter((r) => !r.flushed).map(view), incoming: [] });
    }
    const m = path.match(/^\/v1\/pending-dms\/([^/]+)\/flushed$/);
    if (method === "POST" && m) {
      calls.flushed += 1;
      const row = rows.get(decodeURIComponent(m[1]!));
      if (!row || row.flushed) return json(404, { error: { code: "NOT_FOUND", message: "gone" } });
      row.flushed = true;
      return json(200, { flushed: true, id: row.id });
    }
    return null;
  };
  return { rows, calls, handle };
}

async function setupDm() {
  const fake = createFakeV1({ enableConversationsList: true });
  const server = pendingServer();
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    let body: unknown;
    if (typeof init?.body === "string" && init.body.length > 0) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = undefined;
      }
    }
    return (await server.handle(method, url.pathname, body)) ?? fake.fetch(input, init);
  };
  const opts = { apiUrl: "https://gram.test", fetch: fetchImpl };
  void apiChatOptions;
  const a = createChatService(mirror(), null, sharedStores(), undefined, opts);
  const bStores = sharedStores();
  const b = createChatService(mirror(), null, bStores, undefined, opts);
  await a.ensureReady(await walletSession(A));
  const sb = await walletSession(B);
  await b.ensureReady(sb);
  await b.openPeer(A);
  await a.pollInbox();
  await b.sendText(A, "hello");
  return { a, b, bStores, sb, opts, server };
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  useSession.getState().reset();
});

describe("Bug 1: existing DM wrongly treated as pending", () => {
  it("restores MLS state after relaunch, opens the real DM and sends into it", async () => {
    const { a, bStores, sb, opts } = await setupDm();
    const reloaded = createChatService(mirror(), null, bStores, undefined, opts);
    await reloaded.ensureReady(sb);
    expect(reloaded.hasActiveDm?.(A)).toBe(true);
    expect(await openOrStartDm(reloaded, B, A)).toEqual({ ok: true, accountId: A, pending: false });
    expect(getPendingDmsSnapshot().notOnGram[A]).toBeUndefined();
    await reloaded.sendText(A, "Yoo");
    await a.pollInbox();
    expect((await a.loadThread(B)).map((m) => m.text)).toEqual(["hello", "Yoo"]);
  });

  it("flushes a message queued as pending for a peer already on Gram into the real DM and marks the server row flushed", async () => {
    const { a, b, bStores, sb, opts, server } = await setupDm();
    await b.sendPendingDm!(A, "Yoo");
    expect((await loadPendingDmQueue(B))[A]).toHaveLength(1);
    expect([...server.rows.values()].some((r) => r.recipient === A && !r.flushed)).toBe(true);

    const relaunched = createChatService(mirror(), null, bStores, undefined, opts);
    await relaunched.ensureReady(sb);
    await vi.waitFor(async () => {
      expect((await loadPendingDmQueue(B))[A] ?? []).toHaveLength(0);
    });
    expect([...server.rows.values()].filter((r) => r.recipient === A).every((r) => r.flushed)).toBe(true);
    expect(server.calls.flushed).toBeGreaterThanOrEqual(1);
    await a.pollInbox();
    expect((await a.loadThread(B)).map((m) => m.text)).toContain("Yoo");
  });

  it("still opens a pending chat for a wallet with no Gram device and no DM", async () => {
    const { bStores, sb, opts } = await setupDm();
    const reloaded = createChatService(mirror(), null, bStores, undefined, opts);
    await reloaded.ensureReady(sb);
    accountKeys.set("0.0.5555", accountKeys.get(A)!);
    expect(reloaded.hasKnownDm?.("0.0.5555")).toBe(false);
    const opened = await openOrStartDm(reloaded, B, "0.0.5555");
    expect(opened).toEqual({ ok: true, accountId: "0.0.5555", pending: true });
  });
});

describe("Bug 2: phantom self groups", () => {
  const base = { kind: "group" as const, topicId: "0.0.1000023", members: [B] };
  it("flags unnamed one-member standalone groups of the caller", () => {
    expect(isPhantomSelfGroup({ ...base, name: "Untitled group" }, B)).toBe(true);
    expect(isPhantomSelfGroup({ ...base, name: "" }, B)).toBe(true);
    expect(isPhantomSelfGroup({ ...base, name: "Group 0.0.1000023" }, B)).toBe(true);
  });
  it("keeps named solo groups, community groups, and groups with other members", () => {
    expect(isPhantomSelfGroup({ ...base, name: "Notes" }, B)).toBe(false);
    expect(isPhantomSelfGroup({ ...base, name: "Untitled group", serverId: "srv1" }, B)).toBe(false);
    expect(isPhantomSelfGroup({ ...base, name: "Untitled group", members: [B, A] }, B)).toBe(false);
    expect(isPhantomSelfGroup({ ...base, name: "Untitled group", members: [A] }, B)).toBe(false);
    expect(isPhantomSelfGroup({ ...base, name: "Untitled group", kind: "channel" }, B)).toBe(false);
  });
});
