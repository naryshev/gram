import { afterEach, describe, expect, it } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { EnvelopeKind, encodeBase64Url, encodeEnvelope } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { GroupRecord } from "../src/lib/groups.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { createServerRecord, setActiveServerAccount } from "../src/lib/servers.js";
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
  setActiveServerAccount(null);
  localStorage.clear();
});

describe("per-account cache isolation and server membership reconciliation", () => {
  it("never leaks legacy un-namespaced or account A caches (including servers/invites) to account B on the same browser", async () => {
    const fake = createFakeV1();
    const alice = "0.0.8101";
    const bob = "0.0.8102";
    const aliceSession = await walletSession(alice);
    const bobSession = await walletSession(bob);

    // Seed legacy un-namespaced keys owned by Alice AND Alice's namespaced keys.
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
    setActiveServerAccount(alice);
    createServerRecord("Alice Secret Server", alice, "srv-alice");
    setActiveServerAccount(null);

    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/v1/conversations") {
        return jsonResponse({ conversations: [] });
      }
      if (request.method === "GET" && path === "/v1/servers") {
        // The server lists Alice's community for Alice only.
        const caller = fake.accountForToken(request.headers.get("authorization"));
        return jsonResponse({
          servers: caller === alice ? [{ id: "srv-alice", name: "Alice Secret Server", owner: alice, role: "owner" }] : [],
        });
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

    // Sign in as Bob: must NOT see legacy un-namespaced or Alice's caches/servers.
    await service.ensureReady(bobSession);
    expect(service.listGroups()).toEqual([]);
    expect(service.listServers()).toEqual([]);
    expect(service.cachedThreadBubbles()).toEqual({});
    expect(observedPeers.at(-1) ?? []).toEqual([]);

    // Sign in as Alice (sees her server), then direct-switch to Bob: Bob sees empty state immediately.
    await service.ensureReady(aliceSession);
    expect(service.listServers().map((s) => s.name)).toEqual(["Alice Secret Server"]);
    await service.ensureReady(bobSession);
    expect(service.listGroups()).toEqual([]);
    expect(service.listServers()).toEqual([]);
    expect(service.cachedThreadBubbles()).toEqual({});
    expect(observedGroups.at(-1)).toEqual([]);
    expect(observedPeers.at(-1)).toEqual([]);
    expect(localStorage.getItem("gram-groups")).toBeNull();
    expect(localStorage.getItem("gram-bubbles")).toBeNull();
  });

  it("reconciles against GET /v1/conversations: purges removed groups/DMs, excludes legacy 1-member phantom groups (B1), preserves channels (C6), and switches Saved Notes to server self-DM", async () => {
    const fake = createFakeV1();
    const accountId = "0.0.8201";
    const session = await walletSession(accountId);

    // Pre-populate cache with a stale removed group, a non-member group, a cached legacy phantom,
    // a kept group, a kept channel, a stale DM, and a Saved Notes thread pointing at a legacy phantom topic.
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
          id: "conv-cached-phantom",
          name: "Group 0.0.1000040",
          topicId: "0.0.1000040",
          owner: accountId,
          members: [accountId],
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
        {
          id: "conv-chan",
          name: "#general",
          topicId: "0.0.92007",
          owner: accountId,
          members: [accountId, "0.0.8202"],
          kind: "channel",
        },
      ]),
    );
    localStorage.setItem(
      `gram-threads:${accountId}`,
      JSON.stringify({
        [accountId]: "0.0.1000040", // legacy phantom Saved Notes topic
        "0.0.8203": "0.0.92004", // stale removed DM
        "0.0.8204": "0.0.92005", // kept DM
      }),
    );
    localStorage.setItem(
      `gram-bubbles:${accountId}`,
      JSON.stringify({
        "group:conv-removed": [{ from: "0.0.8299", text: "stale group msg" }],
        "group:conv-kept": [{ from: "0.0.8202", text: "kept group msg" }],
        "group:conv-chan": [{ from: "0.0.8202", text: "kept channel msg" }],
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
              // C6: Channel conversation must survive reconciliation.
              id: "conv-chan",
              kind: "channel",
              topicId: "0.0.92007",
              name: "general",
              role: "owner",
              members: [accountId, "0.0.8202"],
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-02T00:00:00.000Z",
            },
            {
              // B1: Legacy 1-member unnamed server group must NOT be rendered in listGroups().
              id: "conv-server-phantom",
              kind: "group",
              topicId: "0.0.1000038",
              name: null,
              role: "owner",
              members: [accountId],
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
              // Self-chat DM (Saved Notes): switches Saved Notes off legacy 0.0.1000040 onto 0.0.92006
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

    // Real group & channel remain; removed, forged, stranger, legacy 1-member phantoms, and DMs are excluded.
    const groups = service.listGroups();
    // Unnamed one-member groups are indistinguishable from legitimate solo groups or
    // one-member channels, so they are shown rather than hidden (Security Round 2, N1).
    // conv-cached-phantom (0.0.1000040) is no longer listed by the server, so
    // reconciliation removes it; conv-server-phantom is still listed, so it is shown.
    expect(groups.map((g) => g.id).sort()).toEqual(
      ["conv-chan", "conv-kept", "conv-server-phantom"].sort(),
    );

    // Cached threads reconciled: stale DM purged, kept DM preserved, Saved Notes switched to server self-DM.
    const storedThreads = JSON.parse(localStorage.getItem(`gram-threads:${accountId}`) ?? "{}") as Record<string, string>;
    expect(storedThreads["0.0.8203"]).toBeUndefined();
    expect(storedThreads["0.0.8204"]).toBe("0.0.92005");
    expect(storedThreads[accountId]).toBe("0.0.92006");

    // Cached bubbles reconciled: removed group & stale DM bubbles purged, kept group & channel bubbles intact.
    const bubbles = service.cachedThreadBubbles();
    expect(bubbles["group:conv-removed"]).toBeUndefined();
    expect(bubbles["0.0.8203"]).toBeUndefined();
    expect(bubbles["group:conv-kept"]).toHaveLength(1);
    expect(bubbles["group:conv-chan"]).toHaveLength(1);
    expect(bubbles["0.0.8204"]).toHaveLength(1);
  });

  it("does not delete cached groups or DMs when GET /v1/conversations returns 500 (missing test #11)", async () => {
    const fake = createFakeV1();
    const accountId = "0.0.8301";
    const session = await walletSession(accountId);

    localStorage.setItem(
      `gram-groups:${accountId}`,
      JSON.stringify([
        {
          id: "conv-keep-on-500",
          name: "Offline Safe Group",
          topicId: "0.0.93001",
          owner: accountId,
          members: [accountId, "0.0.8302"],
          kind: "group",
        },
      ]),
    );
    localStorage.setItem(`gram-threads:${accountId}`, JSON.stringify({ "0.0.8302": "0.0.93002" }));

    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/v1/conversations") {
        return jsonResponse({ error: { code: "INTERNAL", message: "db unavailable" } }, 500);
      }
      return fake.fetch(input, init);
    };

    const service = createChatService(mirror(), null, sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await service.ensureReady(session);

    expect(service.listGroups().map((g) => g.id)).toEqual(["conv-keep-on-500"]);
    const storedThreads = JSON.parse(localStorage.getItem(`gram-threads:${accountId}`) ?? "{}") as Record<string, string>;
    expect(storedThreads["0.0.8302"]).toBe("0.0.93002");
  });

  it("migrates legacy un-namespaced keys once for the upgrading account and purges legacy keys on disconnect (C7, C8)", async () => {
    const fake = createFakeV1();
    const accountId = "0.0.8401";
    const session = await walletSession(accountId);

    localStorage.setItem(
      "gram-groups",
      JSON.stringify([
        {
          id: "legacy-mine",
          name: "My Legacy Crew",
          topicId: "0.0.94001",
          owner: accountId,
          members: [accountId, "0.0.8402"],
          kind: "group",
        },
      ]),
    );
    localStorage.setItem("gram-threads", JSON.stringify({ "0.0.8402": "0.0.94002" }));
    localStorage.setItem("gram-payments", JSON.stringify({ [accountId]: ["tx-1"] }));
    localStorage.setItem(
      "gram-servers",
      JSON.stringify([
        {
          id: "srv-legacy",
          name: "Legacy Server",
          owner: accountId,
          admins: [accountId],
          members: [accountId],
          pending: [],
          channels: [],
        },
      ]),
    );

    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/v1/conversations") {
        return jsonResponse({
          conversations: [
            {
              id: "legacy-mine",
              kind: "group",
              topicId: "0.0.94001",
              name: null,
              role: "owner",
              members: [accountId, "0.0.8402"],
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-02T00:00:00.000Z",
            },
            {
              id: "legacy-dm",
              kind: "dm",
              topicId: "0.0.94002",
              name: null,
              role: "owner",
              members: [accountId, "0.0.8402"],
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-02T00:00:00.000Z",
            },
          ],
        });
      }
      if (request.method === "GET" && path === "/v1/servers") {
        return jsonResponse({
          servers: [{ id: "srv-legacy", name: "Legacy Server", owner: accountId, role: "owner" }],
        });
      }
      return fake.fetch(input, init);
    };

    const service = createChatService(mirror(), null, sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await service.ensureReady(session);

    // Migrated into account namespace and legacy keys purged.
    expect(service.listGroups().map((g) => g.name)).toEqual(["My Legacy Crew"]);
    expect(service.listServers().map((s) => s.name)).toEqual(["Legacy Server"]);
    expect(JSON.parse(localStorage.getItem(`gram-payments:${accountId}`) ?? "[]")).toEqual(["tx-1"]);
    expect(localStorage.getItem("gram-groups")).toBeNull();
    expect(localStorage.getItem("gram-threads")).toBeNull();
    expect(localStorage.getItem("gram-payments")).toBeNull();
    expect(localStorage.getItem("gram-servers")).toBeNull();

    // Disconnect purges any stray legacy keys.
    localStorage.setItem("gram-threads", "{}");
    localStorage.setItem("gram-servers", "[]");
    service.disconnect();
    expect(localStorage.getItem("gram-threads")).toBeNull();
    expect(localStorage.getItem("gram-servers")).toBeNull();
  });

  it("recovers when the stored Saved Notes self-topic is stale/deleted on server: re-points to a new self-DM, preserves local notes/bubbles, and re-sends unsynced notes", async () => {
    const fake = createFakeV1();
    const accountId = "0.0.8501";
    const session = await walletSession(accountId);

    const samplePayload = encodeBase64Url(
      encodeEnvelope({
        ver: 1,
        kind: EnvelopeKind.MLS_APP,
        offchain: false,
        body: new Uint8Array([1, 2, 3, 4]),
      }),
    );

    // Stored self-topic points at deleted prod topic 0.0.1000044, with existing local notes & bubbles.
    localStorage.setItem(`gram-threads:${accountId}`, JSON.stringify({ [accountId]: "0.0.1000044" }));
    localStorage.setItem(
      `gram-self-notes:${accountId}`,
      JSON.stringify([{ payload: samplePayload, consensusTimestamp: "1766900000.000000000", lastSeq: 1 }]),
    );
    localStorage.setItem(
      `gram-self-bubbles:${accountId}`,
      JSON.stringify([{ from: accountId, text: "Important saved note", consensusTimestamp: "1766900000.000000000" }]),
    );

    const postedTopics: string[] = [];
    let createdSelfCalls = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/v1/conversations") {
        // Server does NOT list 0.0.1000044 (it was deleted from prod).
        return jsonResponse({ conversations: [] });
      }
      if (request.method === "POST" && path === "/v1/topics") {
        createdSelfCalls += 1;
        return jsonResponse({
          topicId: "0.0.1000099",
          conversationId: "conv-new-self-dm",
          created: true,
        });
      }
      if (request.method === "POST" && path === "/v1/topics/0.0.1000099/messages") {
        postedTopics.push(path);
        return jsonResponse({
          firstSeq: 1,
          lastSeq: 1,
          consensusTimestamp: "1766900100.000000000",
          topicId: "0.0.1000099",
        });
      }
      return fake.fetch(input, init);
    };

    const service = createChatService(mirror(), null, sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await service.ensureReady(session);

    // Client created the new idempotent self-DM, re-pointed THREAD_KEY, re-sent the local note,
    // and preserved gram-self-notes & gram-self-bubbles.
    expect(createdSelfCalls).toBe(1);
    const storedThreads = JSON.parse(localStorage.getItem(`gram-threads:${accountId}`) ?? "{}") as Record<string, string>;
    expect(storedThreads[accountId]).toBe("0.0.1000099");
    expect(postedTopics).toEqual(["/v1/topics/0.0.1000099/messages"]);

    const savedNotes = JSON.parse(localStorage.getItem(`gram-self-notes:${accountId}`) ?? "[]") as unknown[];
    const savedBubbles = JSON.parse(localStorage.getItem(`gram-self-bubbles:${accountId}`) ?? "[]") as Array<{ text?: string }>;
    expect(savedNotes).toHaveLength(1);
    expect(savedBubbles.map((b) => b.text)).toEqual(["Important saved note"]);
  });

  it("keeps a one-member #general channel stored server-side as a one-member group through reconciliation (N1)", async () => {
    const fake = createFakeV1();
    const accountId = "0.0.8601";
    const session = await walletSession(accountId);

    localStorage.setItem(
      `gram-groups:${accountId}`,
      JSON.stringify([
        {
          id: "chan-general",
          name: "#general",
          topicId: "0.0.96001",
          owner: accountId,
          members: [accountId],
          kind: "channel",
          serverId: "srv-8601",
          channelId: "ch-general",
        },
        {
          id: "chan-general-legacy-kind",
          name: "#general",
          topicId: "0.0.96002",
          owner: accountId,
          members: [accountId],
          kind: "group",
        },
        {
          id: "solo-named",
          name: "Just me",
          topicId: "0.0.96003",
          owner: accountId,
          members: [accountId],
          kind: "group",
        },
      ]),
    );
    localStorage.setItem(
      `gram-servers:${accountId}`,
      JSON.stringify([
        {
          id: "srv-8601",
          name: "My Server",
          owner: accountId,
          admins: [accountId],
          members: [accountId],
          pending: [],
          channels: [
            { id: "ch-general", name: "general", groupId: "chan-general" },
            { id: "ch-legacy", name: "general", groupId: "chan-general-legacy-kind" },
          ],
        },
      ]),
    );
    localStorage.setItem(
      `gram-bubbles:${accountId}`,
      JSON.stringify({ "group:chan-general": [{ from: accountId, text: "channel note" }] }),
    );

    const oneMember = (id: string, topicId: string) => ({
      id,
      kind: "group",
      topicId,
      name: null,
      role: "owner",
      members: [accountId],
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-02T00:00:00.000Z",
    });
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/v1/conversations") {
        return jsonResponse({
          conversations: [
            oneMember("chan-general", "0.0.96001"),
            oneMember("chan-general-legacy-kind", "0.0.96002"),
            oneMember("solo-named", "0.0.96003"),
            oneMember("solo-remote", "0.0.96004"),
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

    const ids = service.listGroups().map((g) => g.id).sort();
    expect(ids).toEqual(["chan-general", "chan-general-legacy-kind", "solo-named", "solo-remote"].sort());
    expect(service.listGroups().find((g) => g.id === "chan-general")?.name).toBe("#general");
    expect(service.cachedThreadBubbles()["group:chan-general"]).toHaveLength(1);
  });

  it("does not give B A's legacy threads, cursors, or thread-starts when B logs in first, and migrates only B's inbox entry as a bare topic id (N2)", async () => {
    const fake = createFakeV1();
    const alice = "0.0.8701";
    const bob = "0.0.8702";
    const bobSession = await walletSession(bob);

    localStorage.setItem("gram-threads", JSON.stringify({ "0.0.8799": "0.0.97001" }));
    localStorage.setItem("gram-cursors", JSON.stringify({ "0.0.97001": 7 }));
    localStorage.setItem("gram-thread-starts", JSON.stringify({ "0.0.97001": "1766900000.000000000" }));
    localStorage.setItem(
      "gram-inbox",
      JSON.stringify({ [alice]: "0.0.97010", [bob]: "0.0.97011" }),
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
    const peers: string[][] = [];
    service.onThreadPeers((next) => peers.push(next));

    await service.ensureReady(bobSession);

    expect(localStorage.getItem(`gram-threads:${bob}`) ?? "{}").not.toContain("0.0.8799");
    expect(localStorage.getItem(`gram-cursors:${bob}`)).toBeNull();
    expect(localStorage.getItem(`gram-thread-starts:${bob}`)).toBeNull();
    expect(peers.at(-1) ?? []).not.toContain("0.0.8799");
    expect(localStorage.getItem("gram-threads")).toBeNull();
    expect(localStorage.getItem("gram-cursors")).toBeNull();
    expect(localStorage.getItem("gram-thread-starts")).toBeNull();

    // devicesList may later overwrite the inbox with the server value; either way it
    // must be a bare topic id, never the legacy JSON map, and never Alice's entry.
    const bobInbox = localStorage.getItem(`gram-inbox:${bob}`);
    expect(bobInbox).toMatch(/^0\.0\.\d+$/);
    expect(bobInbox).not.toBe("0.0.97010");
    expect(localStorage.getItem(`gram-inbox:${alice}`)).toBeNull();
    expect(localStorage.getItem("gram-inbox")).toBeNull();
  });

  it("migrates only this account's legacy inbox entry, as a bare topic id (N2)", async () => {
    const alice = "0.0.8901";
    const bob = "0.0.8902";
    const bobSession = await walletSession(bob);
    localStorage.setItem("gram-inbox", JSON.stringify({ [alice]: "0.0.99010", [bob]: "0.0.99011" }));

    // No API configured, so nothing overwrites the migrated inbox afterwards.
    const service = createChatService(mirror(), null, sharedStores(), undefined, { apiUrl: null });
    await service.ensureReady(bobSession);

    expect(localStorage.getItem(`gram-inbox:${bob}`)).toBe("0.0.99011");
    expect(localStorage.getItem(`gram-inbox:${alice}`)).toBeNull();
    expect(localStorage.getItem("gram-inbox")).toBeNull();
  });

  it("migrates legacy data for the next account after a direct switch from A to B without importing A's threads (N2)", async () => {
    const fake = createFakeV1();
    const alice = "0.0.8801";
    const bob = "0.0.8802";
    const aliceSession = await walletSession(alice);
    const bobSession = await walletSession(bob);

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
    await service.ensureReady(aliceSession);

    // Legacy keys that were still present (e.g. written by an older tab) at switch time.
    localStorage.setItem("gram-threads", JSON.stringify({ "0.0.8899": "0.0.98001" }));
    localStorage.setItem("gram-cursors", JSON.stringify({ "0.0.98001": 3 }));
    localStorage.setItem(
      "gram-groups",
      JSON.stringify([
        {
          id: "bob-legacy-group",
          name: "Bob Legacy",
          topicId: "0.0.98002",
          owner: bob,
          members: [bob, "0.0.8803"],
          kind: "group",
        },
        {
          id: "alice-legacy-group",
          name: "Alice Legacy",
          topicId: "0.0.98003",
          owner: alice,
          members: [alice, "0.0.8804"],
          kind: "group",
        },
      ]),
    );
    localStorage.setItem("gram-inbox", JSON.stringify({ [alice]: "0.0.98010", [bob]: "0.0.98011" }));

    await service.ensureReady(bobSession);

    expect(localStorage.getItem(`gram-threads:${bob}`) ?? "{}").not.toContain("0.0.8899");
    expect(localStorage.getItem(`gram-cursors:${bob}`)).toBeNull();
    expect(localStorage.getItem(`gram-inbox:${bob}`)).toMatch(/^0\.0\.\d+$/);
    expect(localStorage.getItem(`gram-inbox:${bob}`)).not.toBe("0.0.98010");
    // Alice's legacy group never lands in Bob's namespace. (Bob's own legacy group is
    // migrated, then dropped by reconciliation because this server list is empty.)
    const bobGroups = JSON.parse(localStorage.getItem(`gram-groups:${bob}`) ?? "[]") as Array<{ id: string }>;
    expect(bobGroups.map((g) => g.id)).not.toContain("alice-legacy-group");
    const aliceGroups = JSON.parse(localStorage.getItem(`gram-groups:${alice}`) ?? "[]") as Array<{ id: string }>;
    expect(aliceGroups.map((g) => g.id)).not.toContain("bob-legacy-group");
    expect(localStorage.getItem("gram-groups")).toBeNull();
    expect(localStorage.getItem("gram-threads")).toBeNull();
  });
});
