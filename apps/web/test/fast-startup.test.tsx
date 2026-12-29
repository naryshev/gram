import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { screen, waitFor } from "@testing-library/react";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { resolveWalletProfile } from "../src/lib/profile.js";
import { useSession } from "../src/state/session.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

vi.mock("../src/lib/profile.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/profile.js")>();
  return { ...actual, resolveWalletProfile: vi.fn(actual.resolveWalletProfile) };
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

async function walletSession(accountId: string, signGate?: () => Promise<void>) {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const wallet = PrivateKey.generateED25519();
  accountKeys.set(accountId, wallet.publicKey.toStringRaw());
  return createMemorySession({
    accountId,
    signMessage: async (text: string) => {
      if (signGate) await signGate();
      const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
      return { signatureMapB64url: encodeBase64Url(wallet.sign(prefix)) };
    },
  });
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

afterEach(() => {
  useSession.getState().reset();
  localStorage.clear();
});

describe("fast startup loading", () => {
  it("shows cached groups and DM peers before device link / auth finish", async () => {
    const fake = createFakeV1();
    const accountId = "0.0.8201";
    const gate = deferred();
    let signing = false;
    const session = await walletSession(accountId, async () => {
      signing = true;
      await gate.promise;
    });
    localStorage.clear();
    localStorage.setItem(
      `gram-threads:${accountId}`,
      JSON.stringify({ "0.0.8202": "0.0.7001", "0.0.8203": "0.0.7002", [accountId]: "0.0.7009" }),
    );
    localStorage.setItem(
      `gram-groups:${accountId}`,
      JSON.stringify([
        {
          id: "g-cached",
          name: "Cached group",
          topicId: "0.0.7101",
          owner: accountId,
          members: [accountId, "0.0.8202", "0.0.8203"],
          kind: "group",
        },
      ]),
    );
    const chat = createChatService(mirror(), null, sharedStores(), undefined, apiChatOptions(fake));
    const groupEmits: string[][] = [];
    const peerEmits: string[][] = [];
    chat.onGroups((g) => groupEmits.push(g.map((x) => x.id)));
    chat.onThreadPeers((p) => peerEmits.push([...p]));

    let done = false;
    const ready = chat.ensureReady(session).then(() => {
      done = true;
    });
    // New device: ensureReady is blocked on the HashPack device-link signature.
    await vi.waitFor(() => expect(signing).toBe(true));
    expect(done).toBe(false);
    expect(groupEmits.some((ids) => ids.includes("g-cached"))).toBe(true);
    expect(peerEmits.some((p) => p.includes("0.0.8202") && p.includes("0.0.8203"))).toBe(true);
    expect(peerEmits.flat()).not.toContain(accountId);
    gate.resolve();
    await ready;
    expect(done).toBe(true);
  });

  it("fetches friend requests and server groups right after auth, in parallel, not after a poll interval", async () => {
    const fake = createFakeV1();
    const stores = sharedStores();
    const accountId = "0.0.8301";
    const session = await walletSession(accountId);
    localStorage.clear();
    // First login links the device.
    const first = createChatService(mirror(), null, stores, undefined, apiChatOptions(fake));
    await first.ensureReady(session);
    first.disconnect();

    const events: Array<{ label: string; t: number }> = [];
    const t0 = performance.now();
    const mark = (label: string) => events.push({ label, t: performance.now() - t0 });
    const devicesGate = deferred();
    let devicesHeld = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/v1/devices") {
        devicesHeld = true;
        await devicesGate.promise;
      }
      if (request.method === "GET" && path === "/v1/conversations") {
        mark("conversations");
        return jsonResponse({
          conversations: [
            {
              id: "conv-srv",
              kind: "group",
              topicId: "0.0.9301",
              name: "Server group",
              role: "member",
              members: [accountId, "0.0.8302", "0.0.8303"],
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-02T00:00:00.000Z",
            },
          ],
        });
      }
      if (request.method === "GET" && path === "/v1/friend-requests") mark("friend-requests");
      const res = await fake.fetch(request);
      if (path === "/v1/auth/token" || path === "/v1/auth/refresh") mark("auth-done");
      return res;
    };
    const chat = createChatService(mirror(), null, stores, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    const friendEmits: number[] = [];
    chat.onFriendRequests(() => friendEmits.push(performance.now() - t0));
    let groupSeen = false;
    chat.onGroups((g) => {
      if (g.some((x) => x.id === "conv-srv")) groupSeen = true;
    });

    let done = false;
    const ready = chat.ensureReady(session).then(() => {
      done = true;
    });
    // devicesList is hung, yet friend requests + conversations are already fetched.
    await vi.waitFor(() => expect(devicesHeld).toBe(true));
    await vi.waitFor(() => {
      expect(events.some((e) => e.label === "friend-requests")).toBe(true);
      expect(events.some((e) => e.label === "conversations")).toBe(true);
    });
    await vi.waitFor(() => expect(groupSeen).toBe(true));
    expect(done).toBe(false);
    const authDone = events.find((e) => e.label === "auth-done")!.t;
    for (const label of ["friend-requests", "conversations"]) {
      const t = events.find((e) => e.label === label)!.t;
      expect(t).toBeGreaterThanOrEqual(authDone);
      // Well under the 4s poll interval.
      expect(t - authDone).toBeLessThan(1000);
    }
    devicesGate.resolve();
    await ready;
    expect(chat.listGroups().map((g) => g.id)).toContain("conv-srv");
  });

  it("restores saved DM and group threads concurrently with a limit of 4", async () => {
    const fake = createFakeV1();
    const stores = sharedStores();
    const accountId = "0.0.8401";
    const session = await walletSession(accountId);
    localStorage.clear();
    const first = createChatService(mirror(), null, stores, undefined, apiChatOptions(fake));
    await first.ensureReady(session);
    first.disconnect();

    const dmThreads: Record<string, string> = {};
    for (let i = 0; i < 5; i++) dmThreads[`0.0.${8500 + i}`] = `0.0.${7500 + i}`;
    localStorage.setItem(`gram-threads:${accountId}`, JSON.stringify(dmThreads));
    localStorage.setItem(
      `gram-groups:${accountId}`,
      JSON.stringify(
        [0, 1, 2, 3].map((i) => ({
          id: `grp-${i}`,
          name: `Group ${i}`,
          topicId: `0.0.${7600 + i}`,
          owner: accountId,
          members: [accountId, "0.0.8500", "0.0.8501"],
          kind: "group",
        })),
      ),
    );

    let active = 0;
    let maxActive = 0;
    let restored = 0;
    const gated = (name: string): KeyStore => {
      const inner = stores(name);
      if (!name.startsWith(`${accountId}:`) || name.endsWith(":device")) return inner;
      return {
        ...inner,
        async getKey(key: string) {
          active += 1;
          restored += 1;
          maxActive = Math.max(maxActive, active);
          try {
            await sleep(30);
            return await inner.getKey(key);
          } finally {
            active -= 1;
          }
        },
      } as KeyStore;
    };
    const chat = createChatService(mirror(), null, gated, undefined, apiChatOptions(fake));
    const started = performance.now();
    await chat.ensureReady(session);
    const elapsed = performance.now() - started;
    expect(restored).toBeGreaterThanOrEqual(9);
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(4);
    // Sequential restores would need >= 9 * 30ms of restore time alone.
    expect(elapsed).toBeLessThan(9 * 30 + 2000);
    for (const peer of Object.keys(dmThreads)) {
      await expect(chat.loadThread(peer)).resolves.toBeInstanceOf(Array);
    }
  });

  it("a slow Account A startup cannot leak A's cached peers or groups into Account B", async () => {
    const fake = createFakeV1();
    const stores = sharedStores();
    const a = await walletSession("0.0.8601");
    const b = await walletSession("0.0.8602");
    localStorage.clear();
    localStorage.setItem(`gram-threads:0.0.8601`, JSON.stringify({ "0.0.8699": "0.0.7701" }));
    localStorage.setItem(
      `gram-groups:0.0.8601`,
      JSON.stringify([
        {
          id: "a-group",
          name: "A group",
          topicId: "0.0.7702",
          owner: "0.0.8601",
          members: ["0.0.8601", "0.0.8699", "0.0.8698"],
          kind: "group",
        },
      ]),
    );
    const gate = deferred();
    let held = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === "/v1/directory/0.0.8601" && !held) {
        held = true;
        await gate.promise;
      }
      if (request.method === "GET" && path === "/v1/conversations") {
        return jsonResponse({ conversations: [] });
      }
      return fake.fetch(request);
    };
    const chat = createChatService(mirror(), null, stores, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    const peerEmits: string[][] = [];
    chat.onThreadPeers((p) => peerEmits.push([...p]));

    const slowA = chat.ensureReady(a);
    await vi.waitFor(() => expect(held).toBe(true));
    await chat.ensureReady(b);
    const emitsAfterSwitch = peerEmits.length;
    gate.resolve();
    await slowA;
    await sleep(20);
    expect(chat.listGroups().map((g) => g.id)).not.toContain("a-group");
    for (const peers of peerEmits.slice(emitsAfterSwitch)) {
      expect(peers).not.toContain("0.0.8699");
    }
    expect(peerEmits.at(-1) ?? []).not.toContain("0.0.8699");
  });

  it("App lists cached DM peers on startup without waiting for the profile lookup", async () => {
    const fake = createFakeV1();
    const accountId = "0.0.8701";
    const session = await walletSession(accountId);
    localStorage.clear();
    localStorage.setItem(`gram-threads:${accountId}`, JSON.stringify({ "0.0.8755": "0.0.7801" }));
    const profileGate = deferred();
    vi.mocked(resolveWalletProfile).mockImplementation(async () => {
      await profileGate.promise;
      return null;
    });
    const chat = createChatService(mirror(), null, sharedStores(), undefined, apiChatOptions(fake));
    const base = composerRuntime();
    const runtime = {
      ...base,
      chat,
      mirror: mirror(),
      connector: { ...base.connector, restore: async () => session },
    };
    renderApp("/chats", runtime);
    await waitFor(() =>
      expect(screen.getByRole("navigation", { name: "Conversations" })).toHaveTextContent(
        "0.0.8755",
      ),
    );
    profileGate.resolve();
  });
});
