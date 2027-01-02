import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { useSession } from "../src/state/session.js";
import {
  buildNotifications,
  markNotificationsRead,
  readNotificationReads,
  unreadNotificationCount,
} from "../src/lib/notification-feed.js";
import { EMPTY_FRIEND_REQUESTS } from "../src/lib/friends.js";
import { upsertStoredAccount } from "../src/lib/multi-account.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

const A = "0.0.1234";
const B = "0.0.5678";

function signIn() {
  useSession.getState().setSession(createMemorySession({ accountId: A }));
}

function seedNotifications() {
  const now = new Date().toISOString();
  useSession.getState().setFriendRequests({
    ...EMPTY_FRIEND_REQUESTS,
    incoming: [
      {
        id: "req-1",
        fromAccount: B,
        toAccount: A,
        introMessage: "Hi, can we chat?",
        status: "pending",
        conversationId: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
  });
  useSession.getState().openThread(B);
  useSession.getState().appendMessage(B, { id: "pay-1", from: B, amount: "5", sentAt: now, paymentStatus: "confirmed" });
  useSession.getState().appendMessage(B, { id: "pay-out", from: A, amount: "2", sentAt: now });
}

describe("UI-32 notification bell", () => {
  beforeEach(() => {
    useSession.getState().reset();
    localStorage.clear();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 404 })));
  });

  it("builds requests and received payments only, and counts unread", () => {
    const items = buildNotifications({
      selfId: A,
      friendRequests: {
        ...EMPTY_FRIEND_REQUESTS,
        incoming: [
          { id: "r1", fromAccount: B, toAccount: A, introMessage: null, status: "pending", conversationId: null, createdAt: "2026-12-30T10:00:00Z", updatedAt: "2026-12-30T10:00:00Z" },
          { id: "r2", fromAccount: "0.0.9", toAccount: A, introMessage: null, status: "declined", conversationId: null, createdAt: "2026-12-30T10:00:00Z", updatedAt: "2026-12-30T10:00:00Z" },
        ],
      },
      communities: [],
      groups: [],
      threads: { [B]: [{ id: "p1", from: B, amount: "3", paymentStatus: "confirmed" }, { id: "p2", from: A, amount: "1" }, { id: "m", from: B, text: "hi" }] },
      profiles: {},
      readIds: new Set(["payment:" + B + ":p1"]),
    });
    expect(items.map((i) => [i.kind, i.to, i.read])).toEqual(
      expect.arrayContaining([
        ["request", "/chats/request/r1", false],
        ["payment", "/chats/" + B, true],
      ]),
    );
    expect(items).toHaveLength(2);
    expect(unreadNotificationCount(items)).toBe(1);
  });

  it("shows Payment received only for a confirmed incoming payment", () => {
    const pending = buildNotifications({
      selfId: A,
      friendRequests: EMPTY_FRIEND_REQUESTS,
      communities: [],
      groups: [],
      threads: { [B]: [{ id: "p-pending", from: B, amount: "3", paymentStatus: "pending" }] },
      profiles: {},
      readIds: new Set(),
    });
    expect(pending.some((item) => item.title === "Payment received")).toBe(false);
    expect(pending.some((item) => item.title === "Payment pending")).toBe(true);
    const confirmed = buildNotifications({
      selfId: A,
      friendRequests: EMPTY_FRIEND_REQUESTS,
      communities: [],
      groups: [],
      threads: { [B]: [{ id: "p-ok", from: B, amount: "3", paymentStatus: "confirmed" }] },
      profiles: {},
      readIds: new Set(),
    });
    expect(confirmed.some((item) => item.title === "Payment received")).toBe(true);
  });

  it("shows the badge count, marks one read on open, and Mark all read clears it", async () => {
    const user = userEvent.setup();
    signIn();
    seedNotifications();
    renderApp("/chats");
    const bell = await screen.findByRole("button", { name: "Notifications, 2 unread" });
    expect(within(bell).getByTestId("notification-badge")).toHaveTextContent("2");
    await user.click(bell);
    const panel = await screen.findByRole("dialog", { name: "Notifications" });
    expect(within(panel).getByText("Message request")).toBeInTheDocument();
    expect(within(panel).getByText(/5 HBAR from/)).toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: /Payment received/ }));
    await waitFor(() => expect(readNotificationReads(A).has("payment:" + B + ":pay-1")).toBe(true));
  });

  it("Mark all read clears the badge", async () => {
    const user = userEvent.setup();
    signIn();
    seedNotifications();
    renderApp("/chats");
    await user.click(await screen.findByRole("button", { name: "Notifications, 2 unread" }));
    const panel = await screen.findByRole("dialog", { name: "Notifications" });
    await user.click(within(panel).getByRole("button", { name: "Mark all read" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Notifications" })).toBeInTheDocument());
    expect(screen.queryByTestId("notification-badge")).not.toBeInTheDocument();
    markNotificationsRead(A, []);
  });
});

describe("UI-32 settings QR row and merged wallets", () => {
  beforeEach(() => {
    useSession.getState().reset();
    localStorage.clear();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 404 })));
  });

  it("removes the QR from the profile card and opens the QR sheet from the bottom row", async () => {
    const user = userEvent.setup();
    signIn();
    renderApp("/settings");
    expect(screen.queryByRole("button", { name: "Show QR code" })).not.toBeInTheDocument();
    expect(document.querySelector(".ios-profile-card .ios-qr-button")).toBeNull();
    const row = screen.getByRole("button", { name: "Your Gram QR code" });
    const groups = Array.from(document.querySelectorAll(".ios-settings .ios-group-wrap"));
    expect(groups.indexOf(row.closest(".ios-group-wrap")!)).toBe(groups.length - 1);
    await user.click(row);
    expect(await screen.findByRole("dialog", { name: "Your Gram QR code" })).toBeInTheDocument();
  });

  it("lists signed-in wallets in one section with the active one marked, plus Add account", async () => {
    upsertStoredAccount({ accountId: A, network: "mainnet", displayName: "alice.hbar" });
    upsertStoredAccount({ accountId: B, network: "mainnet", displayName: "bob.hbar" });
    signIn();
    renderApp("/settings/account");
    const title = await screen.findByText("Signed-in wallets");
    expect(screen.queryByRole("heading", { name: "Wallet" })).not.toBeInTheDocument();
    const group = title.closest("section") as HTMLElement;
    expect(within(group).getByText("alice.ħ")).toBeInTheDocument();
    expect(within(group).getByText("bob.ħ")).toBeInTheDocument();
    expect(within(group).getByText("Active")).toBeInTheDocument();
    expect(within(group).getByText("Active").closest(".ios-wallet-row")).toHaveClass("is-active-wallet");
    expect(within(group).getByRole("button", { name: "Add account" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy wallet ID" })).not.toBeInTheDocument();
  });

  it("copies the account number from the copy icon and shows a Copied toast", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    signIn();
    renderApp("/settings/account");
    await user.click(await screen.findByRole("button", { name: "Copy account number " + A }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(A));
    expect(await screen.findByText("Copied")).toBeInTheDocument();
  });
});

describe("UI-32 desktop root first load", () => {
  beforeEach(() => {
    useSession.getState().reset();
    localStorage.clear();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 404 })));
  });

  it("opens no chat on the desktop root and keeps the right pane blank", async () => {
    signIn();
    const runtime = composerRuntime();
    runtime.chat.openSelf = vi.fn(async () => ({ topicId: "0.0.1" }) as never);
    renderApp("/", runtime);
    await waitFor(() => expect(runtime.chat.openSelf).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 50));
    expect(await screen.findByTestId("desktop-blank-pane")).toBeInTheDocument();
    expect(document.querySelector(".thread-header")).toBeNull();
  });

  it("still opens a deep-linked chat directly", async () => {
    signIn();
    renderApp("/chats/" + B);
    await waitFor(() => expect(screen.queryByTestId("desktop-blank-pane")).not.toBeInTheDocument());
    expect(document.querySelector(".composer, .message-composer, form")).not.toBeNull();
  });
});
