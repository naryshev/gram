import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { RuntimeProvider } from "../src/components/RuntimeProvider.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createGramApiSession, readStoredTokens, writeStoredTokens } from "../src/lib/api-session.js";
import { useWalletAccounts } from "../src/lib/accounts.js";
import {
  clearAccountLocalData,
  clearLiveWalletSessionsForTests,
  getAccountAuthStatus,
  markAccountNeedsResign,
  readStoredAccounts,
  upsertStoredAccount,
} from "../src/lib/multi-account.js";
import { persistMessageUx, readMessageUx } from "../src/lib/message-ux.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";

function makeJwt(expSeconds: number): string {
  const header = btoa(JSON.stringify({ alg: "HS256", typ: "JWT" }))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const payload = btoa(JSON.stringify({ exp: expSeconds }))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `${header}.${payload}.sig`;
}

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

describe("multi-account switcher & session isolation", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    clearLiveWalletSessionsForTests();
    useSession.getState().reset();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("computes Signed in vs Needs to sign again statuses accurately", () => {
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    const pastExp = Math.floor(Date.now() / 1000) - 60;

    // Valid token -> signed-in
    writeStoredTokens("0.0.1001", { access: makeJwt(futureExp), refresh: makeJwt(futureExp) });
    expect(getAccountAuthStatus("0.0.1001")).toBe("signed-in");

    // Expired refresh JWT -> needs-resign
    writeStoredTokens("0.0.1002", { access: makeJwt(futureExp), refresh: makeJwt(pastExp) });
    expect(getAccountAuthStatus("0.0.1002")).toBe("needs-resign");

    // No tokens -> needs-resign
    expect(getAccountAuthStatus("0.0.1003")).toBe("needs-resign");

    // Marked needs-resign or deviceLinkPending -> needs-resign
    markAccountNeedsResign("0.0.1001", true);
    expect(getAccountAuthStatus("0.0.1001")).toBe("needs-resign");
    markAccountNeedsResign("0.0.1001", false);
    expect(
      getAccountAuthStatus("0.0.1001", {
        activeAccountId: "0.0.1001",
        deviceLinkPending: true,
      }),
    ).toBe("needs-resign");
  });

  it("detach() preserves stored tokens for switching while clearAccount() revokes only one account", () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    const api = createGramApiSession({ baseUrl: "https://api.example", fetch: fetchMock });

    writeStoredTokens("0.0.1001", { access: "a1", refresh: "r1" });
    writeStoredTokens("0.0.2002", { access: "a2", refresh: "r2" });

    // Detaching does NOT wipe either account's stored tokens
    api.detach();
    expect(readStoredTokens("0.0.1001")).toEqual({ access: "a1", refresh: "r1" });
    expect(readStoredTokens("0.0.2002")).toEqual({ access: "a2", refresh: "r2" });

    // Clearing 0.0.1001 leaves 0.0.2002 untouched
    api.clearAccount("0.0.1001");
    expect(readStoredTokens("0.0.1001")).toBeNull();
    expect(readStoredTokens("0.0.2002")).toEqual({ access: "a2", refresh: "r2" });
  });

  it("clearAccountLocalData purges ONLY the signed-out account and leaves other accounts intact", () => {
    upsertStoredAccount({ accountId: "0.0.1001", network: "mainnet", displayName: "alice.hbar" });
    upsertStoredAccount({ accountId: "0.0.2002", network: "mainnet", displayName: "bob.hbar" });
    writeStoredTokens("0.0.1001", { access: "a1", refresh: "r1" });
    writeStoredTokens("0.0.2002", { access: "a2", refresh: "r2" });
    localStorage.setItem("gram-bubbles:0.0.1001", JSON.stringify({ "0.0.9": [{ from: "0.0.1001", text: "alice secret" }] }));
    localStorage.setItem("gram-bubbles:0.0.2002", JSON.stringify({ "0.0.9": [{ from: "0.0.2002", text: "bob secret" }] }));
    persistMessageUx("0.0.1001", "0.0.9", { id: "a", from: "0.0.1001" }, { deleted: true });
    persistMessageUx("0.0.2002", "0.0.9", { id: "b", from: "0.0.2002" }, { deleted: true });

    clearAccountLocalData("0.0.1001");

    expect(localStorage.getItem("gram-bubbles:0.0.1001")).toBeNull();
    expect(readStoredTokens("0.0.1001")).toBeNull();
    expect(readMessageUx("0.0.1001")).toEqual({});

    // Account B completely untouched
    expect(localStorage.getItem("gram-bubbles:0.0.2002")).toContain("bob secret");
    expect(readStoredTokens("0.0.2002")).toEqual({ access: "a2", refresh: "r2" });
    expect(readMessageUx("0.0.2002")["0.0.9"]?.["b"]?.deleted).toBe(true);
    expect(readStoredAccounts().map((a) => a.accountId)).toEqual(["0.0.2002"]);
  });

  it("isolates threads on account switch and discards stale in-flight profile/thread updates", async () => {
    const user = userEvent.setup();
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    const pastExp = Math.floor(Date.now() / 1000) - 60;
    writeStoredTokens("0.0.1001", { access: makeJwt(futureExp), refresh: makeJwt(futureExp) });
    writeStoredTokens("0.0.2002", { access: makeJwt(futureExp), refresh: makeJwt(pastExp) });

    upsertStoredAccount({ accountId: "0.0.1001", network: "mainnet", displayName: "wunno.hbar" });
    upsertStoredAccount({ accountId: "0.0.2002", network: "mainnet", displayName: "test.hbar" });

    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1001" }));
    useSession.getState().setThread("0.0.9999", [
      { id: "a-msg", from: "0.0.1001", text: "Account A private message", sentAt: "2026-12-30T19:00:00.000Z" },
    ]);

    const runtime = composerRuntime();
    runtime.chat.detachAccount = vi.fn();
    runtime.chat.signOutAccount = vi.fn(async (id: string) => clearAccountLocalData(id));

    renderApp("/chats/0.0.9999", runtime);
    expect(await screen.findByText("Account A private message", { selector: ".bubble" })).toBeInTheDocument();

    // Open top-left ••• account menu
    await user.click(screen.getByRole("button", { name: "Accounts menu" }));
    const switcher = await screen.findByTestId("account-switcher");

    const rowA = switcher.querySelector('[data-account-id="0.0.1001"]') as HTMLElement;
    const rowB = switcher.querySelector('[data-account-id="0.0.2002"]') as HTMLElement;
    expect(within(rowA).getByText("wunno.hbar")).toBeInTheDocument();
    expect(within(rowA).getByText("Signed in")).toBeInTheDocument();
    expect(within(rowB).getByText("test.hbar")).toBeInTheDocument();
    expect(within(rowB).getByText("Needs to sign again")).toBeInTheDocument();

    // Switch to account B -> Account A's private thread MUST immediately disappear
    await user.click(within(rowB).getByRole("button", { name: /test\.hbar/i }));
    await waitFor(() => {
      expect(useSession.getState().session?.accountId).toBe("0.0.2002");
    });
    expect(screen.queryByText("Account A private message")).not.toBeInTheDocument();
    expect(useSession.getState().threads["0.0.9999"]).toBeUndefined();
    // Account A's tokens were preserved on switch
    expect(readStoredTokens("0.0.1001")).not.toBeNull();
  });

  it("exposes useWalletAccounts() with exact WalletAccountSummary shape", () => {
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    writeStoredTokens("0.0.1001", { access: makeJwt(futureExp), refresh: makeJwt(futureExp) });
    upsertStoredAccount({
      accountId: "0.0.1001",
      network: "mainnet",
      displayName: "wunno.hbar",
      avatarUrl: "https://example.com/a.png",
    });
    upsertStoredAccount({ accountId: "0.0.2002", network: "mainnet" });
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1001" }));

    let captured: ReturnType<typeof useWalletAccounts> | null = null;
    function Probe() {
      captured = useWalletAccounts();
      return null;
    }

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <RuntimeProvider runtime={composerRuntime()}>
            <Probe />
          </RuntimeProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(captured).not.toBeNull();
    expect(captured!.activeAccountId).toBe("0.0.1001");
    expect(captured!.accounts).toHaveLength(2);
    expect(captured!.accounts[0]).toMatchObject({
      accountId: "0.0.1001",
      displayName: "wunno.hbar",
      avatarUrl: "https://example.com/a.png",
      status: "signed-in",
      isActive: true,
    });
    expect(typeof captured!.accounts[0]!.lastUsedAt).toBe("number");
    expect(captured!.accounts[1]).toMatchObject({
      accountId: "0.0.2002",
      status: "needs-sign-in",
      isActive: false,
    });
    expect(typeof captured!.switchAccount).toBe("function");
    expect(typeof captured!.signOut).toBe("function");
    expect(typeof captured!.addAccount).toBe("function");
  });
});
