import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";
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

describe("condensed Home, Connect, and wallet directory", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("shows only Home and Connect in the primary nav and mobile dock labels", async () => {
    renderApp("/chats/0.0.1234", composerRuntime());
    const nav = await screen.findByRole("navigation", { name: "App" });
    expect(nav.querySelector('[aria-label="Chats"]')).not.toBeNull();
    expect(nav.querySelector('[aria-label="Connect"]')).not.toBeNull();
    expect(nav).not.toHaveTextContent("Servers");
  });

  it("keeps /servers and /i/:code reachable when opened directly", async () => {
    const servers = renderApp("/servers", composerRuntime({ kind: "channel" }));
    expect(await screen.findByRole("heading", { name: /server browser/i })).toBeInTheDocument();
    servers.unmount();

    renderApp("/i/abcdefghijklmnopqrstuv", composerRuntime());
    expect(await screen.findByRole("heading", { name: /invite/i })).toBeInTheDocument();
  });

  it("filters the conversation list with All, Unread, Friends, and Groups pills", async () => {
    const user = userEvent.setup();
    useSession.getState().openThread("0.0.5678");
    useSession.getState().appendMessage("0.0.5678", { from: "0.0.5678", text: "hello" });
    renderApp("/chats/0.0.1234", composerRuntime({ kind: "group" }));

    const list = await screen.findByRole("navigation", { name: "Conversations" });
    expect(within(list).getByRole("link", { name: "You" })).toBeInTheDocument();
    expect(within(list).getByRole("link", { name: "Crew" })).toBeInTheDocument();
    expect(within(list).getByRole("link", { name: "0.0.5678" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Groups" }));
    expect(within(list).getByRole("link", { name: "Crew" })).toBeInTheDocument();
    expect(within(list).queryByRole("link", { name: "You" })).not.toBeInTheDocument();
    expect(within(list).queryByRole("link", { name: "0.0.5678" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Unread" }));
    expect(within(list).getByRole("link", { name: "0.0.5678" })).toBeInTheDocument();
    expect(within(list).queryByRole("link", { name: "Crew" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Friends" }));
    expect(within(list).queryByRole("link", { name: "0.0.5678" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "All" }));
    expect(within(list).getByRole("link", { name: "You" })).toBeInTheDocument();
    expect(within(list).getByRole("link", { name: "Crew" })).toBeInTheDocument();
  });

  it("condenses the wallet directory to search, gold checks, and a Friend toggle", async () => {
    const user = userEvent.setup();
    const runtime = composerRuntime();
    runtime.apiUrl = "https://gram.test";
    runtime.chat.lookupWallet = async (raw: string) => ({
      accountId: raw,
      found: true,
      tinybars: 250_000_000n,
      hbar: "2.5",
      keyType: "ED25519",
      gramDeviceActive: raw === "0.0.5678",
      inboxTopic: raw === "0.0.5678" ? "0.0.89" : null,
      status:
        raw === "0.0.5678"
          ? `${raw} has an active Gram device.`
          : `${raw} has no active Gram device yet.`,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (
          String(input).includes("/v1/explore/wallets") &&
          !String(input).includes("/v1/explore/wallets/")
        ) {
          return Response.json({
            items: [
              {
                account: "0.0.5678",
                onGram: true,
                handle: "kabila-user",
                avatarUrl: null,
                hbarBalanceTinybar: "250000000",
                nftTokenIds: [],
                lastActiveAt: "2026-12-27T00:00:00Z",
                indexedAt: "2026-12-27T00:00:01Z",
              },
              {
                account: "0.0.8888",
                onGram: false,
                handle: null,
                avatarUrl: null,
                hbarBalanceTinybar: "100000000",
                nftTokenIds: [],
                lastActiveAt: null,
                indexedAt: "2026-12-27T00:00:01Z",
              },
            ],
            nextCursor: null,
          });
        }
        return new Response("null", { status: 404 });
      }),
    );

    renderApp("/network", runtime);
    expect(await screen.findByRole("heading", { name: "Wallet discovery" })).toBeInTheDocument();
    expect(screen.getByLabelText("Search wallets")).toHaveAttribute(
      "placeholder",
      "Search wallets by 0.0.x or name.hbar…",
    );
    const directory = screen.getByRole("heading", { name: "Wallet discovery" }).closest("section");
    expect(directory).not.toBeNull();
    expect(within(directory!).queryByRole("button", { name: "All" })).not.toBeInTheDocument();
    expect(within(directory!).queryByRole("button", { name: "On Gram" })).not.toBeInTheDocument();
    expect(within(directory!).queryByRole("button", { name: "Named" })).not.toBeInTheDocument();
    expect(within(directory!).queryByRole("button", { name: "NFT holders" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("NFT collection ID")).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Directory names and pictures stay display-only/),
    ).not.toBeInTheDocument();

    expect(screen.queryByLabelText(/^Wallet 0\.0\./)).not.toBeInTheDocument();
    await user.type(screen.getByLabelText("Search wallets"), "0.0.");
    const verified = await screen.findByLabelText("Wallet 0.0.5678");
    expect(verified).toHaveTextContent("kabila-user");
    expect(verified).toHaveTextContent("2.5 ℏ");
    expect(verified.querySelector(".verified-mark.gold")).not.toBeNull();
    expect(within(verified).getByRole("button", { name: "Message" })).toBeInTheDocument();
    expect(within(verified).queryByLabelText(/Friend nickname/)).not.toBeInTheDocument();
    expect(within(verified).queryByLabelText(/Friend note/)).not.toBeInTheDocument();
    expect(verified).not.toHaveTextContent("Verified account");
    expect(verified).not.toHaveTextContent("No wallet profile");

    const unverified = screen.getByLabelText("Wallet 0.0.8888");
    expect(unverified).toHaveTextContent("0.0.8888");
    expect(unverified.querySelector(".verified-mark.gold")).toBeNull();
    expect(within(unverified).getByRole("button", { name: "Invite" })).toBeInTheDocument();

    const addFriend = within(verified).getByRole("button", { name: "Add kabila-user as friend" });
    expect(addFriend).toHaveAttribute("aria-pressed", "false");
    await user.click(addFriend);
    const removeFriend = within(verified).getByRole("button", {
      name: "Remove kabila-user from friends",
    });
    expect(removeFriend).toHaveAttribute("aria-pressed", "true");
    await user.click(removeFriend);
    expect(
      within(verified).getByRole("button", { name: "Add kabila-user as friend" }),
    ).toHaveAttribute("aria-pressed", "false");

    await user.clear(screen.getByLabelText("Search wallets"));
    await user.type(
      screen.getByLabelText("Search wallets"),
      "0x52908400098527886E0F7030069857D2E4169EE7",
    );
    expect(screen.getByRole("alert")).toHaveTextContent(EVM_ACCOUNT_MESSAGE);
  });

  it("truncates long wallet handles and keeps the gold check from shrinking", () => {
    expect(css).toMatch(/\.wallet-row-handle \{[^}]*min-width:\s*0/);
    expect(css).toMatch(
      /\.wallet-row-handle b \{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/,
    );
    expect(css).toMatch(/\.wallet-row-handle \.verified-mark \{[^}]*flex-shrink:\s*0/);
    expect(css).toMatch(/\.verified-mark\.gold \{[^}]*flex-shrink:\s*0/);
  });

  it("keeps the light-mode gold verified badge at least 3:1 against white cards", () => {
    const ring = tokens.match(
      /--verified-gold-ring:\s*light-dark\((#[0-9a-fA-F]{6}),\s*(#[0-9a-fA-F]{6})\)/,
    );
    const fill = tokens.match(/--verified-gold:\s*(#[0-9a-fA-F]{6})/);
    const tick = tokens.match(/--verified-gold-tick:\s*(#[0-9a-fA-F]{6})/);
    expect(ring?.[1]).toBeTruthy();
    expect(fill?.[1]).toBe("#ffd02e");
    expect(tick?.[1]).toBe("#2b1238");
    expect(contrast(ring![1]!, "#ffffff")).toBeGreaterThanOrEqual(3);
    expect(contrast(tick![1]!, fill![1]!)).toBeGreaterThanOrEqual(3);
    expect(css).toMatch(
      /\.verified-mark\.gold \{[^}]*box-shadow:\s*0 0 0 1\.5px var\(--verified-gold-ring\)/,
    );
  });
});
