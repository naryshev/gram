import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";

function renderApp(path: string, runtime = composerRuntime()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <App runtime={runtime} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("wallet discovery and Friends", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("lands in Saved Notes for the connected wallet", async () => {
    renderApp("/chats");
    expect((await screen.findAllByText("Saved Notes · You")).length).toBeGreaterThan(0);
  });

  it("rejects a 0x lookup and shows a gold verified check for an on-Gram 0.0.x wallet", async () => {
    const user = userEvent.setup();
    renderApp("/network");
    await user.type(
      screen.getByLabelText("Search wallets"),
      "0x52908400098527886E0F7030069857D2E4169EE7",
    );
    await user.click(screen.getByRole("button", { name: /search/i }));
    expect(screen.getByRole("alert")).toHaveTextContent(EVM_ACCOUNT_MESSAGE);

    await user.clear(screen.getByLabelText("Search wallets"));
    await user.type(screen.getByLabelText("Search wallets"), "0.0.5678");
    await user.click(screen.getByRole("button", { name: /search/i }));
    expect(await screen.findByText("0.0.5678 has an active Gram device.")).toBeInTheDocument();
    expect(screen.getByLabelText("Wallet 0.0.5678")).toBeInTheDocument();
    expect(
      screen.getByLabelText("Wallet 0.0.5678").querySelector(".verified-mark.gold"),
    ).not.toBeNull();
    expect(screen.queryByText("Verified account 0.0.5678")).not.toBeInTheDocument();
  });

  it("toggles a Friend in one click and launches a DM", async () => {
    const user = userEvent.setup();
    const openPeer = vi.fn(async (peer: string) => ({
      topicId: "0.0.8001",
      status: `Opened a mainnet thread with ${peer}.`,
    }));
    const runtime = composerRuntime();
    runtime.chat.openPeer = openPeer;
    runtime.chat.lookupWallet = async (raw: string) => ({
      accountId: raw,
      found: true,
      tinybars: 1n,
      hbar: "0",
      keyType: "ED25519",
      gramDeviceActive: true,
      inboxTopic: "0.0.89",
      status: `${raw} has an active Gram device.`,
    });
    renderApp("/network", runtime);
    await user.type(screen.getByLabelText("Search wallets"), "0.0.5678");
    await user.click(screen.getByRole("button", { name: /search/i }));
    expect(screen.queryByLabelText("Friend nickname for 0.0.5678")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Friend note for 0.0.5678")).not.toBeInTheDocument();
    const card = await screen.findByLabelText("Wallet 0.0.5678");
    await user.click(within(card).getByRole("button", { name: "Add 0.0.5678 as friend" }));
    expect(
      within(card).getByRole("button", { name: "Remove 0.0.5678 from friends" }),
    ).toHaveAttribute("aria-pressed", "true");
    await user.click(within(card).getByRole("button", { name: /^message$/i }));
    expect(openPeer).toHaveBeenCalledWith("0.0.5678");
  });
});
