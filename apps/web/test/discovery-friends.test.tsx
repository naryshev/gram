import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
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
    expect((await screen.findAllByText("You (0.0.1234)")).length).toBeGreaterThan(0);
    expect(screen.getAllByText("Saved Notes").length).toBeGreaterThan(0);
  });

  it("rejects a 0x lookup and shows an active Gram device badge for 0.0.x", async () => {
    const user = userEvent.setup();
    renderApp("/chats/0.0.1234");
    await user.type(screen.getByLabelText("Hedera account ID"), "0x52908400098527886E0F7030069857D2E4169EE7");
    await user.click(screen.getByRole("button", { name: /look up/i }));
    expect(screen.getByRole("alert")).toHaveTextContent(EVM_ACCOUNT_MESSAGE);

    await user.clear(screen.getByLabelText("Hedera account ID"));
    await user.type(screen.getByLabelText("Hedera account ID"), "0.0.5678");
    await user.click(screen.getByRole("button", { name: /look up/i }));
    expect(await screen.findByText("Active Gram device")).toBeInTheDocument();
  });

  it("bookmarks a Friend, edits the nickname, and launches a DM in one click", async () => {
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
    renderApp("/chats/0.0.1234", runtime);
    await user.type(screen.getByLabelText("Hedera account ID"), "0.0.5678");
    await user.click(screen.getByRole("button", { name: /look up/i }));
    await user.type(await screen.findByLabelText("Friend nickname"), "Kabila pal");
    await user.click(screen.getByRole("button", { name: /bookmark friend/i }));
    expect((await screen.findAllByText("Kabila pal")).length).toBeGreaterThan(0);
    await user.click(screen.getByRole("button", { name: /^message$/i }));
    expect(openPeer).toHaveBeenCalledWith("0.0.5678");
  });
});
