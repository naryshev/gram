import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService, } from "../src/lib/chat-service.js";
import { readGroupSettings } from "../src/lib/group-settings.js";
import {
  assembleGroupPhoto,
  encodeGroupPhotoParts,
  parseGroupPhotoPart,
} from "../src/lib/group-photo-sync.js";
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

/** Wrap the fake API so KeyPackage claims/uploads for one account can be withheld. */
function gatedFetch(fake: ReturnType<typeof createFakeV1>, gate: { blockClaimsFor: Set<string>; failUploads: boolean; puts: number }) {
  const impl: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (request.method === "POST" && path === "/v1/keypackages/claim") {
      const body = (await request.clone().json()) as { account?: string };
      if (body.account && gate.blockClaimsFor.has(body.account)) {
        return new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: "no key package" } }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
    }
    if (request.method === "PUT" && path === "/v1/keypackages") {
      gate.puts += 1;
      if (gate.failUploads) {
        return new Response(JSON.stringify({ error: { code: "INTERNAL", message: "boom" } }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
    }
    return fake.fetch(request);
  };
  return impl;
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("group photo parts", () => {
  it("splits and reassembles a photo and encodes removal", () => {
    const photo = `data:image/webp;base64,${"A".repeat(7000)}`;
    const parts = encodeGroupPhotoParts(photo, "abc");
    expect(parts.length).toBe(3);
    const map = new Map(parts.map((part) => parseGroupPhotoPart(part)!).map((part) => [part.index, part]));
    expect(assembleGroupPhoto(map)).toBe(photo);
    const removal = parseGroupPhotoPart(encodeGroupPhotoParts(null, "rm")[0]!);
    expect(removal?.removed).toBe(true);
    expect(assembleGroupPhoto(new Map([[0, removal!]]))).toBeNull();
    expect(parseGroupPhotoPart("hello")).toBeNull();
  });
});

describe("pending group invites", () => {
  it("invites a member without a KeyPackage as pending and adds them once it appears", async () => {
    const fake = createFakeV1({ enableConversationsList: true });
    const gate = { blockClaimsFor: new Set(["0.0.7200"]), failUploads: false, puts: 0 };
    const fetchImpl = gatedFetch(fake, gate);
    const admin = await walletSession("0.0.7100");
    const peer = await walletSession("0.0.7200");
    const adminChat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    const peerChat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await adminChat.ensureReady(admin);
    await peerChat.ensureReady(peer);
    const other = await walletSession("0.0.7250");
    const otherChat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await otherChat.ensureReady(other);
    const group = await adminChat.createGroup("Founders chat", ["0.0.7250"]);
    await otherChat.pollInbox();

    // Without allowPending the old error is preserved (server approvals rely on it).
    await expect(adminChat.addGroupMembers(group.id, ["0.0.7200"])).rejects.toThrow(
      /no KeyPackage is available yet/,
    );

    const invited = await adminChat.addGroupMembers(group.id, ["0.0.7200"], { allowPending: true });
    expect(invited.members).not.toContain("0.0.7200");
    expect(adminChat.listPendingGroupMembers?.(group.id)).toEqual(["0.0.7200"]);

    // Still missing: retry keeps it pending.
    await adminChat.retryPendingGroupMembers?.();
    expect(adminChat.listPendingGroupMembers?.(group.id)).toEqual(["0.0.7200"]);

    // The peer publishes a KeyPackage; the next poll completes the MLS add.
    gate.blockClaimsFor.clear();
    await adminChat.pollInbox({ interactiveDeviceLink: false });
    await vi.waitFor(() => expect(adminChat.listPendingGroupMembers?.(group.id)).toEqual([]));
    expect(adminChat.listGroups().find((item) => item.id === group.id)?.members).toContain("0.0.7200");

    await peerChat.pollInbox();
    const peerGroup = peerChat.listGroups().find((item) => item.topicId === group.topicId);
    expect(peerGroup).toBeTruthy();
    await adminChat.sendGroupText(group.id, "welcome aboard");
    const bubbles = await peerChat.loadGroupThread(peerGroup!.id);
    expect(bubbles.some((bubble) => bubble.text === "welcome aboard")).toBe(true);
  });

  it("rejects non-native account IDs for pending invites", async () => {
    const fake = createFakeV1();
    const admin = await walletSession("0.0.7101");
    const chat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    await chat.ensureReady(admin);
    const group = await chat.createGroup("Founders chat", []);
    await expect(
      chat.addGroupMembers(group.id, ["0x52908400098527886E0F7030069857D2E4169EE7"], {
        allowPending: true,
      }),
    ).rejects.toThrow();
    expect(chat.listPendingGroupMembers?.(group.id)).toEqual([]);
  });

  it("retries its own KeyPackage upload on refresh after a failed login upload", async () => {
    const fake = createFakeV1();
    const gate = { blockClaimsFor: new Set<string>(), failUploads: true, puts: 0 };
    const session = await walletSession("0.0.7300");
    const chat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: gatedFetch(fake, gate),
    });
    await chat.ensureReady(session);
    expect(gate.puts).toBeGreaterThan(0);
    gate.failUploads = false;
    const before = gate.puts;
    await chat.refreshAll();
    expect(gate.puts).toBeGreaterThan(before);
  });
});

describe("group photo sync", () => {
  async function setupPair() {
    const fake = createFakeV1();
    const admin = await walletSession("0.0.7400");
    const member = await walletSession("0.0.7500");
    const third = await walletSession("0.0.7600");
    const adminChat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    const memberChat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    const thirdChat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    await adminChat.ensureReady(admin);
    await memberChat.ensureReady(member);
    await thirdChat.ensureReady(third);
    const group = await adminChat.createGroup("Founders chat", ["0.0.7500", "0.0.7600"]);
    await thirdChat.pollInbox();
    await memberChat.pollInbox();
    const memberGroup = memberChat.listGroups().find((item) => item.topicId === group.topicId)!;
    expect(memberGroup).toBeTruthy();
    return { adminChat, memberChat, group, memberGroup };
  }

  it("delivers a saved group photo to other members and hides the control messages", async () => {
    const { adminChat, memberChat, group, memberGroup } = await setupPair();
    const photo = `data:image/webp;base64,${"QUJD".repeat(1500)}`;
    await adminChat.setGroupPhoto?.(group.id, photo);
    expect(readGroupSettings("0.0.7400")[group.id]?.avatarDataUrl).toBe(photo);
    const bubbles = await memberChat.loadGroupThread(memberGroup.id);
    expect(readGroupSettings("0.0.7500")[memberGroup.id]?.avatarDataUrl).toBe(photo);
    expect(bubbles.some((bubble) => bubble.text?.startsWith("gram:group-photo"))).toBe(false);
    expect(bubbles.some((bubble) => bubble.systemEvent?.kind === "group-avatar-updated")).toBe(true);

    await adminChat.setGroupPhoto?.(group.id, null);
    await memberChat.loadGroupThread(memberGroup.id);
    expect(readGroupSettings("0.0.7500")[memberGroup.id]?.avatarDataUrl).toBeNull();
  });

  it("does not let a non-admin member change the group photo", async () => {
    const { memberChat, memberGroup } = await setupPair();
    await expect(
      memberChat.setGroupPhoto?.(memberGroup.id, "data:image/webp;base64,QUJD"),
    ).rejects.toThrow(/admin/);
  });
});

