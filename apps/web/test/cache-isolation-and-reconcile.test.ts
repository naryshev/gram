import { afterEach, describe, expect, it } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { GroupRecord } from "../src/lib/groups.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";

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

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  localStorage.clear();
});

describe("per-account cache isolation and server membership reconciliation", () => {
  it("never leaks legacy un-namespaced or account A localStorage caches to account B on the same browser", async () => {
    const fake = createFakeV1();
    const alice = "0.0.8101";
    const bob = "0.0.8102";
    const aliceSession = await walletSession(alice);
    const bobSession = await walletSession(bob);

    // Seed legacy un-namespaced keys AND Alice's namespaced keys.
    localStorage.setItem(
      "gram-groups",
      JSON.stringify([
        {
          id: "legacy-grp",
          name: "Legacy Group",
          topicId: "0.0.99001",
          owner: alice,
          members: [alice],
          kind: "group",
        },
      ]),
    );
    localStorage.setItem("gram-threads", JSON.stringify({ "0.0.8199": "0.0.99002" }));
    localStorage.setItem(
      "gram-bubbles",
      JSON.stringify({ "0.0.8199": [{ from: "0.0.8199", text: "legacy secret" }] }),
    );
    localStorage.setItem(
      `gram-groups:${alice}`,
      JSON.stringify([
        {
          id: "alice-grp",
          name: "Alice Private",
          topicId: "0.0.99101",
          owner: alice,
          members: [alice],
          kind: "group",
        },
      ]),
    );
    localStorage.setItem(`gram-threads:${alice}`, JSON.stringify({ "0.0.8155": "0.0.99102" }));
    localStorage.setItem(
      `gram-bubbles:${alice}`,
      JSON.stringify({ "0.0.8155": [{ from: "0.0.8155", text: "alice private dm" }] }),
    );

    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/v1/conversations") {
        return jsonResponse({ conversations: [] });
      }
      return fake.fetch(input, init);
    };

    const service = createChatService(mirror(), null, sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });

    const observedGroups: GroupRecord[][] = [];
    const observedPeers: string[][] = [];
    service.onGroups((next) => observedGroups.push(next));
    service.onThreadPeers((next) => observedPeers.push(next));

    // Sign in as Bob: must NOT see legacy un-namespaced or Alice's caches.
    await service.ensureReady(bobSession);
    expect(service.listGroups()).toEqual([]);
    expect(service.cachedThreadBubbles()).toEqual({});
    expect(observedPeers.at(-1) ?? []).toEqual([]);

    // Sign in as Alice, then direct-switch to Bob: Bob sees empty state immediately and legacy keys are purged.
    await service.ensureReady(aliceSession);
    await service.ensureReady(bobSession);
    expect(service.listGroups()).toEqual([]);
    expect(service.cachedThreadBubbles()).toEqual({});
    expect(observedGroups.at(-1)).toEqual([]);
    expect(observedPeers.at(-1)).toEqual([]);
    expect(localStorage.getItem("gram-groups")).toBeNull();
    expect(localStorage.getItem("gram-threads")).toBeNull();
    expect(localStorage.getItem("gram-bubbles")).toBeNull();
  });

  it("reconciles against GET /v1/conversations: purges removed groups/DMs and bubbles, ignores non-member entries, and never labels DMs as Groups", async () => {
    const fake = createFakeV1();
    const accountId = "0.0.8201";
    const session = await walletSession(accountId);

    // Pre-populate cache with a stale removed group, a non-member group, a kept group, and a stale DM.
    localStorage.setItem(
      `gram-groups:${accountId}`,
      JSON.stringify([
        {
          id: "conv-removed",
          name: "Removed Group",
          topicId: "0.0.92001",
          owner: "0.0.8299",
          members: ["0.0.8299", accountId],
          kind: "group",
        },
        {
          id: "conv-not-member",
          name: "Forged Local Group",
          topicId: "0.0.92002",
          owner: "0.0.8299",
          members: ["0.0.8299"],
          kind: "group",
        },
        {
          id: "conv-kept",
          name: "Real Group",
          topicId: "0.0.92003",
          owner: accountId,
          members: [accountId, "0.0.8202"],
          kind: "group",
        },
      ]),
    );
    localStorage.setItem(
      `gram-threads:${accountId}`,
      JSON.stringify({
        "0.0.8203": "0.0.92004", // stale removed DM
        "0.0.8204": "0.0.92005", // kept DM
      }),
    );
    localStorage.setItem(
      `gram-bubbles:${accountId}`,
      JSON.stringify({
        "group:conv-removed": [{ from: "0.0.8299", text: "stale group msg" }],
        "group:conv-kept": [{ from: "0.0.8202", text: "kept group msg" }],
        "0.0.8203": [{ from: "0.0.8203", text: "stale dm msg" }],
        "0.0.8204": [{ from: "0.0.8204", text: "kept dm msg" }],
      }),
    );

    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/v1/conversations") {
        return jsonResponse({
          conversations: [
            {
              id: "conv-kept",
              kind: "group",
              topicId: "0.0.92003",
              name: null,
              role: "owner",
              members: [accountId, "0.0.8202"],
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-02T00:00:00.000Z",
            },
            {
              // Malformed/forged server row without caller membership: must be ignored!
              id: "conv-stranger",
              kind: "group",
              topicId: "0.0.92099",
              name: "Stranger Group",
              role: "member",
              members: ["0.0.8299"],
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-02T00:00:00.000Z",
            },
            {
              // Peer DM: must NOT appear in groups or be labeled "Group <topicId>"
              id: "conv-dm-kept",
              kind: "dm",
              topicId: "0.0.92005",
              name: null,
              role: "member",
              members: [accountId, "0.0.8204"],
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-02T00:00:00.000Z",
            },
            {
              // Self-chat DM (Saved Notes): stored as self thread, NOT as a Group
              id: "conv-self-dm",
              kind: "dm",
              topicId: "0.0.92006",
              name: null,
              role: "owner",
              members: [accountId],
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-02T00:00:00.000Z",
            },
          ],
        });
      }
      return fake.fetch(input, init);
    };

    const service = createChatService(mirror(), null, sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await service.ensureReady(session);

    // Only the authoritative member group remains; removed, forged, stranger, and DMs are excluded.
    const groups = service.listGroups();
    expect(groups.map((g) => g.id)).toEqual(["conv-kept"]);
    expect(groups[0]?.name).toBe("Real Group");
    expect(groups.some((g) => g.name.startsWith("Group 0.0.92005") || g.name.startsWith("Group 0.0.92006"))).toBe(false);

    // Cached threads reconciled: stale DM purged, kept DM preserved, self-DM recorded under self accountId.
    const storedThreads = JSON.parse(localStorage.getItem(`gram-threads:${accountId}`) ?? "{}") as Record<string, string>;
    expect(storedThreads["0.0.8203"]).toBeUndefined();
    expect(storedThreads["0.0.8204"]).toBe("0.0.92005");
    expect(storedThreads[accountId]).toBe("0.0.92006");

    // Cached bubbles reconciled: removed group & stale DM bubbles purged, kept bubbles intact.
    const bubbles = service.cachedThreadBubbles();
    expect(bubbles["group:conv-removed"]).toBeUndefined();
    expect(bubbles["0.0.8203"]).toBeUndefined();
    expect(bubbles["group:conv-kept"]).toHaveLength(1);
    expect(bubbles["0.0.8204"]).toHaveLength(1);
  });
});
