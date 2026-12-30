import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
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

function channel(hex: string, shift: number): number {
  const value = Number.parseInt(hex.slice(1), 16);
  const channelValue = (value >> shift) & 255;
  const scaled = channelValue / 255;
  return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
}

function contrast(foreground: string, background: string): number {
  const left =
    0.2126 * channel(foreground, 16) +
    0.7152 * channel(foreground, 8) +
    0.0722 * channel(foreground, 0);
  const right =
    0.2126 * channel(background, 16) +
    0.7152 * channel(background, 8) +
    0.0722 * channel(background, 0);
  const [hi, lo] = left > right ? [left, right] : [right, left];
  return (hi + 0.05) / (lo + 0.05);
}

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
    expect(within(rail).getByRole("link", { name: "Settings" })).toHaveAttribute(
      "href",
      "/settings",
    );
    expect(within(rail).getByRole("button", { name: "Your profile" })).toBeInTheDocument();
    expect(rail).not.toHaveTextContent("Servers");
    expect(screen.queryByRole("link", { name: /^gram$/i })).not.toBeInTheDocument();
    expect(document.querySelector(".logo")).toBeNull();
    expect(document.querySelector(".chat-list-title")).toHaveTextContent("Chats");
    expect(screen.queryByText(/Ask Meta AI/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Get WhatsApp for Mac/i)).not.toBeInTheDocument();
    expect(document.querySelector(".beta")).not.toBeInTheDocument();
  });

  it("shows a Clear Wave unread badge on the Chats rail icon", async () => {
    useSession.getState().openThread("0.0.5678");
    useSession.getState().appendMessage("0.0.5678", { from: "0.0.5678", text: "ping" });
    renderApp("/chats/0.0.1234", composerRuntime());
    const rail = await screen.findByRole("navigation", { name: "App" });
    expect(within(rail).getByText("1")).toHaveClass("unread-badge");
    expect(css).toMatch(/\.unread-badge \{[^}]*background:\s*var\(--cta\)/);
    expect(css).toMatch(/\.unread-badge \{[^}]*color:\s*var\(--btnt\)/);
  });

  it("updates the Chats rail unread badge live when a message arrives", async () => {
    renderApp("/chats/0.0.1234", composerRuntime());
    const rail = await screen.findByRole("navigation", { name: "App" });
    expect(within(rail).queryByText("1")).not.toBeInTheDocument();
    act(() => {
      useSession.getState().openThread("0.0.5678");
      useSession.getState().appendMessage("0.0.5678", { from: "0.0.5678", text: "ping" });
    });
    expect(await within(rail).findByText("1")).toHaveClass("unread-badge");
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
    expect(within(list).getByRole("link", { name: "You" })).toBeInTheDocument();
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
    expect(within(list).queryByRole("link", { name: "You" })).not.toBeInTheDocument();
    expect(within(list).queryByRole("link", { name: "0.0.5678" })).not.toBeInTheDocument();
  });

  it("keeps the chat canvas spacious with a closed inspector, encryption pill, and no mic", async () => {
    const user = userEvent.setup();
    renderApp("/chats/0.0.5678", composerRuntime());
    expect(await screen.findByText("Messages are end-to-end encrypted")).toHaveClass(
      "encrypt-pill",
    );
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
    expect(screen.getByPlaceholderText("Beta — unaudited. Don't use for sensitive information.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send message" })).toBeInTheDocument();
  });

  it("keeps malformed and 0x chat URL guards with the inspector closed", async () => {
    const malformed = renderApp("/chats/%E0%A4%A", composerRuntime());
    expect(document.querySelector(".beta")).not.toBeInTheDocument();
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
    renderApp("/settings/devices", runtime);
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

  it("hides the desktop Back arrow and keeps the mobile header tab label at WCAG AA", () => {
    expect(css).toMatch(/\.icon-btn\.thread-back \{[^}]*display:\s*none/);
    expect(css).toMatch(
      /@media \(max-width: 767px\) \{[\s\S]*\.icon-btn\.thread-back \{[^}]*display:\s*inline-flex/,
    );
    expect(css).toMatch(
      /\.mobile-header-tab\[aria-current="page"\],\s*\.mobile-header-tab\.active \{[^}]*color:\s*var\(--ink\)/,
    );
    expect(contrast("#2b1238", "#fff1b0")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#fff3e6", "#2b1238")).toBeGreaterThanOrEqual(4.5);
  });

  it("shows a gold verified check only for Gram-verified DM rows", async () => {
    const runtime = composerRuntime();
    runtime.chat.lookupWallet = async (raw: string) => ({
      accountId: raw,
      found: true,
      tinybars: 1n,
      hbar: "0",
      keyType: "ED25519",
      gramDeviceActive: raw === "0.0.5678",
      inboxTopic: raw === "0.0.5678" ? "0.0.89" : null,
      status:
        raw === "0.0.5678"
          ? `${raw} has an active Gram device.`
          : `${raw} has no active Gram device yet.`,
    });
    useSession.getState().openThread("0.0.5678");
    useSession.getState().openThread("0.0.9999");
    renderApp("/chats/0.0.1234", runtime);

    const list = await screen.findByRole("navigation", { name: "Conversations" });
    const saved = within(list).getByRole("link", { name: "You" });
    expect(saved.querySelector(".verified-mark")).toBeNull();

    const verified = within(list).getByRole("link", { name: "0.0.5678" });
    await waitFor(() => {
      expect(verified.querySelector(".verified-mark.gold")).not.toBeNull();
    });
    const unverified = within(list).getByRole("link", { name: "0.0.9999" });
    expect(unverified.querySelector(".verified-mark")).toBeNull();
  });

  it.each(["active", "inactive", "error"] as const)(
    "shows the same gold check on the You row only for an active self wallet (%s)",
    async (mode) => {
      const runtime = composerRuntime();
      const original = runtime.chat.lookupWallet.bind(runtime.chat);
      const lookedUp: string[] = [];
      runtime.chat.lookupWallet = async (raw: string) => {
        lookedUp.push(raw);
        if (raw === "0.0.1234" && mode === "error") throw new Error("lookup failed");
        const result = await original(raw);
        return {
          ...result,
          accountId: raw,
          gramDeviceActive: raw === "0.0.5678" || (raw === "0.0.1234" && mode === "active"),
        };
      };
      useSession.getState().openThread("0.0.5678");
      renderApp("/chats", runtime);

      const list = await screen.findByRole("navigation", { name: "Conversations" });
      const saved = within(list).getByRole("link", { name: "You" });
      const peer = within(list).getByRole("link", { name: "0.0.5678" });
      await waitFor(() => {
        expect(peer.querySelector(".verified-mark.gold")).not.toBeNull();
        expect(lookedUp).toContain("0.0.1234");
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      if (mode === "active") {
        const check = saved.querySelector(".thread-row-title > b + .verified-mark.gold");
        expect(check).not.toBeNull();
        expect(check?.previousElementSibling).toHaveTextContent("You");
      } else {
        expect(saved.querySelector(".verified-mark")).toBeNull();
      }
    },
  );

  it("shows No matching chats, channels, or wallets when an All search has zero hits", async () => {
    const user = userEvent.setup();
    useSession.getState().openThread("0.0.5678");
    renderApp("/chats/0.0.1234", composerRuntime({ kind: "group" }));
    expect(await screen.findByRole("link", { name: "You" })).toBeInTheDocument();
    await user.type(screen.getByLabelText("Search chats or 0.0.x"), "zzzz");
    expect(await screen.findByText("No matching chats, channels, or wallets.")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "You" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "0.0.5678" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Crew" })).not.toBeInTheDocument();
  });

  it("overlays the inspector below 1100px so the thread pane stays comfortable", () => {
    expect(css).toMatch(
      /@media \(min-width: 768px\) and \(max-width: 1099px\) \{[\s\S]*\.split-shell\.with-inspector \{\s*grid-template-columns:\s*var\(--rail-width\) var\(--list-width\) minmax\(0, 1fr\)/,
    );
    expect(css).toMatch(
      /@media \(min-width: 768px\) and \(max-width: 1099px\) \{[\s\S]*\.split-shell\.with-inspector \.inspector-card \{[^}]*position:\s*fixed/,
    );
  });

  it("locks the desktop split to Gram brand tokens and 100dvh overflow", () => {
    expect(tokens).toMatch(/--backdrop:\s*light-dark\(#fff4cc,\s*#190820\)/i);
    expect(tokens).toMatch(/--panel:\s*light-dark\(#ffffff,\s*#2b1238\)/i);
    expect(tokens).toMatch(/--elevated:\s*light-dark\(#ffffff,\s*#3c1d4d\)/i);
    expect(tokens).toMatch(/--cta:\s*light-dark\(#2b1238,\s*#ffd02e\)/i);
    expect(tokens).toMatch(/--gold:\s*#ffd02e/);
    expect(css).toMatch(/Gabarito/);
    expect(css).toMatch(/Figtree/);
    expect(css).toMatch(/outline:\s*3px solid var\(--cta\)/);
    expect(css).toMatch(/prefers-reduced-motion:\s*reduce/);
    expect(css).toMatch(/--rail-width:\s*58px|--rail-width/);
    expect(css).toMatch(/grid-template-columns:\s*var\(--rail-width\) var\(--list-width\)/);
  });
});
