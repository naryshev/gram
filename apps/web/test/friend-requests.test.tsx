import { describe, expect, it, vi, beforeEach } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import type { FriendRequest, FriendRequestsListResponse } from "@gram/api-client";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { useSession } from "../src/state/session.js";
import { useShell } from "../src/state/shell.js";
import { composerRuntime } from "./composer-runtime.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";
import { renderApp } from "./render-app.js";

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
    signMessage: async (text) => {
      const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
      return { signatureMapB64url: encodeBase64Url(wallet.sign(prefix)) };
    },
  });
}

function makeRequest(overrides: Partial<FriendRequest> = {}): FriendRequest {
  return {
    id: "fr-1",
    fromAccount: "0.0.5678",
    toAccount: "0.0.1234",
    introMessage: "Hey! Saw your Hedera audio plugin.",
    status: "pending",
    conversationId: null,
    createdAt: "2026-12-28T10:00:00.000Z",
    updatedAt: "2026-12-28T10:00:00.000Z",
    ...overrides,
  };
}

function apiUiRuntime(initial: FriendRequestsListResponse = { incoming: [], outgoing: [], friends: [] }) {
  const runtime = composerRuntime();
  runtime.apiUrl = "https://gram.test";
  let state: FriendRequestsListResponse = initial;
  const listeners = new Set<(next: FriendRequestsListResponse) => void>();
  const emit = (next: FriendRequestsListResponse) => {
    state = next;
    for (const l of listeners) l(next);
  };

  runtime.chat.apiConfigured = () => true;
  runtime.chat.getFriendRequests = () => state;
  runtime.chat.onFriendRequests = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  runtime.chat.listFriendRequests = vi.fn(async () => {
    emit(state);
    return state;
  });
  runtime.chat.refreshFriendRequests = vi.fn(async () => {
    emit(state);
    return state;
  });
  runtime.chat.sendFriendRequest = vi.fn(async (toAccount: string, introMessage?: string | null) => {
    const req = makeRequest({
      id: `fr-out-${toAccount}`,
      fromAccount: "0.0.1234",
      toAccount,
      introMessage: introMessage?.trim() ? introMessage.trim() : null,
      status: "pending",
    });
    emit({ ...state, outgoing: [...state.outgoing, req] });
    return { request: req, conversationId: null };
  });
  runtime.chat.acceptFriendRequest = vi.fn(async (id: string) => {
    const found = state.incoming.find((r) => r.id === id) ?? makeRequest({ id });
    const accepted: FriendRequest = {
      ...found,
      status: "accepted",
      conversationId: `conv-${id}`,
    };
    emit({
      incoming: state.incoming.filter((r) => r.id !== id),
      outgoing: state.outgoing,
      friends: [...state.friends, accepted],
    });
    return {
      request: accepted,
      conversationId: `conv-${id}`,
      peer: found.fromAccount,
      topicId: "0.0.8001",
      status: `Opened a mainnet thread with ${found.fromAccount}.`,
    };
  });
  runtime.chat.declineFriendRequest = vi.fn(async (id: string) => {
    const found =
      state.incoming.find((r) => r.id === id) ??
      state.outgoing.find((r) => r.id === id) ??
      makeRequest({ id });
    const declined: FriendRequest = { ...found, status: "declined" };
    emit({
      incoming: state.incoming.filter((r) => r.id !== id),
      outgoing: state.outgoing.filter((r) => r.id !== id),
      friends: state.friends,
    });
    return { request: declined };
  });
  runtime.chat.removeFriend = vi.fn(async (account: string) => {
    emit({
      ...state,
      friends: state.friends.filter(
        (r) => r.fromAccount !== account && r.toAccount !== account,
      ),
    });
  });

  runtime.profileProviders = [
    {
      id: "hashpack",
      walletName: "HashPack",
      async getProfile(accountId: string) {
        if (accountId === "0.0.5678") {
          return {
            accountId,
            displayName: "maya.hbar",
            avatarUrl: null,
            bio: "On Hedera",
            sourceWallet: "HashPack",
          };
        }
        return null;
      },
    },
  ];
  return { runtime, emit };
}

describe("Friend & Message Requests UI", () => {
  beforeEach(() => {
    localStorage.clear();
    useSession.getState().reset();
    useShell.getState().setListFilter("all");
    useShell.getState().setSearch("");
    useShell.getState().closeProfileCard();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/v1/explore/wallets")) {
          return Response.json({
            items: [
              {
                account: "0.0.5678",
                onGram: true,
                handle: "maya.hbar",
                avatarUrl: null,
                hbarBalanceTinybar: "250000000",
                nftTokenIds: [],
                lastActiveAt: null,
                indexedAt: "2026-12-28T00:00:00Z",
              },
            ],
            nextCursor: null,
          });
        }
        return new Response("null", { status: 404 });
      }),
    );
  });

  it("sends a friend request with optional intro message (maxLength=500), cancels it, and removes a friend", async () => {
    const user = userEvent.setup();
    const { runtime, emit } = apiUiRuntime();
    renderApp("/network", runtime);

    await user.type(await screen.findByLabelText("Search wallets"), "0.0.5678");
    const card = await screen.findByLabelText("Wallet 0.0.5678");

    // Open inline intro form from NetworkPage WalletCard
    await user.click(within(card).getByRole("button", { name: /add .* as friend/i }));
    const introInput = within(card).getByLabelText("Optional intro message");
    expect(introInput).toHaveAttribute("maxlength", "500");
    await user.type(introInput, "Let's connect on Gram!");
    await user.click(within(card).getByRole("button", { name: "Send request" }));

    expect(runtime.chat.sendFriendRequest).toHaveBeenCalledWith(
      "0.0.5678",
      "Let's connect on Gram!",
    );
    expect(await within(card).findByText("Request sent")).toBeInTheDocument();

    // Cancel outgoing request
    await user.click(within(card).getByRole("button", { name: "Cancel request" }));
    expect(runtime.chat.declineFriendRequest).toHaveBeenCalledWith("fr-out-0.0.5678");
    expect(await within(card).findByRole("button", { name: /add .* as friend/i })).toBeInTheDocument();

    // Also test sending from ProfileCard and removing when already friends
    await user.click(within(card).getByRole("button", { name: /open profile for maya/i }));
    const dialog = await screen.findByRole("dialog", { name: /profile/i });
    await user.click(within(dialog).getByRole("button", { name: /add .* as friend/i }));
    const dialogIntro = within(dialog).getByLabelText("Optional intro message");
    expect(dialogIntro).toHaveAttribute("maxlength", "500");
    await user.type(dialogIntro, "Hi from ProfileCard");
    await user.click(within(dialog).getByRole("button", { name: "Send request" }));
    expect(runtime.chat.sendFriendRequest).toHaveBeenCalledWith("0.0.5678", "Hi from ProfileCard");

    // Transition to friends and remove friend from ProfileCard
    emit({
      incoming: [],
      outgoing: [],
      friends: [
        makeRequest({
          id: "fr-accepted",
          fromAccount: "0.0.1234",
          toAccount: "0.0.5678",
          status: "accepted",
          conversationId: "conv-1",
        }),
      ],
    });
    const removeBtn = await within(dialog).findByRole("button", { name: /remove .* from friends/i });
    expect(within(dialog).getByText("Friends")).toBeInTheDocument();
    await user.click(removeBtn);
    expect(runtime.chat.removeFriend).toHaveBeenCalledWith("0.0.5678");
  });

  it("shows incoming pending request in Chats Requests (N), renders Pending Chat with intro & no composer, and opens DM on Accept", async () => {
    const user = userEvent.setup();
    const incomingReq = makeRequest({
      id: "fr-in-1",
      fromAccount: "0.0.5678",
      toAccount: "0.0.1234",
      introMessage: "Hey Daniel, want to test Gram?",
    });
    const { runtime } = apiUiRuntime({
      incoming: [incomingReq],
      outgoing: [],
      friends: [],
    });
    useSession.getState().setFriendRequests({
      incoming: [incomingReq],
      outgoing: [],
      friends: [],
    });

    renderApp("/chats/0.0.1234", runtime);

    // Filter pill shows Requests (1) and collapsible section appears in sidebar
    const filters = await screen.findByRole("group", { name: "Chat filters" });
    const requestsPill = within(filters).getByRole("button", { name: "Requests (1)" });
    expect(requestsPill).toBeInTheDocument();

    // Open the pending request row
    const reqLink = await screen.findByRole("link", { name: /message request from maya/i });
    await user.click(reqLink);

    // Pending Chat view renders intro message, encrypted notice, Accept/Decline, and NO composer
    const pane = await screen.findByRole("region", { name: "Pending message request" });
    expect(within(pane).getByText("Hey Daniel, want to test Gram?")).toBeInTheDocument();
    expect(
      within(pane).getByText("Accept this request to start an end-to-end encrypted chat"),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText("Message")).not.toBeInTheDocument();

    // Accept transitions into the encrypted DM thread with composer ready
    await user.click(screen.getByRole("button", { name: "Accept" }));
    expect(runtime.chat.acceptFriendRequest).toHaveBeenCalledWith("fr-in-1");
    expect(await screen.findByLabelText("Message")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Requests (1)" })).not.toBeInTheDocument();
  });

  it("declining a pending request removes it cleanly and navigates back to /chats", async () => {
    const user = userEvent.setup();
    const incomingReq = makeRequest({
      id: "fr-decline-1",
      fromAccount: "0.0.5678",
      toAccount: "0.0.1234",
      introMessage: "Spam check",
    });
    const { runtime } = apiUiRuntime({
      incoming: [incomingReq],
      outgoing: [],
      friends: [],
    });
    useSession.getState().setFriendRequests({
      incoming: [incomingReq],
      outgoing: [],
      friends: [],
    });

    renderApp("/chats/request/fr-decline-1", runtime);
    const pendingRegion = await screen.findByRole("region", { name: "Pending message request" });
    expect(within(pendingRegion).getByText("Spam check")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Decline" }));

    expect(runtime.chat.declineFriendRequest).toHaveBeenCalledWith("fr-decline-1");
    await waitFor(() => {
      expect(useSession.getState().friendRequests.incoming).toHaveLength(0);
    });
  });

  it("isolates friend requests across wallet switches even when Account A's friendRequestsList resolves late", async () => {
    const fake = createFakeV1();
    const a = await walletSession("0.0.100");
    const b = await walletSession("0.0.200");
    const sender = await walletSession("0.0.300");

    // Seed an incoming request from 0.0.300 -> 0.0.100 (Account A only)
    const senderChat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    await senderChat.ensureReady(sender);
    await senderChat.sendFriendRequest("0.0.100", "For Account A only");

    let releaseSlowA: () => void = () => undefined;
    let holdNextFriendList = false;
    let held = false;
    const wrappedFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const path = new URL(req.url).pathname;
      if (holdNextFriendList && path === "/v1/friend-requests" && req.method === "GET") {
        holdNextFriendList = false;
        held = true;
        await new Promise<void>((resolve) => (releaseSlowA = resolve));
      }
      return fake.fetch(req);
    };

    const chat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: wrappedFetch,
    });
    const observed: FriendRequestsListResponse[] = [];
    chat.onFriendRequests((next) => observed.push(next));

    await chat.ensureReady(a);
    expect(chat.getFriendRequests().incoming).toHaveLength(1);
    expect(chat.getFriendRequests().incoming[0]?.introMessage).toBe("For Account A only");

    // Kick off a slow refresh for Account A, then log out and switch to Account B
    holdNextFriendList = true;
    const slowRefreshA = chat.refreshFriendRequests();
    await vi.waitFor(() => expect(held).toBe(true));

    chat.disconnect();
    expect(chat.getFriendRequests().incoming).toHaveLength(0);

    await chat.ensureReady(b);
    expect(chat.getFriendRequests().incoming).toHaveLength(0);

    // Release Account A's slow friendRequestsList AFTER Account B is active
    releaseSlowA();
    await slowRefreshA;

    // Account A's requests must NEVER bleed into Account B
    expect(chat.getFriendRequests().incoming).toHaveLength(0);
    expect(observed.at(-1)?.incoming).toHaveLength(0);
  });
});
