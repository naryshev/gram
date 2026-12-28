import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";
import {
  EMPTY_SMART_SEARCH,
  effectiveSearchQuery,
  resolveSearchQuery,
  smartSearchOnBlur,
  smartSearchOnChange,
  smartSearchOnFocus,
} from "../src/lib/smart-search.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

const rootDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const appCss = readFileSync(join(rootDir, "src/styles/app.css"), "utf8");

const maya = {
  account: "0.0.5678",
  onGram: true,
  handle: "maya.hbar",
  avatarUrl: null,
  hbarBalanceTinybar: "250000000",
  nftTokenIds: [],
  lastActiveAt: null,
  indexedAt: "2026-12-27T00:00:01Z",
};

function runtime() {
  const rt = composerRuntime({ kind: "group" });
  rt.apiUrl = "https://gram.test";
  rt.chat.lookupWallet = async (raw: string) => ({
    accountId: raw,
    found: raw.startsWith("0.0."),
    tinybars: 250_000_000n,
    hbar: "2.5",
    keyType: "ED25519",
    gramDeviceActive: raw === "0.0.5678",
    inboxTopic: "0.0.89",
    status: `${raw} lookup`,
  });
  return rt;
}

function directoryFetch() {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "https://gram.test");
    if (url.pathname.startsWith("/v1/explore/wallets/")) return Response.json({ wallet: maya });
    if (url.pathname === "/v1/explore/wallets") {
      return Response.json({ items: [maya], nextCursor: null });
    }
    return new Response("null", { status: 404 });
  });
}

function exploreCalls(fetchImpl: ReturnType<typeof directoryFetch>) {
  return fetchImpl.mock.calls.filter(([input]) => String(input).includes("/v1/explore/"));
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("smart 0.0. prefix helper", () => {
  it("prefills 0.0. on focus of an empty box and clears the untouched prefix on blur", () => {
    const focused = smartSearchOnFocus(EMPTY_SMART_SEARCH);
    expect(focused).toEqual({ value: "0.0.", autoPrefix: true });
    expect(resolveSearchQuery(focused)).toBe("");
    expect(smartSearchOnBlur(focused)).toEqual(EMPTY_SMART_SEARCH);
    const typed = { value: "maya", autoPrefix: false };
    expect(smartSearchOnFocus(typed)).toBe(typed);
  });

  it("keeps a deliberately typed 0.0. as a partial account query", () => {
    let s = smartSearchOnFocus(EMPTY_SMART_SEARCH);
    for (const ch of "0.0.") s = smartSearchOnChange(s, s.value + ch);
    expect(s).toEqual({ value: "0.0.", autoPrefix: false });
    expect(resolveSearchQuery(s)).toBe("0.0.");
    expect(smartSearchOnBlur(s).value).toBe("0.0.");
  });

  it("turns typed digits into a 0.0.x account", () => {
    let s = smartSearchOnFocus(EMPTY_SMART_SEARCH);
    for (const ch of "9690555") s = smartSearchOnChange(s, s.value + ch);
    expect(s.value).toBe("0.0.9690555");
    // Digits typed into an empty box without the focus prefill also get the prefix.
    expect(smartSearchOnChange(EMPTY_SMART_SEARCH, "9").value).toBe("0.0.9");
  });

  it.each([
    ["w", "w"],
    ["wunno", "wunno"],
    ["@alice", "@alice"],
    ["0x123", "0x123"],
  ])("strips the prefix when non-numeric text %s follows it", (typed, expected) => {
    let s = smartSearchOnFocus(EMPTY_SMART_SEARCH);
    for (const ch of typed) s = smartSearchOnChange(s, s.value + ch);
    expect(s.value).toBe(expected);
  });

  it("normalizes a pasted full account ID after the prefix", () => {
    const focused = smartSearchOnFocus(EMPTY_SMART_SEARCH);
    expect(smartSearchOnChange(focused, "0.0.0.0.9690555").value).toBe("0.0.9690555");
    expect(smartSearchOnChange(focused, "0.0. 0.0.1234 ").value).toBe("0.0.1234");
    expect(smartSearchOnChange(focused, "0.0.0.0.0.0.42").value).toBe("0.0.42");
    expect(smartSearchOnChange(EMPTY_SMART_SEARCH, " 0.0.1234").value).toBe("0.0.1234");
    expect(smartSearchOnChange(EMPTY_SMART_SEARCH, "0.0.1234").value).toBe("0.0.1234");
  });

  it("clears cleanly when backspacing out of 0.0.", () => {
    const focused = smartSearchOnFocus(EMPTY_SMART_SEARCH);
    for (const fragment of ["0.0", "0.", "0", ""]) {
      expect(smartSearchOnChange(focused, fragment)).toEqual(EMPTY_SMART_SEARCH);
    }
    // Deleting digits back down to the prefix keeps it (it is not a trap).
    expect(smartSearchOnChange({ value: "0.0.9", autoPrefix: false }, "0.0.").value).toBe("0.0.");
  });

  it("effectiveSearchQuery ignores empty and bare 0.0.", () => {
    expect(effectiveSearchQuery("")).toBe("");
    expect(effectiveSearchQuery("   ")).toBe("");
    expect(effectiveSearchQuery("0.0.")).toBe("");
    expect(effectiveSearchQuery(" 0.0. ")).toBe("");
    expect(effectiveSearchQuery(" 0.0.5 ")).toBe("0.0.5");
    expect(effectiveSearchQuery("maya")).toBe("maya");
  });
});

describe("unified search pill in Chats and Wallet discovery", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    useSession.getState().openThread("0.0.5678");
  });

  it("uses the same .search-pill with a borderless inner input in both places", async () => {
    vi.stubGlobal("fetch", directoryFetch());
    renderApp("/chats/0.0.1234", runtime());
    const chats = await screen.findByLabelText("Search chats or 0.0.x");
    expect(chats).toHaveClass("search-pill-input");
    const chatsPill = chats.closest(".search-pill")!;
    expect(chatsPill.querySelector(".search-pill-icon")).not.toBeNull();

    renderApp("/network", runtime());
    const wallets = await screen.findByLabelText("Search wallets");
    expect(wallets).toHaveClass("search-pill-input");
    expect(wallets.closest(".search-pill")!.querySelector(".search-pill-icon")).not.toBeNull();

    const rule = appCss.slice(appCss.indexOf(".search-pill input.search-pill-input"));
    const block = rule.slice(0, rule.indexOf("}"));
    expect(block).toContain("border: none;");
    expect(block).toContain("background: transparent;");
    expect(block).toContain("box-shadow: none;");
    expect(block).toContain(".card .search-pill input.search-pill-input");
    expect(appCss).toMatch(/\.search-pill:focus-within\s*\{/);
    expect(appCss).toMatch(
      /@media \(max-width: 767px\) \{\s*\.search-pill input\.search-pill-input \{\s*font-size: 16px;/,
    );
  });

  it("Chats: focus shows 0.0., bare prefix keeps the list and filters, blur restores placeholder", async () => {
    const user = userEvent.setup();
    const fetchImpl = directoryFetch();
    vi.stubGlobal("fetch", fetchImpl);
    renderApp("/chats/0.0.1234", runtime());
    const input = await screen.findByLabelText("Search chats or 0.0.x");
    await user.click(input);
    expect(input).toHaveValue("0.0.");
    expect(input).toHaveProperty("selectionStart", 4);
    expect(screen.getByRole("group", { name: "Chat filters" })).toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "Conversations" })).toBeInTheDocument();
    await wait(300);
    expect(exploreCalls(fetchImpl)).toHaveLength(0);

    await user.tab();
    expect(input).toHaveValue("");
  });

  it("Chats: digits search the account, letters drop the prefix, × clears", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", directoryFetch());
    renderApp("/chats/0.0.1234", runtime());
    const input = await screen.findByLabelText("Search chats or 0.0.x");
    await user.click(input);
    await user.keyboard("5678");
    expect(input).toHaveValue("0.0.5678");
    expect(await screen.findByRole("region", { name: "WALLETS" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Clear query" }));
    expect(input).toHaveValue("");
    expect(screen.queryByRole("button", { name: "Clear query" })).not.toBeInTheDocument();
    expect(await screen.findByRole("navigation", { name: "Conversations" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Chat filters" })).toBeInTheDocument();

    await user.click(input);
    await user.keyboard("maya");
    expect(input).toHaveValue("maya");
    expect(await screen.findByRole("region", { name: "WALLETS" })).toBeInTheDocument();
  });

  it("Chats: pasting a full ID after the prefix does not duplicate 0.0.", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", directoryFetch());
    renderApp("/chats/0.0.1234", runtime());
    const input = await screen.findByLabelText("Search chats or 0.0.x");
    await user.click(input);
    await user.paste("0.0.5678");
    expect(input).toHaveValue("0.0.5678");
  });

  it("Chats: backspacing out of the prefix clears without trapping", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", directoryFetch());
    renderApp("/chats/0.0.1234", runtime());
    const input = await screen.findByLabelText("Search chats or 0.0.x");
    await user.click(input);
    expect(input).toHaveValue("0.0.");
    await user.keyboard("{Backspace}");
    expect(input).toHaveValue("");
    await user.keyboard("{Backspace}");
    expect(input).toHaveValue("");
  });

  it("Wallet discovery: untouched 0.0. fires no explore request", async () => {
    const user = userEvent.setup();
    const fetchImpl = directoryFetch();
    vi.stubGlobal("fetch", fetchImpl);
    renderApp("/network", runtime());
    const input = await screen.findByLabelText("Search wallets");
    const before = exploreCalls(fetchImpl).length;
    await user.click(input);
    expect(input).toHaveValue("0.0.");
    await wait(320);
    expect(exploreCalls(fetchImpl).length).toBe(before);
    expect(screen.getByText(/Suggestions appear as you type/)).toBeInTheDocument();
    await user.tab();
    expect(input).toHaveValue("");
  });

  it("Wallet discovery: digits, paste, 0x strip, backspace, and × behave", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", directoryFetch());
    renderApp("/network", runtime());
    const input = await screen.findByLabelText("Search wallets");

    await user.click(input);
    await user.keyboard("5678");
    expect(input).toHaveValue("0.0.5678");
    expect(await screen.findByLabelText("Wallet 0.0.5678")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Clear query" }));
    expect(input).toHaveValue("");
    expect(screen.queryByLabelText("Wallet 0.0.5678")).not.toBeInTheDocument();

    await user.click(input);
    await user.paste("0.0.5678");
    expect(input).toHaveValue("0.0.5678");

    await user.clear(input);
    await user.click(input);
    await user.keyboard("0x52908400098527886E0F7030069857D2E4169EE7");
    expect(input).toHaveValue("0x52908400098527886E0F7030069857D2E4169EE7");
    expect(screen.getByRole("alert")).toHaveTextContent(EVM_ACCOUNT_MESSAGE);

    await user.clear(input);
    await user.clear(input);
    await user.type(input, "0.0.");
    expect(input).toHaveValue("0.0.");
    await user.keyboard("{Backspace}");
    expect(input).toHaveValue("");
    const discovery = screen.getByRole("region", { name: "Wallet discovery" });
    expect(within(discovery).queryByRole("button", { name: "Clear query" })).not.toBeInTheDocument();
  });
});
