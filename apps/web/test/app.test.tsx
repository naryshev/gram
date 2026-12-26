import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createDemoRuntime } from "../src/adapters/runtime.js";
import { BETA_BANNER_COPY } from "../src/components/BetaBanner.js";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";
import { useSession } from "../src/state/session.js";

function renderApp(path = "/") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <App runtime={createDemoRuntime()} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("Gram web shell", () => {
  beforeEach(() => {
    useSession.getState().reset();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("shows the Beta banner on every main route", () => {
    renderApp("/settings");
    expect(screen.getByRole("status")).toHaveTextContent(BETA_BANNER_COPY);
  });

  it("toggles light and dark theme via data-theme", async () => {
    const user = userEvent.setup();
    renderApp("/");
    const toggle = screen.getByRole("button", { name: /switch to dark theme/i });
    await user.click(toggle);
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    await user.click(screen.getByRole("button", { name: /switch to light theme/i }));
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
  });

  it("enters demo mode through the wallet adapter and loads profile metadata by default", async () => {
    const user = userEvent.setup();
    renderApp("/connect");
    await user.click(screen.getByRole("button", { name: /try demo mode/i }));
    await waitFor(() => {
      expect(screen.getByLabelText("Hedera account ID")).toBeInTheDocument();
    });
    expect(await screen.findByText("maya.hbar")).toBeInTheDocument();
    expect(screen.getByText("Verified account 0.0.99120481")).toBeInTheDocument();
    expect(screen.getByText(/HashPack profile · display only/)).toBeInTheDocument();
  });

  it("rejects a 0x address in the new-chat field", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(
      {
        accountId: "0.0.99120481",
        network: "mainnet",
        walletName: "Demo wallet",
        async signMessage() {
          return { signatureMapB64url: "abc" };
        },
        async disconnect() {},
      },
      true,
    );
    renderApp("/chats");
    await user.type(screen.getByLabelText("Hedera account ID"), "0x52908400098527886E0F7030069857D2E4169EE7");
    await user.click(screen.getByRole("button", { name: /open chat/i }));
    expect(screen.getByRole("alert")).toHaveTextContent(EVM_ACCOUNT_MESSAGE);
  });

  it("shows a Kabila display name beside the peer 0.0.x ID", async () => {
    const user = userEvent.setup();
    renderApp("/connect");
    await user.click(screen.getByRole("button", { name: /try demo mode/i }));
    await waitFor(() => {
      expect(screen.getByLabelText("Hedera account ID")).toBeInTheDocument();
    });
    await user.type(screen.getByLabelText("Hedera account ID"), "0.0.99347715");
    await user.click(screen.getByRole("button", { name: /open chat/i }));
    expect(await screen.findByText("Theo")).toBeInTheDocument();
    expect(screen.getByText("Verified account 0.0.99347715")).toBeInTheDocument();
    expect(screen.getByText(/Kabila profile · display only/)).toBeInTheDocument();
  });

  it("falls back to the account ID when a peer has no wallet profile", async () => {
    const user = userEvent.setup();
    renderApp("/connect");
    await user.click(screen.getByRole("button", { name: /try demo mode/i }));
    await waitFor(() => {
      expect(screen.getByLabelText("Hedera account ID")).toBeInTheDocument();
    });
    await user.type(screen.getByLabelText("Hedera account ID"), "0.0.42");
    await user.click(screen.getByRole("button", { name: /open chat/i }));
    expect(await screen.findByText("Verified account 0.0.42")).toBeInTheDocument();
    expect(screen.getAllByText("0.0.42").length).toBeGreaterThan(0);
    expect(screen.getByText(/No wallet profile · showing account ID/)).toBeInTheDocument();
  });

  it("surfaces a live-wallet adapter error until Chain lands", async () => {
    const user = userEvent.setup();
    renderApp("/connect");
    await user.click(screen.getByRole("button", { name: "HashPack" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Chain's ledger package/);
  });
});
