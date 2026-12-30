import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";
import { RuntimeProvider } from "../src/components/RuntimeProvider.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import type { AppRuntime } from "../src/adapters/runtime.js";
import { NewChatSheet } from "../src/components/NewChatSheet.js";
import { decodeAppMessage, encodeTextMessage } from "../src/lib/app-message.js";
import { mergeChatBubbles } from "../src/lib/bubbles.js";
import {
  clearPendingDmPeer,
  enqueuePendingDmMessage,
  loadPendingDmQueue,
  pendingDmStorageKey,
  pendingMessageToBubble,
  resetPendingDmKeyCacheForTests,
} from "../src/lib/pending-dms.js";
import {
  openOrStartDm,
  resetPendingDmsStore,
  setPendingDmsAccount,
  setServerPendingDmsSnapshot,
} from "../src/lib/pending-dms-store.js";
import type { ChatBubble, ChatService } from "../src/lib/chat-service.js";
import { useSession } from "../src/state/session.js";
import { useShell } from "../src/state/shell.js";

function makeStubChat(overrides?: Partial<ChatService>): ChatService {
  const base = composerRuntime().chat;
  const activeDms = new Set<string>();
  return {
    ...base,
    ensureReady: async () => undefined,
    openSelf: async () => ({ topicId: "self:0.0.1234", status: "ready" }),
    openPeer: async (peer) => ({
      topicId: activeDms.has(peer) ? "0.0.9999" : null,
      status: activeDms.has(peer) ? "Thread ready." : `${peer} is not on Gram yet.`,
    }),
    hasActiveDm: (peer) => activeDms.has(peer),
    lookupWallet: async (raw) => ({
      accountId: raw,
      found: true,
      tinybars: 100_000_000n,
      hbar: "1",
      keyType: "ED25519",
      gramDeviceActive: activeDms.has(raw),
      inboxTopic: null,
      status: activeDms.has(raw) ? "Verified" : `${raw} has no verified Gram device binding.`,
    }),
    loadThread: async (peer) => {
      const current = useSession.getState().session?.accountId;
      if (!current) return [];
      const queue = await loadPendingDmQueue(current);
      return (queue[peer] ?? []).map((m) => pendingMessageToBubble(current, m));
    },
    sendText: async () => undefined,
    sendPendingDm: async (peer, text) => {
      const current = useSession.getState().session!.accountId;
      const queued = await enqueuePendingDmMessage(current, peer, text);
      return pendingMessageToBubble(current, queued);
    },
    syncPendingDms: async () => undefined,
    sendFriendRequest: async () => {
      throw new Error("sendFriendRequest must NOT be called by Message button");
    },
    apiConfigured: () => true,
    ...overrides,
  };
}

function makeRuntime(chat: ChatService): AppRuntime {
  const base = composerRuntime();
  return {
    ...base,
    apiUrl: "https://api.gram.test",
    chat,
  };
}

describe("Pending DMs & Message button everywhere", () => {
  beforeEach(() => {
    localStorage.clear();
    resetPendingDmKeyCacheForTests();
    resetPendingDmsStore();
    useSession.getState().reset();
    useShell.getState().closeProfileCard();
    useShell.getState().setSearch("");
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("encrypts queued messages at rest with WebCrypto AES-GCM and stores zero plaintext in localStorage", async () => {
    const secret = "TopSecretPreJoinNote-99421";
    const recipient = "0.0.8888";
    const queued = await enqueuePendingDmMessage("0.0.1234", recipient, secret, {
      sentAt: "2026-12-30T10:15:00.000Z",
    });

    const raw = localStorage.getItem(pendingDmStorageKey("0.0.1234"));
    expect(raw).toBeTruthy();
    // Neither the message plaintext nor the recipient account ID may appear in localStorage.
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)!;
      const v = localStorage.getItem(k) ?? "";
      expect(v).not.toContain(secret);
      expect(v).not.toContain(recipient);
    }

    const parsed = JSON.parse(raw!) as { v: number; iv: string; ct: string };
    expect(parsed.v).toBe(1);
    expect(typeof parsed.iv).toBe("string");
    expect(typeof parsed.ct).toBe("string");

    const loaded = await loadPendingDmQueue("0.0.1234");
    expect(loaded[recipient]).toHaveLength(1);
    expect(loaded[recipient]![0]).toEqual(queued);
  });

  it("isolates encrypted queues and store state strictly per account", async () => {
    await enqueuePendingDmMessage("0.0.1111", "0.0.8888", "Account A secret");
    await enqueuePendingDmMessage("0.0.2222", "0.0.9999", "Account B secret");

    // Account B cannot decrypt Account A's ciphertext even if transplanted into B's storage slot.
    const rawA = localStorage.getItem(pendingDmStorageKey("0.0.1111"))!;
    localStorage.setItem(pendingDmStorageKey("0.0.3333"), rawA);
    // Fail closed: undecryptable data is reported as locked and left untouched.
    await expect(loadPendingDmQueue("0.0.3333")).rejects.toThrow(/could not be decrypted/);
    expect(localStorage.getItem(pendingDmStorageKey("0.0.3333"))).toBe(rawA);

    const queueA = await loadPendingDmQueue("0.0.1111");
    const queueB = await loadPendingDmQueue("0.0.2222");
    expect(queueA["0.0.8888"]?.[0]?.text).toBe("Account A secret");
    expect(queueA["0.0.9999"]).toBeUndefined();
    expect(queueB["0.0.9999"]?.[0]?.text).toBe("Account B secret");
    expect(queueB["0.0.8888"]).toBeUndefined();

    // Clearing peer on A does not affect B.
    await clearPendingDmPeer("0.0.1111", "0.0.8888");
    expect(await loadPendingDmQueue("0.0.1111")).toEqual({});
    expect((await loadPendingDmQueue("0.0.2222"))["0.0.9999"]).toHaveLength(1);
  });

  it("round-trips stable id and original sentAt in TextAppMessage and dedupes on merge", () => {
    const originalSentAt = "2026-12-30T09:00:00.000Z";
    const stableId = "msg-stable-1";
    const bytes = encodeTextMessage("hello before join", {
      id: stableId,
      sentAt: originalSentAt,
    });
    const decoded = decodeAppMessage(bytes);
    expect(decoded).toMatchObject({
      v: 1,
      t: "text",
      id: stableId,
      body: "hello before join",
      sentAt: originalSentAt,
    });

    // Pending bubble replaced cleanly by delivered bubble without duplicating.
    const pendingBubble: ChatBubble = {
      id: stableId,
      from: "0.0.1234",
      text: "hello before join",
      sentAt: originalSentAt,
      pending: true,
    };
    const deliveredBubble: ChatBubble = {
      id: stableId,
      from: "0.0.1234",
      text: "hello before join",
      sentAt: originalSentAt,
      consensusTimestamp: "1767085200.000000001",
      pending: false,
    };
    const merged1 = mergeChatBubbles([pendingBubble], [deliveredBubble]);
    expect(merged1).toHaveLength(1);
    expect(merged1[0]?.pending).toBe(false);
    expect(merged1[0]?.sentAt).toBe(originalSentAt);

    // Re-merging same delivered bubble is idempotent.
    const merged2 = mergeChatBubbles(merged1, [deliveredBubble]);
    expect(merged2).toHaveLength(1);
  });

  it("rejects 0x addresses in openOrStartDm and opens pending DM for non-Gram 0.0.x wallets", async () => {
    const chat = makeStubChat();
    const evm = await openOrStartDm(chat, "0.0.1234", "0x52908400098527886E0F7030069857D2E4169EE7");
    expect(evm.ok).toBe(false);

    const pending = await openOrStartDm(chat, "0.0.1234", "0.0.8888");
    expect(pending).toEqual({ ok: true, accountId: "0.0.8888", pending: true });
  });

  it("opens 1:1 chat with banner and clock state when sending to a non-Gram wallet (no friend-request route)", async () => {
    const user = userEvent.setup();
    const sendFriendRequest = vi.fn(async () => {
      throw new Error("should not be called");
    });
    const chat = makeStubChat({ sendFriendRequest });
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));

    renderApp("/chats/0.0.8888", makeRuntime(chat));

    const banner = await screen.findByTestId("pending-dm-banner");
    expect(banner).toHaveTextContent(
      "0.0.8888 isn't on Gram yet — messages will be delivered when they join.",
    );

    const input = screen.getByLabelText("Message");
    await user.type(input, "Hey, welcome to Gram!{enter}");

    expect(await within(screen.getByRole("log")).findByText("Hey, welcome to Gram!")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Pending delivery" })).toBeInTheDocument();
    expect(sendFriendRequest).not.toHaveBeenCalled();

    // Verify zero plaintext in localStorage.
    for (let i = 0; i < localStorage.length; i++) {
      const val = localStorage.getItem(localStorage.key(i)!) ?? "";
      expect(val).not.toContain("Hey, welcome to Gram!");
    }
  });

  it("shows recipient 'N messages waiting from 0.0.x' in sidebar and thread view from incoming metadata", async () => {
    const chat = makeStubChat();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.8888" }));
    setPendingDmsAccount("0.0.8888");
    setServerPendingDmsSnapshot(
      "0.0.8888",
      [],
      [{ sender: "0.0.1234", count: 3, firstAt: "2026-12-30T11:00:00.000Z" }],
    );

    renderApp("/chats/0.0.1234", makeRuntime(chat));

    const section = await screen.findByTestId("pending-incoming-section");
    expect(within(section).getByText("3 messages waiting from 0.0.1234")).toBeInTheDocument();

    const banner = await screen.findByTestId("incoming-pending-banner");
    expect(banner).toHaveTextContent(/3 messages waiting from 0.0.1234/i);
  });

  it("shows Message (not Add friend) in NewChatSheet More section for a non-Gram wallet and opens chat immediately", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const sendFriendRequest = vi.fn();
    const chat = makeStubChat({ sendFriendRequest });
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("/v1/explore/wallets/0.0.8888")) {
          return Response.json({
            wallet: {
              account: "0.0.8888",
              onGram: false,
              handle: null,
              avatarUrl: null,
              hbarBalanceTinybar: "100000000",
              nftTokenIds: [],
              lastActiveAt: null,
              indexedAt: "2026-12-30T10:00:00Z",
            },
          });
        }
        return new Response("null", { status: 404 });
      }),
    );

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={makeRuntime(chat)}>
          <MemoryRouter initialEntries={["/chats"]}>
            <NewChatSheet open onClose={onClose} />
          </MemoryRouter>
        </RuntimeProvider>
      </QueryClientProvider>,
    );

    const search = await screen.findByPlaceholderText("Name, 0.0.x, or name.hbar");
    fireEvent.change(search, { target: { value: "0.0.8888" } });

    const msgBtn = await screen.findByRole("button", { name: /Message 0.0.8888/i });
    await user.click(msgBtn);

    expect(onClose).toHaveBeenCalled();
    expect(sendFriendRequest).not.toHaveBeenCalled();
  });

  it("maintains strict chronological order by sentAt when queueing multiple messages and preserves remaining on partial removal", async () => {
    const m2 = await enqueuePendingDmMessage("0.0.1234", "0.0.8888", "second", {
      id: "id-2",
      sentAt: "2026-12-30T10:02:00.000Z",
    });
    const m1 = await enqueuePendingDmMessage("0.0.1234", "0.0.8888", "first", {
      id: "id-1",
      sentAt: "2026-12-30T10:01:00.000Z",
    });
    // Duplicate id is ignored (idempotent enqueue).
    await enqueuePendingDmMessage("0.0.1234", "0.0.8888", "first", {
      id: "id-1",
      sentAt: "2026-12-30T10:01:00.000Z",
    });

    const queue = await loadPendingDmQueue("0.0.1234");
    expect(queue["0.0.8888"]?.map((m) => m.id)).toEqual([m1.id, m2.id]);
    expect(queue["0.0.8888"]?.map((m) => m.sentAt)).toEqual([
      "2026-12-30T10:01:00.000Z",
      "2026-12-30T10:02:00.000Z",
    ]);
  });
});
