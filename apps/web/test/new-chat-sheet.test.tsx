import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { groupContacts, sectionLetter } from "../src/lib/contact-groups.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

function stubViewport(mobile: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: mobile && query.includes("max-width: 767px"),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

const SELF = "0.0.1234";

function seedFriends() {
  localStorage.setItem(
    `gram-friends:${SELF}`,
    JSON.stringify([
      { accountId: "0.0.3001", nickname: "daniel", note: "", addedAt: "" },
      { accountId: "0.0.3002", nickname: "Maya", note: "", addedAt: "" },
      { accountId: "0.0.3003", nickname: "jane", note: "", addedAt: "" },
      { accountId: "0.0.3004", nickname: "42finance", note: "", addedAt: "" },
      { accountId: "0.0.3005", nickname: "", note: "", addedAt: "" },
    ]),
  );
}

async function openSheet(mobile = true) {
  stubViewport(mobile);
  const user = userEvent.setup();
  renderApp("/chats", composerRuntime());
  const selector = mobile ? ".mobile-new-chat-btn" : ".chat-list-header [aria-label='New chat']";
  await waitFor(() => expect(document.querySelector(selector)).not.toBeNull());
  await user.click(document.querySelector(selector) as HTMLElement);
  const dialog = await screen.findByRole("dialog", { name: "New chat" });
  return { user, dialog };
}

describe("contact grouping", () => {
  it("maps labels to A–Z or #", () => {
    expect(sectionLetter("maya")).toBe("M");
    expect(sectionLetter("Émile")).toBe("E");
    expect(sectionLetter("42finance")).toBe("#");
    expect(sectionLetter("0.0.3005")).toBe("#");
    expect(sectionLetter("")).toBe("#");
  });

  it("sorts by label and puts # last", () => {
    const sections = groupContacts([
      { accountId: "1", label: "maya" },
      { accountId: "2", label: "0.0.9" },
      { accountId: "3", label: "Alex" },
      { accountId: "4", label: "marco" },
    ]);
    expect(sections.map((s) => s.letter)).toEqual(["A", "M", "#"]);
    expect(sections[1]!.contacts.map((c) => c.label)).toEqual(["marco", "maya"]);
  });
});

describe("New chat sheet", () => {
  beforeEach(() => {
    localStorage.clear();
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: SELF }));
    seedFriends();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("opens from the mobile + as a dialog with options, You, and A–Z sections", async () => {
    const { dialog } = await openSheet(true);
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(within(dialog).getByRole("button", { name: "New group" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Add friend" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Share invite link" })).toBeInTheDocument();
    expect(within(dialog).getByPlaceholderText("Name, 0.0.x, or name.hbar")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "You, message yourself" })).toBeInTheDocument();
    const letters = [...dialog.querySelectorAll(".new-chat-letter")].map((el) => el.textContent);
    expect(letters).toEqual(["D", "J", "M", "#"]);
    const hash = dialog.querySelector('[data-letter="#"]')!;
    expect(within(hash as HTMLElement).getByText("42finance")).toBeInTheDocument();
    expect(within(hash as HTMLElement).getAllByText("0.0.3005").length).toBeGreaterThan(0);
    expect(within(dialog).getByRole("navigation", { name: "Contact index" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Jump to M" })).toBeEnabled();
    expect(within(dialog).getByRole("button", { name: "Jump to B" })).toBeDisabled();
  });

  it("opens from the desktop new-chat button", async () => {
    const { dialog } = await openSheet(false);
    expect(dialog).toBeInTheDocument();
  });

  it("closes with the ✕ button, Escape, and a backdrop tap", async () => {
    const { user } = await openSheet(true);
    await user.click(screen.getByRole("button", { name: "Close new chat" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New chat" })).toBeNull());

    await user.click(document.querySelector(".mobile-new-chat-btn") as HTMLElement);
    await screen.findByRole("dialog", { name: "New chat" });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New chat" })).toBeNull());

    await user.click(document.querySelector(".mobile-new-chat-btn") as HTMLElement);
    await screen.findByRole("dialog", { name: "New chat" });
    await user.click(document.querySelector(".new-chat-backdrop") as HTMLElement);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New chat" })).toBeNull());
  });

  it("filters contacts while searching and collapses the title row", async () => {
    const { user, dialog } = await openSheet(true);
    const input = within(dialog).getByPlaceholderText("Name, 0.0.x, or name.hbar");
    await user.click(input);
    await user.keyboard("may");
    const results = await within(dialog).findByTestId("new-chat-search-results");
    expect(within(results).getByText("Maya")).toBeInTheDocument();
    expect(within(results).queryByText("daniel")).toBeNull();
    expect(within(results).getByText("Contacts on Gram")).toBeInTheDocument();
    expect(within(results).getByText("More")).toBeInTheDocument();
    expect(dialog.querySelector('[data-testid="new-chat-titlebar"]')).toHaveClass("is-collapsed");

    await user.click(within(dialog).getByRole("button", { name: "Clear query" }));
    await waitFor(() =>
      expect(dialog.querySelector('[data-testid="new-chat-titlebar"]')).not.toHaveClass(
        "is-collapsed",
      ),
    );
  });

  it("shows only the More options when no contacts match", async () => {
    const { user, dialog } = await openSheet(true);
    const input = within(dialog).getByPlaceholderText("Name, 0.0.x, or name.hbar");
    await user.click(input);
    await user.keyboard("zzqq");
    const results = await within(dialog).findByTestId("new-chat-search-results");
    expect(within(results).queryByText("Contacts on Gram")).toBeNull();
    expect(within(results).getByText("More")).toBeInTheDocument();
    expect(within(results).getByRole("button", { name: "Share invite link" })).toBeInTheDocument();
    await user.click(within(results).getByRole("button", { name: "Can't find a wallet?" }));
    expect(within(results).getByRole("note")).toHaveTextContent(/sign in to Gram once/);
  });

  it("opens the existing group creation flow from New group", async () => {
    const { user, dialog } = await openSheet(true);
    await user.click(within(dialog).getByRole("button", { name: "New group" }));
    expect(await within(dialog).findByRole("heading", { name: "New group chat" })).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Back to new chat" }));
    expect(within(dialog).getByRole("button", { name: "New group" })).toBeInTheDocument();
  });
});
