import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createLiveRuntime } from "../src/adapters/runtime.js";
import { BETA_BANNER_COPY } from "../src/components/BetaBanner.js";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";
import { resetBrowserFakeLedgerForTests } from "../src/lib/simulated-ledger.js";
import { useSession } from "../src/state/session.js";

function renderLiveApp(path = "/connect") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <App runtime={createLiveRuntime()} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("simulated connect screen", () => {
  beforeEach(() => {
    resetBrowserFakeLedgerForTests();
    localStorage.clear();
    useSession.getState().reset();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("keeps the live WalletConnect button and adds a simulated local section", () => {
    renderLiveApp();
    expect(screen.getByRole("button", { name: /connect wallet/i })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /connect simulated wallet \(local\)/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /0\.0\.1001/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /0\.0\.1002/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /0\.0\.1003/ })).toBeInTheDocument();
    expect(screen.getByText(BETA_BANNER_COPY)).toBeInTheDocument();
    expect(screen.getByText("mainnet • beta")).toBeInTheDocument();
  });

  it("rejects a 0x address in the simulated account field", async () => {
    const user = userEvent.setup();
    renderLiveApp();
    await user.type(
      screen.getByLabelText("Simulated Hedera account ID"),
      "0x52908400098527886E0F7030069857D2E4169EE7",
    );
    await user.click(screen.getByRole("button", { name: /connect simulated wallet/i }));
    expect(await screen.findByText(EVM_ACCOUNT_MESSAGE)).toBeInTheDocument();
    expect(useSession.getState().session).toBeNull();
  });

  it("connects a preset simulated account, badges the session, and labels payments as simulated", async () => {
    const user = userEvent.setup();
    renderLiveApp();
    await user.click(screen.getByRole("button", { name: "0.0.1001" }));
    expect(
      await screen.findByRole("heading", { name: /new chat by account id/i }, { timeout: 10_000 }),
    ).toBeInTheDocument();
    expect(screen.getByText("simulated • local")).toBeInTheDocument();
    expect(screen.queryByText("mainnet • beta")).not.toBeInTheDocument();
    expect(screen.getAllByText(/simulated local ledger/i).length).toBeGreaterThan(0);
    expect(useSession.getState().session?.accountId).toBe("0.0.1001");

    expect(screen.getByText(/simulated hbar payments/i)).toBeInTheDocument();
  });

  it("clears prior threads when switching simulated accounts", async () => {
    const user = userEvent.setup();
    renderLiveApp();
    await user.click(screen.getByRole("button", { name: "0.0.1001" }));
    expect(
      await screen.findByRole("heading", { name: /new chat by account id/i }, { timeout: 10_000 }),
    ).toBeInTheDocument();
    useSession.getState().openThread("0.0.1002");
    useSession.getState().appendMessage("0.0.1002", { from: "0.0.1002", text: "old thread" });
    await user.click(screen.getByRole("link", { name: /^connect$/i }));
    await user.click(screen.getByRole("button", { name: "0.0.1002" }));
    expect(useSession.getState().session?.accountId).toBe("0.0.1002");
    expect(useSession.getState().threads["0.0.1002"]).toBeUndefined();
  });
});
