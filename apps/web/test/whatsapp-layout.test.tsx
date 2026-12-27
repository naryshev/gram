import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { BETA_BANNER_COPY } from "../src/components/BetaBanner.js";
import { MISSING_DIRECTORY_NOTICE } from "../src/lib/config.js";
import { bookmarkFriend } from "../src/lib/friends.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/styles/app.css"),
  "utf8",
);
const tokens = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/styles/tokens.css"),
  "utf8",
);

describe("WhatsApp-style edge-to-edge split layout", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("renders a slim icon rail with Chats, Connect, Settings, and the user avatar", async () => {
    renderApp("/chats/0.0.1234", composerRuntime());
    const rail = await screen.findByRole("navigation", { name: "App" });
    expect(rail).toHaveClass("icon-rail");
    expect(within(rail).getByRole("link", { name: "Chats" })).toHaveAttribute("href", "/chats");
    expect(within(rail).getByRole("link", { name: "Connect" })).toHaveAttribute("href", "/network");
    expect(within(rail).getByRole("link", { name: "Settings" })).toHaveAttribute("href", "/settings");
    expect(within(rail).getByRole("button", { name: "Your profile" })).toBeInTheDocument();
    expect(rail).not.toHaveTextContent("Servers");
    expect(screen.queryByRole("link", { name: /^gram$/i })).not.toBeInTheDocument();
    expect(document.querySelector(".logo")).toBeNull();
    expect(document.querySelector(".chat-list-title")).toHaveTextContent("Chats");
    expect(screen.queryByText(/Ask Meta AI/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Get WhatsApp for Mac/i)).not.toBeInTheDocument();
    expect(screen.getByText(BETA_BANNER_COPY)).toBeInTheDocument();
  });

  it("shows a coral unread badge on the Chats rail icon", async () => {
    useSession.getState().openThread("0.0.5678");
    useSession.getState().appendMessage("0.0.5678", { from: "0.0.5678", text: "ping" });
    renderApp("/chats/0.0.1234", composerRuntime());
    const rail = await screen.findByRole("navigation", { name: "App" });
    expect(within(rail).getByText("1")).toHaveClass("unread-badge");
    expect(css).toMatch(/\.unread-badge \{[^}]*background:\s*var\(--coral\)/);
    expect(css).toMatch(/\.unread-badge \{[^}]*color:\s*var\(--deep\)/);
  });

  it("filters conversations with All, Unread, Friends, and Groups", async () => {
    const user = userEvent.setup();
    useSession.getState().openThread("0.0.5678");
    useSession.getState().openThread("0.0.9999");
    useSession.getState().appendMessage("0.0.5678", { from: "0.0.5678", text: "unread dm" });
    bookmarkFriend("0.0.1234", "0.0.9999");
    renderApp("/chats/0.0.1234", composerRuntime({ kind: "group" }));

    const list = await screen.findByRole("navigation", { name: "Conversations" });
    expect(screen.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
    expect(within(list).getByRole("link", { name: "Saved Notes · You" })).toBeInTheDocument();
    expect(within(list).getByRole("link", { name: "0.0.5678" })).toBeInTheDocument();
    expect(within(list).getByRole("link", { name: "0.0.9999" })).toBeInTheDocument();
    expect(within(list).getByRole("link", { name: "Crew" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Unread" }));
    expect(within(list).getByRole("link", { name: "0.0.5678" })).toBeInTheDocument();
    expect(within(list).queryByRole("link", { name: "0.0.9999" })).not.toBeInTheDocument();
    expect(within(list).queryByRole("link", { name: "Crew" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Friends" }));
    expect(within(list).getByRole("link", { name: "0.0.9999" })).toBeInTheDocument();
    expect(within(list).queryByRole("link", { name: "0.0.5678" })).not.toBeInTheDocument();
    expect(within(list).queryByRole("link", { name: "Crew" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Groups" }));
    expect(within(list).getByRole("link", { name: "Crew" })).toBeInTheDocument();
    expect(within(list).queryByRole("link", { name: "Saved Notes · You" })).not.toBeInTheDocument();
    expect(within(list).queryByRole("link", { name: "0.0.5678" })).not.toBeInTheDocument();
  });

  it("keeps the chat canvas spacious with a closed inspector, encryption pill, and no mic", async () => {
    const user = userEvent.setup();
    renderApp("/chats/0.0.5678", composerRuntime());
    expect(await screen.findByText("Messages are end-to-end encrypted")).toHaveClass("encrypt-pill");
    expect(
      screen.queryByRole("complementary", { name: "Conversation inspector" }),
    ).not.toBeInTheDocument();
    const details = screen.getByRole("button", { name: "Conversation details" });
    expect(details).toHaveAttribute("aria-expanded", "false");
    await user.click(details);
    expect(
      await screen.findByRole("complementary", { name: "Conversation inspector" }),
    ).toBeInTheDocument();
    expect(details).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByRole("button", { name: /record voice message/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /microphone|voice/i })).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText("Type a message")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send message" })).toBeInTheDocument();
  });

  it("keeps malformed and 0x chat URL guards with the inspector closed", async () => {
    const malformed = renderApp("/chats/%E0%A4%A", composerRuntime());
    expect(await screen.findByText(BETA_BANNER_COPY)).toBeInTheDocument();
    expect(
      screen.queryByRole("complementary", { name: "Conversation inspector" }),
    ).not.toBeInTheDocument();
    malformed.unmount();

    renderApp("/chats/0x52908400098527886E0F7030069857D2E4169EE7", composerRuntime());
    expect(await screen.findByRole("alert")).toHaveTextContent(/0\.0\.x account IDs only/i);
    expect(screen.queryByLabelText("Message")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("complementary", { name: "Conversation inspector" }),
    ).not.toBeInTheDocument();
  });

  it("hides the stale directory topic notice when the Railway API is configured", async () => {
    const runtime = composerRuntime();
    runtime.directoryTopic = null;
    runtime.apiUrl = "https://gram-api.example";
    renderApp("/settings", runtime);
    expect(await screen.findByRole("heading", { name: "Devices" })).toBeInTheDocument();
    expect(screen.queryByText(MISSING_DIRECTORY_NOTICE)).not.toBeInTheDocument();
  });

  it("still shows the directory notice when neither the topic nor the API is configured", async () => {
    const runtime = composerRuntime();
    runtime.directoryTopic = null;
    runtime.apiUrl = null;
    renderApp("/devices", runtime);
    expect(await screen.findByRole("alert")).toHaveTextContent(MISSING_DIRECTORY_NOTICE);
  });

  it("locks the desktop split to Gram brand tokens and 100dvh overflow", () => {
    expect(tokens).toMatch(/--backdrop:\s*light-dark\(#fff4cc,\s*#190820\)/);
    expect(tokens).toMatch(/--panel:\s*light-dark\(#ffffff,\s*#2b1238\)/);
    expect(tokens).toMatch(/--elevated:\s*light-dark\(#ffffff,\s*#3c1d4d\)/);
    expect(tokens).toMatch(/--coral:\s*#ff6a5c/);
    expect(tokens).toMatch(/--gold:\s*#ffd02e/);
    expect(css).toMatch(/Gabarito/);
    expect(css).toMatch(/Figtree/);
    expect(css).toMatch(/outline:\s*3px solid var\(--coral\)/);
    expect(css).toMatch(/prefers-reduced-motion:\s*reduce/);
    expect(css).toMatch(/--rail-width:\s*58px|--rail-width/);
    expect(css).toMatch(/grid-template-columns:\s*var\(--rail-width\) var\(--list-width\)/);
  });
});
