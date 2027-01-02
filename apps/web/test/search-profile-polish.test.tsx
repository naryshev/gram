import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { sanitizeDisplayName } from "../src/lib/display-name.js";
import { parseExploreQuery } from "../src/lib/explore.js";
import { formatHandle } from "../src/lib/handles.js";
import { viewProfile } from "../src/lib/profile.js";
import { resolveGroupDisplay } from "../src/lib/group-settings.js";
import {
  WALLET_SEARCH_OFFLINE,
  WALLET_SEARCH_RATE_LIMITED,
  WALLET_SEARCH_SIGNED_OUT,
  WALLET_SEARCH_UNAVAILABLE,
  walletSearchErrorMessage,
} from "../src/lib/wallet-search-errors.js";
import { useSession } from "../src/state/session.js";
import { useShell } from "../src/state/shell.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

function stubViewport() {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("max-width: 767px"),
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
const PEER = "0.0.5678";

function wallet(account: string, handle: string | null = null, onGram = true) {
  return {
    account,
    onGram,
    handle,
    avatarUrl: null,
    hbarBalanceTinybar: "100000000",
    nftTokenIds: [],
    lastActiveAt: null,
    indexedAt: "2026-12-27T00:00:01Z",
  };
}

type Mode = { list?: number | "network"; exact?: number | "network"; calls?: string[] };

function stubFetch(mode: Mode = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "https://gram.test");
      mode.calls?.push(url.pathname + url.search);
      if (url.pathname === "/v1/explore/wallets") {
        if (mode.list === "network") throw new TypeError("Failed to fetch");
        if (typeof mode.list === "number") return new Response("{}", { status: mode.list });
        const q = url.searchParams.get("q") ?? "";
        const items = q.startsWith("0.0.1028")
          ? [wallet("0.0.10280", null, false), wallet("0.0.10284152")]
          : [];
        return Response.json({ items, nextCursor: null });
      }
      if (url.pathname.startsWith("/v1/explore/wallets/")) {
        if (mode.exact === "network") throw new TypeError("Failed to fetch");
        if (typeof mode.exact === "number") return new Response("{}", { status: mode.exact });
        const id = decodeURIComponent(url.pathname.split("/").pop() ?? "");
        if (id === PEER) return Response.json({ wallet: wallet(PEER, "maya.hbar") });
        return new Response("null", { status: 404 });
      }
      return new Response("null", { status: 404 });
    }),
  );
}

function runtime(options: { found?: boolean } = {}) {
  const rt = composerRuntime({ kind: "dm" });
  rt.apiUrl = "https://gram.test";
  rt.chat.lookupWallet = async (raw: string) => ({
    accountId: raw,
    found: options.found ?? raw.startsWith("0.0."),
    tinybars: 100n,
    hbar: "0",
    keyType: "ED25519",
    gramDeviceActive: false,
    inboxTopic: null,
    status: "",
  });
  rt.profileProviders = [
    {
      id: "hashpack",
      walletName: "HashPack",
      async getProfile(accountId: string) {
        if (accountId === PEER) {
          return {
            accountId,
            displayName: "maya.hbar",
            avatarUrl: "https://cdn.example/maya.png",
            bio: null,
            sourceWallet: "HashPack",
          };
        }
        return null;
      },
    },
  ];
  return rt;
}

beforeEach(() => {
  useSession.getState().reset();
  useShell.getState().reset?.();
  useSession.getState().setSession(createMemorySession({ accountId: SELF }));
  stubFetch();
});

describe("display name sanitizer", () => {
  it("strips bidi, zero-width, tag and control characters but keeps visible text", () => {
    const hostile =
      "ma\u202Eya\u200B\u200E\u2066\u061C\uFEFF\u00AD\u{E0041}\u0007\u0085.hbar";
    expect(sanitizeDisplayName(hostile)).toBe("maya.hbar");
    expect(sanitizeDisplayName("wunno.\u210f")).toBe("wunno.\u210f");
    expect(sanitizeDisplayName("\u00e9mile \ud83d\ude00")).toBe("\u00e9mile \ud83d\ude00");
  });

  it("cleans wallet display names and handles at render time", () => {
    const view = viewProfile(PEER, {
      accountId: PEER,
      displayName: "\u202Eevil\u200Bmaya",
      avatarUrl: null,
      bio: null,
      sourceWallet: "HashPack",
    });
    expect(view.displayName).toBe("evilmaya");
    const onlyInvisible = viewProfile(PEER, {
      accountId: PEER,
      displayName: "\u200B\u202E",
      avatarUrl: "https://cdn.example/a.png",
      bio: null,
      sourceWallet: "HashPack",
    });
    expect(onlyInvisible.displayName).toBe(PEER);
    expect(formatHandle("a\u2067b.hbar")).toBe("ab.\u0127");
  });
});

describe("group names", () => {
  it("strips spoofing characters from group display names", () => {
    const group = {
      id: "g1",
      name: "Cr\u202Eew\u200B",
      topicId: "0.0.8002",
      owner: SELF,
      members: [SELF, PEER],
      kind: "group" as const,
    };
    expect(resolveGroupDisplay(group as never).name).toBe("Crew");
    expect(
      resolveGroupDisplay(group as never, { name: "\u2066Ops\uFEFF" } as never).name,
    ).toBe("Ops");
  });
});

describe("handle pattern", () => {
  it("accepts HashPack-style .\u210f and .\u0127 names as handles, still rejects 0x", () => {
    expect(parseExploreQuery("wunno.\u210f")).toMatchObject({ ok: true, kind: "handle" });
    expect(parseExploreQuery("wunno.\u0127")).toMatchObject({ ok: true, kind: "handle" });
    expect(parseExploreQuery("maya.hbar")).toMatchObject({ ok: true, kind: "handle" });
    expect(parseExploreQuery("0x1234")).toMatchObject({ ok: false, code: "evm" });
    expect(parseExploreQuery("bad name")).toMatchObject({ ok: false });
  });
});

describe("wallet search error mapping", () => {
  it("maps statuses and network failures to friendly copy", () => {
    expect(walletSearchErrorMessage(new Error("Wallet lookup failed (500)"))).toBe(WALLET_SEARCH_UNAVAILABLE);
    expect(walletSearchErrorMessage(new Error("Wallet directory lookup failed (503)"))).toBe(WALLET_SEARCH_UNAVAILABLE);
    expect(walletSearchErrorMessage(new Error("Wallet lookup failed (429)"))).toBe(WALLET_SEARCH_RATE_LIMITED);
    expect(walletSearchErrorMessage(new Error("Wallet lookup failed (401)"))).toBe(WALLET_SEARCH_SIGNED_OUT);
    expect(walletSearchErrorMessage(new TypeError("Failed to fetch"))).toBe(WALLET_SEARCH_OFFLINE);
    expect(walletSearchErrorMessage(new Error("boom"))).toBe(WALLET_SEARCH_UNAVAILABLE);
    expect(walletSearchErrorMessage("Failed to fetch")).toBe(WALLET_SEARCH_OFFLINE);
  });
});

async function sidebarSearch(text: string) {
  const user = userEvent.setup();
  renderApp("/chats", runtime());
  await user.type(await screen.findByLabelText("Search chats or 0.0.x"), text);
  return user;
}

describe("sidebar search states", () => {
  it.each([
    [500, WALLET_SEARCH_UNAVAILABLE],
    [429, WALLET_SEARCH_RATE_LIMITED],
    [401, WALLET_SEARCH_SIGNED_OUT],
  ])("shows friendly copy and Retry for %s", async (status, copy) => {
    stubFetch({ list: status as number, exact: status as number });
    await sidebarSearch(PEER);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(copy as string);
    expect(alert).not.toHaveTextContent(/failed \(|\(\d{3}\)/i);
    expect(within(alert).getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("shows offline copy, not Failed to fetch, on a network error", async () => {
    stubFetch({ list: "network", exact: "network" });
    await sidebarSearch(PEER);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(WALLET_SEARCH_OFFLINE);
    expect(document.body).not.toHaveTextContent("Failed to fetch");
  });

  it("does not claim no matches when the directory is unavailable (503)", async () => {
    stubFetch({ list: 503, exact: 503 });
    const rt = runtime({ found: false });
    rt.chat.lookupWallet = async (raw: string) => ({
      accountId: raw,
      found: false,
      tinybars: null,
      hbar: null,
      keyType: null,
      gramDeviceActive: false,
      inboxTopic: null,
      status: "",
    });
    const user = userEvent.setup();
    renderApp("/chats", rt);
    await user.type(await screen.findByLabelText("Search chats or 0.0.x"), "0.0.424242");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(WALLET_SEARCH_UNAVAILABLE);
    expect(document.body).not.toHaveTextContent("No matching chats, channels, or wallets.");
  });

  it("does not claim no matches when only the directory list is unavailable (503)", async () => {
    stubFetch({ list: 503, exact: 404 });
    await sidebarSearch("0.0.1028");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(WALLET_SEARCH_UNAVAILABLE);
    expect(document.body).not.toHaveTextContent("No matching chats, channels, or wallets.");
  });

  it("Retry searches again", async () => {
    const mode: Mode = { list: 500, exact: 500 };
    stubFetch(mode);
    const user = await sidebarSearch(PEER);
    await screen.findByRole("alert");
    mode.list = undefined;
    mode.exact = undefined;
    stubFetch(mode);
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("shows a loading state while the wallet search is pending", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        await gate;
        return Response.json({ items: [], nextCursor: null });
      }),
    );
    await sidebarSearch("0.0.1028");
    expect(await screen.findByText("Searching wallets…")).toBeInTheDocument();
    release();
    await waitFor(() => expect(screen.queryByText("Searching wallets…")).toBeNull());
  });
});

async function typeSearch(dialog: HTMLElement, value: string) {
  const input = within(dialog).getByLabelText("Search contacts");
  // Focus first so the pill's "0.0." prefill happens before the value is set.
  await userEvent.setup().click(input);
  await waitFor(() => expect(document.activeElement).toBe(input));
  fireEvent.change(input, { target: { value } });
  await waitFor(() => expect(input).toHaveValue(value));
}

async function openNewChat(found = true) {
  stubViewport();
  const user = userEvent.setup();
  renderApp("/chats", runtime({ found }));
  const selector = ".chat-list-header [aria-label='New chat'], .mobile-new-chat-btn";
  await waitFor(() => expect(document.querySelector(selector)).not.toBeNull());
  await user.click(document.querySelector(selector) as HTMLElement);
  const dialog = await screen.findByRole("dialog", { name: "New chat" });
  return { user, dialog };
}

describe("new chat search", () => {
  it("lists directory prefix matches such as 0.0.10284152 for 0.0.1028", async () => {
    const { user, dialog } = await openNewChat();
    await typeSearch(dialog, "0.0.1028");
    const wallets = await within(dialog).findByRole("group", { name: "Wallets" });
    expect(within(wallets).getAllByText("0.0.10284152")[0]).toBeInTheDocument();
  });

  it("does not list the signed-in wallet among directory matches", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "https://gram.test");
        if (url.pathname === "/v1/explore/wallets") {
          return Response.json({ items: [wallet(SELF), wallet("0.0.10284152")], nextCursor: null });
        }
        return new Response("null", { status: 404 });
      }),
    );
    const { user, dialog } = await openNewChat();
    await user.click(within(dialog).getByLabelText("Search contacts"));
    await user.paste("0.0.1028");
    const wallets = await within(dialog).findByRole("group", { name: "Wallets" });
    expect(within(wallets).getAllByText("0.0.10284152").length).toBeGreaterThan(0);
    expect(within(wallets).queryByText(SELF)).toBeNull();
  });

  it("shows an unknown-account message for an account that does not exist", async () => {
    const { user, dialog } = await openNewChat(false);
    await typeSearch(dialog, "0.0.99999999999");
    expect(
      await within(dialog).findByText("No Hedera account 0.0.99999999999 was found on mainnet."),
    ).toBeInTheDocument();
  });

  it("shows a friendly error with Retry when the lookup fails", async () => {
    stubFetch({ list: 500, exact: 500 });
    const { user, dialog } = await openNewChat(false);
    await typeSearch(dialog, "0.0.424242");
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent(WALLET_SEARCH_UNAVAILABLE);
    expect(within(alert).getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(within(dialog).queryByText(/No Hedera account/)).toBeNull();
  });

  it("rejects 0x addresses with the EVM message", async () => {
    const { user, dialog } = await openNewChat();
    await typeSearch(dialog, "0xabc");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/0\.0\.x/);
  });
});

describe("avatars", () => {
  it("shows the peer profile avatar in the DM chat header", async () => {
    renderApp("/chats/" + PEER, runtime());
    const header = await screen.findByRole("region", { name: "Chat with 0.0.5678" });
    await waitFor(() =>
      expect(header.querySelector('img[src="https://cdn.example/maya.png"]')).not.toBeNull(),
    );
  });
});

describe("avatars in the inspector and balances", () => {
  it("shows member profile avatars in the group member list", async () => {
    const user = userEvent.setup();
    const rt = runtime();
    rt.chat.listGroups = () => [
      {
        id: "group-1",
        name: "Crew",
        topicId: "0.0.8002",
        owner: SELF,
        members: [SELF, PEER],
        kind: "group",
      },
    ] as never;
    renderApp("/groups/group-1", rt);
    await user.click(await screen.findByRole("button", { name: "Conversation details" }));
    const inspector = await screen.findByRole("complementary", { name: "Conversation inspector" });
    const list = within(inspector).getByLabelText("Member list");
    await waitFor(() =>
      expect(list.querySelector('img[src="https://cdn.example/maya.png"]')).not.toBeNull(),
    );
  });

  it("profile card shows loading, then unavailable when Mirror fails", async () => {
    const rt = runtime();
    rt.chat.lookupWallet = async (raw: string) => ({
      accountId: raw,
      found: true,
      tinybars: null,
      hbar: null,
      keyType: "ED25519",
      gramDeviceActive: true,
      inboxTopic: null,
      status: "",
    });
    let reject: (cause: Error) => void = () => undefined;
    rt.mirror.getAccount = (() =>
      new Promise((_resolve, rej) => {
        reject = rej;
      })) as never;
    const user = userEvent.setup();
    renderApp("/chats/" + PEER, rt);
    await user.click(await screen.findByRole("button", { name: /open profile for maya/i }));
    const dialog = await screen.findByRole("dialog", { name: /profile/i });
    expect(within(dialog).getByText("Loading balance…")).toBeInTheDocument();
    reject(new Error("mirror down"));
    expect(await within(dialog).findByText("Balance unavailable")).toBeInTheDocument();
  });

  it("DM header balance shows unavailable instead of a stuck ellipsis when Mirror fails", async () => {
    const rt = runtime();
    rt.mirror.getAccount = (async () => {
      throw new Error("mirror down");
    }) as never;
    renderApp("/chats/" + PEER, rt);
    const pane = await screen.findByRole("region", { name: "Chat with 0.0.5678" });
    await waitFor(() => expect(pane).toHaveTextContent("Balance unavailable"));
  });
});
