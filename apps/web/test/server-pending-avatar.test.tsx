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
  readGroupSettings,
  resolveGroupDisplay,
} from "../src/lib/group-settings.js";
import { readPendingGroupMembers } from "../src/lib/group-pending.js";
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

    // Helper (regular member) also sees pending member from server
    await helperChat.refreshAll();
    expect(helperChat.listPendingGroupMembers?.(group.id)).toEqual(["0.0.8200"]);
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
