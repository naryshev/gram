import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { ThreadAvatar } from "../src/components/ConversationSidebar.js";
import { RuntimeProvider } from "../src/components/RuntimeProvider.js";
import type { AppRuntime } from "../src/adapters/runtime.js";
import { createChatService } from "../src/lib/chat-service.js";
import {
  isValidGroupAvatarDataUrl,
  persistGroupSettings,
  readGroupSettings,
  resolveGroupDisplay,
} from "../src/lib/group-settings.js";
import { addPendingGroupMember, readPendingGroupMembers } from "../src/lib/group-pending.js";
import { groupAvatarHash } from "../src/lib/group-avatar.js";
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

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

describe("server-backed pending group invites & avatars (web)", () => {
  it("falls back to per-account localStorage when offline and syncs local-only pending invites up when online", async () => {
    const fake = createFakeV1({ enableConversationsList: true });
    const blockClaimsFor = new Set<string>(["0.0.8200"]);
    let failPendingPost = true;
    const pendingPostCalls: string[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "POST" && path === "/v1/keypackages/claim") {
        const body = (await request.clone().json()) as { account?: string };
        if (body.account && blockClaimsFor.has(body.account)) {
          return new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: "no kp" } }), {
            status: 404,
            headers: { "content-type": "application/json" },
          });
        }
      }
      if (request.method === "POST" && /^\/v1\/conversations\/[^/]+\/pending$/.test(path)) {
        pendingPostCalls.push(path);
        if (failPendingPost) {
          throw new TypeError("Failed to fetch");
        }
      }
      return fake.fetch(request);
    };

    const admin = await walletSession("0.0.8100");
    const peer = await walletSession("0.0.8200");
    const helper = await walletSession("0.0.8150");
    const adminChat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    const peerChat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    const helperChat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await adminChat.ensureReady(admin);
    await peerChat.ensureReady(peer);
    await helperChat.ensureReady(helper);

    const group = await adminChat.createGroup("Offline Sync", ["0.0.8150"]);
    await adminChat.addGroupMembers(group.id, ["0.0.8200"], { allowPending: true });

    // Stored locally under per-account key with localOnly: true
    expect(localStorage.getItem("gram-group-pending-members:0.0.8100")).toBeTruthy();
    const localEntries = readPendingGroupMembers("0.0.8100", group.id);
    expect(localEntries).toHaveLength(1);
    expect(localEntries[0]!.localOnly).toBe(true);
    expect(adminChat.listPendingGroupMembers?.(group.id)).toEqual(["0.0.8200"]);

    // Back online: refreshAll syncs local-only entry up to server
    failPendingPost = false;
    await adminChat.refreshAll();
    expect(pendingPostCalls.length).toBeGreaterThanOrEqual(2);
    const syncedEntries = readPendingGroupMembers("0.0.8100", group.id);
    expect(syncedEntries).toHaveLength(1);
    expect(syncedEntries[0]!.localOnly).toBeUndefined();

    // A regular member does not see pending invites.
    await helperChat.refreshAll();
    expect(helperChat.listPendingGroupMembers?.(group.id)).toEqual([]);
  });

  it("auto-completes a server pending invite from a second admin device and avoids double MLS adds", async () => {
    const fake = createFakeV1({ enableConversationsList: true });
    const blockClaimsFor = new Set<string>(["0.0.8400"]);
    let completeCalls = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "POST" && path === "/v1/keypackages/claim") {
        const body = (await request.clone().json()) as { account?: string };
        if (body.account && blockClaimsFor.has(body.account)) {
          return new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: "no kp" } }), {
            status: 404,
            headers: { "content-type": "application/json" },
          });
        }
      }
      if (request.method === "POST" && /^\/v1\/conversations\/[^/]+\/pending\/complete$/.test(path)) {
        completeCalls += 1;
      }
      return fake.fetch(request);
    };

    const adminWallet = await walletSession("0.0.8300");
    const peerWallet = await walletSession("0.0.8400");
    const thirdWallet = await walletSession("0.0.8350");

    // Device 1 creates the group and sends the pending invite (stored on server)
    const dev1Stores = sharedStores();
    const dev1 = createChatService(mirror(), "0.0.77", dev1Stores, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    const peerChat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    const thirdChat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await dev1.ensureReady(adminWallet);
    await peerChat.ensureReady(peerWallet);
    await thirdChat.ensureReady(thirdWallet);

    const group = await dev1.createGroup("Multi-device", ["0.0.8350"]);
    await dev1.addGroupMembers(group.id, ["0.0.8400"], { allowPending: true });
    expect(dev1.listPendingGroupMembers?.(group.id)).toEqual(["0.0.8400"]);

    // Simulate a second device of the same admin (wipe localStorage pending entries, reuse MLS store)
    localStorage.removeItem("gram-group-pending-members:0.0.8300");
    const dev2 = createChatService(mirror(), "0.0.77", dev1Stores, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await dev2.ensureReady(adminWallet);
    // Device 2 learned of the pending invite solely from GET /v1/conversations!
    expect(dev2.listPendingGroupMembers?.(group.id)).toEqual(["0.0.8400"]);

    // Peer publishes KeyPackage -> Device 2 auto-completes on poll
    blockClaimsFor.clear();
    await dev2.pollInbox({ interactiveDeviceLink: false });
    await vi.waitFor(() => expect(dev2.listPendingGroupMembers?.(group.id)).toEqual([]));
    expect(completeCalls).toBe(1);
    expect(dev2.listGroups().find((g) => g.id === group.id)?.members).toContain("0.0.8400");

    // Calling retry again does NOT trigger a double MLS add or another complete call
    await dev2.retryPendingGroupMembers?.();
    expect(completeCalls).toBe(1);
  });

  it("syncs server avatars across devices and validates data-URL prefix on the client", async () => {
    const fake = createFakeV1({ enableConversationsList: true });
    const admin = await walletSession("0.0.8500");
    const member = await walletSession("0.0.8600");

    const adminChat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    const memberChat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    await adminChat.ensureReady(admin);
    await memberChat.ensureReady(member);

    const group = await adminChat.createGroup("Avatar Sync", ["0.0.8600"]);
    const validPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

    // Client-side validation rejects SVG and GIF
    expect(isValidGroupAvatarDataUrl(validPng)).toBe(true);
    expect(isValidGroupAvatarDataUrl("data:image/svg+xml;base64,PHN2Zy8+")).toBe(false);
    expect(isValidGroupAvatarDataUrl("data:image/gif;base64,R0lGODlh")).toBe(false);
    await expect(
      adminChat.setGroupPhoto?.(group.id, "data:image/svg+xml;base64,PHN2Zy8+"),
    ).rejects.toThrow(/JPEG, PNG, or WebP/);

    // Admin saves avatar -> PATCH /v1/conversations/:id persists on server
    await adminChat.setGroupPhoto?.(group.id, validPng);
    // Member syncs from server (without even needing to decode MLS history) and receives server avatar
    await memberChat.refreshAll();
    const memberGroup = memberChat.listGroups().find((g) => g.id === group.id)!;
    expect(memberGroup).toBeTruthy();
    expect(readGroupSettings("0.0.8600")[group.id]?.avatarDataUrl).toBe(validPng);
    expect(resolveGroupDisplay(memberGroup, readGroupSettings("0.0.8600")[group.id]).avatarDataUrl).toBe(validPng);

    // ThreadAvatar renders <img> for valid data URL and falls back to initial for SVG data URL
    const minimalRuntime = {
      mirror: mirror(),
      chat: adminChat,
    } as unknown as AppRuntime;
    const qc = new QueryClient();
    const validRender = render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={minimalRuntime}>
          <ThreadAvatar imageUrl={validPng} label="Avatar Sync" />
        </RuntimeProvider>
      </QueryClientProvider>,
    );
    expect(validRender.container.querySelector("img")?.getAttribute("src")).toBe(validPng);
    const svgRender = render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={minimalRuntime}>
          <ThreadAvatar imageUrl="data:image/svg+xml;base64,PHN2Zy8+" label="Avatar Sync" />
        </RuntimeProvider>
      </QueryClientProvider>,
    );
    expect(svgRender.container.querySelector("img")).toBeNull();
  });

  it("clears in-memory serverPendingByGroup on account switch and sign-out", async () => {
    const fake = createFakeV1({ enableConversationsList: true });
    const blockClaimsFor = new Set<string>(["0.0.8900"]);
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "POST" && path === "/v1/keypackages/claim") {
        const body = (await request.clone().json()) as { account?: string };
        if (body.account && blockClaimsFor.has(body.account)) {
          return new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: "no kp" } }), {
            status: 404,
            headers: { "content-type": "application/json" },
          });
        }
      }
      return fake.fetch(request);
    };

    const acctA = await walletSession("0.0.8700");
    const acctB = await walletSession("0.0.8800");
    const peer = await walletSession("0.0.8900");
    const helper = await walletSession("0.0.8750");

    const shared = sharedStores();
    const chat = createChatService(mirror(), "0.0.77", shared, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    const peerChat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    const helperChat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await peerChat.ensureReady(peer);
    await helperChat.ensureReady(helper);

    await chat.ensureReady(acctA);
    const groupA = await chat.createGroup("A's group", ["0.0.8750"]);
    await chat.addGroupMembers(groupA.id, ["0.0.8900"], { allowPending: true });
    expect(chat.listPendingGroupMembers?.(groupA.id)).toEqual(["0.0.8900"]);

    // Direct account switch A -> B clears in-memory pending immediately
    await chat.ensureReady(acctB);
    expect(chat.listPendingGroupMembers?.(groupA.id)).toEqual([]);

    // Sign-out clears in-memory pending
    chat.disconnect();
    expect(chat.listPendingGroupMembers?.(groupA.id)).toEqual([]);
  });
});

describe("server pending removal and avatar cache regressions", () => {
  const png1 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const png2 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";

  type Convo = {
    id: string;
    members: string[];
    avatarHash?: string | null;
    pendingMembers?: Array<{ account: string; invitedBy: string; createdAt: string }>;
    [key: string]: unknown;
  };

  async function setup(base: number) {
    const ids = {
      admin: "0.0." + String(base),
      peer: "0.0." + String(base + 1),
      helper: "0.0." + String(base + 2),
    };
    const fake = createFakeV1({ enableConversationsList: true });
    const state = {
      block: true,
      claims: 0,
      completes: 0,
      avatarGets: 0,
      avatarMode: "normal" as "normal" | "fail" | "invalid",
      transform: null as null | ((list: Convo[]) => void),
      lastList: [] as Convo[],
    };
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "POST" && path === "/v1/keypackages/claim") {
        const body = (await request.clone().json()) as { account?: string };
        if (body.account === ids.peer) {
          state.claims += 1;
          if (state.block) {
            return new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: "no kp" } }), {
              status: 404,
              headers: { "content-type": "application/json" },
            });
          }
        }
      }
      if (request.method === "POST" && path.endsWith("/pending/complete")) state.completes += 1;
      if (request.method === "GET" && path.endsWith("/avatar") && path.startsWith("/v1/conversations/")) {
        state.avatarGets += 1;
        if (state.avatarMode === "fail") throw new TypeError("Failed to fetch");
      }
      const response = await fake.fetch(request);
      if (response.ok && request.method === "GET" && path === "/v1/conversations") {
        const data = (await response.json()) as { conversations: Convo[] };
        state.transform?.(data.conversations);
        state.lastList = structuredClone(data.conversations);
        return new Response(JSON.stringify(data), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (
        response.ok &&
        request.method === "GET" &&
        path.endsWith("/avatar") &&
        state.avatarMode === "invalid"
      ) {
        const data = (await response.json()) as Record<string, unknown>;
        return new Response(
          JSON.stringify({ ...data, avatar: "data:image/svg+xml;base64,PHN2Zy8+" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return response;
    };

    const adminWallet = await walletSession(ids.admin);
    const peerWallet = await walletSession(ids.peer);
    const helperWallet = await walletSession(ids.helper);
    const make = () =>
      createChatService(mirror(), "0.0.77", sharedStores(), undefined, {
        ...apiChatOptions(fake),
        fetch: fetchImpl,
      });
    const admin = make();
    const peer = make();
    const helper = make();
    await admin.ensureReady(adminWallet);
    await peer.ensureReady(peerWallet);
    await helper.ensureReady(helperWallet);
    const group = await admin.createGroup("Regression", [ids.helper]);
    return { ids, admin, adminWallet, peer, helper, helperWallet, group, state, fake };
  }

  it("removed member with stale pending entry is not retried", async () => {
    const s = await setup(9100);
    await s.admin.addGroupMembers(s.group.id, [s.ids.peer], { allowPending: true });
    expect(s.admin.listPendingGroupMembers?.(s.group.id)).toEqual([s.ids.peer]);
    await s.admin.refreshAll();
    const stale = s.state.lastList
      .find((c) => c.id === s.group.id)!
      .pendingMembers!.find((p) => p.account === s.ids.peer)!;
    expect(stale).toBeTruthy();

    // The peer joins through another ACL path...
    s.state.transform = (list) => {
      for (const c of list) {
        if (c.id !== s.group.id) continue;
        if (!c.members.includes(s.ids.peer)) c.members.push(s.ids.peer);
        c.pendingMembers = [];
      }
    };
    await s.admin.refreshAll();
    expect(s.admin.listGroups().find((g) => g.id === s.group.id)?.members).toContain(s.ids.peer);

    // ...and is then removed, while a legacy server still returns the stale pending entry.
    s.state.transform = (list) => {
      for (const c of list) {
        if (c.id !== s.group.id) continue;
        c.members = c.members.filter((m) => m !== s.ids.peer);
        c.pendingMembers = [{ ...stale }];
      }
    };
    await s.admin.refreshAll();
    s.state.block = false;
    const claimsBefore = s.state.claims;
    await s.admin.retryPendingGroupMembers?.();
    await s.admin.pollInbox({ interactiveDeviceLink: false });
    await s.admin.retryPendingGroupMembers?.();

    expect(s.state.claims).toBe(claimsBefore);
    expect(s.state.completes).toBe(0);
    expect(s.admin.listPendingGroupMembers?.(s.group.id)).toEqual([]);
    expect(s.admin.listGroups().find((g) => g.id === s.group.id)?.members).not.toContain(s.ids.peer);
    expect(readPendingGroupMembers(s.ids.admin, s.group.id)).toEqual([]);
  });

  it("refreshes before retrying and drops a pending invite the server cleared on removal", async () => {
    const s = await setup(9200);
    await s.admin.addGroupMembers(s.group.id, [s.ids.peer], { allowPending: true });
    await s.admin.refreshAll();
    expect(readPendingGroupMembers(s.ids.admin, s.group.id)).toHaveLength(1);

    // Removal happens elsewhere; the device has not synced yet when its retry runs.
    s.state.transform = (list) => {
      for (const c of list) if (c.id === s.group.id) c.pendingMembers = [];
    };
    s.state.block = false;
    const claimsBefore = s.state.claims;
    await s.admin.retryPendingGroupMembers?.();

    expect(s.state.claims).toBe(claimsBefore);
    expect(s.state.completes).toBe(0);
    expect(s.admin.listPendingGroupMembers?.(s.group.id)).toEqual([]);
    expect(readPendingGroupMembers(s.ids.admin, s.group.id)).toEqual([]);
    expect(s.admin.listGroups().find((g) => g.id === s.group.id)?.members).not.toContain(s.ids.peer);
  });

  it("removing a member locally drops its stale pending invite", async () => {
    const s = await setup(9300);
    await s.admin.addGroupMembers(s.group.id, [s.ids.peer], { allowPending: true });
    const createdAt = readPendingGroupMembers(s.ids.admin, s.group.id)[0]!.invitedAt;

    // Complete the invite so the peer is a member.
    s.state.block = false;
    await s.admin.retryPendingGroupMembers?.();
    expect(s.admin.listGroups().find((g) => g.id === s.group.id)?.members).toContain(s.ids.peer);

    const staleEntry = { account: s.ids.peer, invitedBy: s.ids.admin, createdAt };
    addPendingGroupMember(s.ids.admin, s.group.id, s.ids.peer, { invitedAt: createdAt });
    await s.admin.removeGroupMember(s.group.id, s.ids.peer);
    expect(readPendingGroupMembers(s.ids.admin, s.group.id)).toEqual([]);

    s.state.transform = (list) => {
      for (const c of list) {
        if (c.id !== s.group.id) continue;
        c.members = c.members.filter((m) => m !== s.ids.peer);
        c.pendingMembers = [staleEntry];
      }
    };
    const completesBefore = s.state.completes;
    const claimsBefore = s.state.claims;
    await s.admin.refreshAll();

    const record = s.admin.listGroups().find((g) => g.id === s.group.id)!;
    expect(record.removedMembers?.[s.ids.peer]).toContain(createdAt);
    await s.admin.retryPendingGroupMembers?.();
    expect(s.state.completes).toBe(completesBefore);
    expect(s.state.claims).toBe(claimsBefore);
    expect(s.admin.listGroups().find((g) => g.id === s.group.id)?.members).not.toContain(s.ids.peer);
  });

  it("fetches avatars by hash, caches them per account, and refetches after switching accounts", async () => {
    const s = await setup(9400);
    await s.admin.setGroupPhoto?.(s.group.id, png1);
    const avatarOf = (chat: typeof s.admin, topicId: string) =>
      chat.listGroups().find((g) => g.topicId === topicId)?.lastServerAvatar;

    const before = s.state.avatarGets;
    await s.helper.refreshAll();
    expect(s.state.avatarGets).toBe(before + 1);
    const listed = s.state.lastList.find((c) => c.id === s.group.id)!;
    expect(listed).not.toHaveProperty("avatar");
    expect(listed.avatarHash).toBe(await groupAvatarHash(png1));
    expect(avatarOf(s.helper, s.group.topicId)).toBe(png1);

    // The same image is reused for another group without another request.
    const second = await s.admin.createGroup("Same photo", [s.ids.helper]);
    await s.admin.setGroupPhoto?.(second.id, png1);
    await s.helper.refreshAll();
    expect(avatarOf(s.helper, second.topicId)).toBe(png1);
    await s.helper.refreshAll();
    expect(s.state.avatarGets).toBe(before + 1);

    // A changed hash fetches the new image once.
    await s.admin.setGroupPhoto?.(s.group.id, png2);
    await s.helper.refreshAll();
    expect(s.state.avatarGets).toBe(before + 2);
    expect(avatarOf(s.helper, s.group.topicId)).toBe(png2);

    // Switching the admin's service to the helper: the helper has this image persisted,
    // so use a new image that only the admin has seen to show the cache is not shared.
    const third = await s.admin.createGroup("New photo", [s.ids.helper]);
    const png3 = "data:image/png;base64,iVBORw0KGgo=";
    await s.admin.setGroupPhoto?.(third.id, png3);
    const beforeSwitch = s.state.avatarGets;
    await s.admin.ensureReady(s.helperWallet);
    await s.admin.refreshAll();
    expect(s.state.avatarGets).toBe(beforeSwitch + 1);
    expect(avatarOf(s.admin, third.topicId)).toBe(png3);

    // After signing out, the same account signing back in starts with an empty cache.
    s.helper.disconnect();
    await s.admin.ensureReady(s.adminWallet);
    await s.admin.setGroupPhoto?.(second.id, png2);
    const beforeSignIn = s.state.avatarGets;
    await s.helper.ensureReady(s.helperWallet);
    await s.helper.refreshAll();
    expect(s.state.avatarGets).toBe(beforeSignIn + 1);
    expect(avatarOf(s.helper, second.topicId)).toBe(png2);

    await s.admin.setGroupPhoto?.(s.group.id, null);
    await s.helper.refreshAll();
    expect(avatarOf(s.helper, s.group.topicId)).toBeNull();
  });

  it("falls back to the local photo when fetching fails or returns an invalid image", async () => {
    const s = await setup(9500);
    await s.helper.refreshAll();
    const helperGroup = s.helper.listGroups().find((g) => g.topicId === s.group.topicId)!;
    persistGroupSettings(s.ids.helper, helperGroup.id, { avatarDataUrl: png1 });

    await s.admin.setGroupPhoto?.(s.group.id, png2);
    s.state.avatarMode = "fail";
    await s.helper.refreshAll();
    expect(readGroupSettings(s.ids.helper)[helperGroup.id]?.avatarDataUrl).toBe(png1);

    s.state.avatarMode = "invalid";
    await s.helper.refreshAll();
    const current = s.helper.listGroups().find((g) => g.id === helperGroup.id)!;
    expect(resolveGroupDisplay(current, readGroupSettings(s.ids.helper)[helperGroup.id]).avatarDataUrl).toBe(png1);

    // Next successful sync retries and adopts the server photo.
    s.state.avatarMode = "normal";
    await s.helper.refreshAll();
    expect(readGroupSettings(s.ids.helper)[helperGroup.id]?.avatarDataUrl).toBe(png2);
  });
});
