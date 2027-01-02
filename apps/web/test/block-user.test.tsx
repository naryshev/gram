import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { useSession } from "../src/state/session.js";
import { writeStoredTokens } from "../src/lib/api-session.js";
import { blockedAccountsFor, resetBlocks } from "../src/lib/blocks-store.js";
import { groupBlockedRuns } from "../src/components/Blocks.js";
import { setPendingDmsAccount, setServerPendingDmsSnapshot } from "../src/lib/pending-dms-store.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

const SELF = "0.0.1234";
const OTHER = "0.0.9999";
const PEER = "0.0.5678";
const FRIEND = "0.0.4321";

interface Server {
  enabled: boolean;
  blocks: Record<string, string[]>;
  calls: Array<{ method: string; path: string; auth: string | null }>;
}
let server: Server;
let holdOther: Promise<void> | null = null;
let capsMode: "ok" | "fail" | "missing" = "ok";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function signIn(account: string) {
  writeStoredTokens(account, { access: `access-${account}`, refresh: `refresh-${account}` });
  useSession.getState().setSession(createMemorySession({ accountId: account }));
}

beforeEach(() => {
  capsMode = "ok";
  server = { enabled: true, blocks: { [SELF]: [PEER], [OTHER]: [] }, calls: [] };
  sessionStorage.clear();
  localStorage.clear();
  signIn(SELF);
  useSession.setState({
    threads: {
      [PEER]: [
        { from: PEER, text: "blocked dm text", id: "d1" },
        { from: SELF, text: "my reply", id: "d2" },
      ],
      [FRIEND]: [{ from: FRIEND, text: "friend dm text", id: "f1" }],
      "group:group-1": [
        { from: FRIEND, text: "group hello", id: "g1" },
        { from: PEER, text: "blocked group one", id: "g2" },
        { from: PEER, text: "blocked group two", id: "g3" },
        { from: FRIEND, text: "group after", id: "g4" },
      ],
    },
    groups: [
      { id: "group-1", name: "Crew", topicId: "0.0.8002", owner: SELF, members: [SELF, PEER, FRIEND], kind: "group" },
    ],
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "https://gram.test");
      const method = init?.method ?? "GET";
      const auth = new Headers(init?.headers).get("authorization");
      server.calls.push({ method, path: url.pathname, auth });
      const p = url.pathname;
      if (p === "/v1/capabilities") {
        if (capsMode === "fail") return json({ error: { code: "INTERNAL" } }, 503);
        if (capsMode === "missing") return json({});
        return json({ userBlocks: server.enabled });
      }
      const account = auth?.startsWith("Bearer access-") ? auth.slice("Bearer access-".length) : "";
      if (p === "/v1/me/blocks" && account === OTHER && holdOther) await holdOther;
      if (p === "/v1/me/blocks") return json({ blocks: (server.blocks[account] ?? []).map((a) => ({ account: a })), nextCursor: null });
      const one = /^\/v1\/me\/blocks\/(0\.0\.(?:0|[1-9][0-9]*))$/.exec(p);
      if (one && method === "PUT") {
        server.blocks[account] = [...new Set([...(server.blocks[account] ?? []), one[1]!])];
        return json({ account: one[1] });
      }
      if (one && method === "DELETE") {
        server.blocks[account] = (server.blocks[account] ?? []).filter((a) => a !== one[1]);
        return new Response(null, { status: 204 });
      }
      return json({}, 404);
    }),
  );
});

afterEach(() => {
  resetBlocks();
  vi.unstubAllGlobals();
});

function runtime() {
  const rt = composerRuntime();
  rt.apiUrl = "https://gram.test";
  return rt;
}

async function blocksLoaded(account = SELF) {
  await waitFor(() => expect(blockedAccountsFor(account).size + (server.blocks[account]?.length ?? 0)).toBeGreaterThanOrEqual(0));
  await waitFor(() => expect(server.calls.some((c) => c.path === "/v1/me/blocks")).toBe(true));
  await waitFor(() => expect([...blockedAccountsFor(account)].sort().join()).toBe([...(server.blocks[account] ?? [])].sort().join()));
}

describe("block user", () => {
  it("drops a blocked DM from the unread total", async () => {
    useSession.setState({ threadPrefs: { [PEER]: { markedUnread: true }, [FRIEND]: { markedUnread: true } }, groups: [] });
    useSession.setState({ threads: { ...useSession.getState().threads, "group:group-1": [] } });
    renderApp("/settings/privacy", runtime());
    await blocksLoaded();
    await waitFor(() => {
      const badges = [...document.querySelectorAll(".rail-unread, .mobile-tabbar-unread")].map((b) => b.textContent);
      expect(badges.length).toBeGreaterThan(0);
      expect(badges.every((b) => b === "1")).toBe(true);
    });
  });

  it("hides incoming requests from blocked accounts in the Requests list", async () => {
    const user = userEvent.setup();
    const req = (id: string, from: string) => ({
      id,
      fromAccount: from,
      toAccount: SELF,
      introMessage: `intro ${id}`,
      status: "pending",
      conversationId: null,
      createdAt: "2026-12-31T00:00:00Z",
      updatedAt: "2026-12-31T00:00:00Z",
    });
    useSession.setState({ friendRequests: { incoming: [req("r1", PEER), req("r2", FRIEND)], outgoing: [], friends: [] } as never });
    renderApp("/chats", runtime());
    await blocksLoaded();
    const tab = document.querySelector<HTMLElement>("button.filter-pill");
    await user.click([...document.querySelectorAll<HTMLElement>("button.filter-pill")].find((b) => b.textContent?.startsWith("Requests"))!);
    void tab;
    expect(await screen.findByText(FRIEND, { exact: false })).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(`intro r1`))).toBeNull();
    expect(screen.queryByText(PEER)).toBeNull();
  });

  it("hides a blocked DM from the chat list and the thread, and suppresses its notifications", async () => {
    renderApp(`/chats/${PEER}`, runtime());
    await blocksLoaded();
    expect(await screen.findByTestId("blocked-dm-notice")).toBeInTheDocument();
    expect(screen.queryByText("blocked dm text")).toBeNull();
    expect(screen.queryByText("my reply")).toBeNull();
    expect(document.querySelector(".composer")).toBeNull();
    const sidebar = document.querySelector(".conversation-sidebar, aside") ?? document.body;
    expect(within(sidebar as HTMLElement).queryByText("blocked dm text")).toBeNull();
    expect(screen.getAllByText("friend dm text").length).toBeGreaterThan(0);
  });

  it("suppresses notifications and unread badges from blocked accounts", async () => {
    const user = userEvent.setup();
    const req = (id: string, from: string) => ({
      id,
      fromAccount: from,
      toAccount: SELF,
      introMessage: `intro ${id}`,
      status: "pending",
      conversationId: null,
      createdAt: "2026-12-31T00:00:00Z",
      updatedAt: "2026-12-31T00:00:00Z",
    });
    useSession.setState({
      friendRequests: { incoming: [req("r1", PEER), req("r2", FRIEND)], outgoing: [], friends: [] } as never,
      threads: {
        ...useSession.getState().threads,
        [PEER]: [{ from: PEER, text: "pay", id: "p1", amount: "5", paymentStatus: "confirmed" } as never],
        [FRIEND]: [{ from: FRIEND, text: "pay", id: "p2", amount: "7", paymentStatus: "confirmed" } as never],
      },
    });
    renderApp("/chats", runtime());
    await blocksLoaded();
    await user.click(screen.getByRole("button", { name: /Notifications/ }));
    const list = await screen.findByRole("list", { name: "Notifications list" });
    expect(within(list).getByText(/7 HBAR from/)).toBeInTheDocument();
    expect(within(list).getByText(/intro r2/)).toBeInTheDocument();
    expect(within(list).queryByText(/5 HBAR from/)).toBeNull();
    expect(within(list).queryByText(/intro r1/)).toBeNull();
  });

  it("hides a blocked member's group messages behind a collapsed Blocked user row", async () => {
    const user = userEvent.setup();
    renderApp("/groups/group-1", runtime());
    await blocksLoaded();
    expect(await screen.findByText("group hello")).toBeInTheDocument();
    const run = await screen.findByTestId("blocked-run");
    expect(within(run).getByRole("button", { name: "Blocked user · 2 messages" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("blocked group one")).toBeNull();
    expect(screen.queryByText("blocked group two")).toBeNull();
    await user.click(within(run).getByRole("button"));
    expect(screen.getByText("blocked group one")).toBeInTheDocument();
  });

  it("unblocking from the thread header restores the DM", async () => {
    const user = userEvent.setup();
    renderApp(`/chats/${PEER}`, runtime());
    await blocksLoaded();
    await screen.findByTestId("blocked-dm-notice");
    await user.click(screen.getAllByRole("button", { name: "Unblock" })[0]!);
    await waitFor(() => expect(server.calls.some((c) => c.method === "DELETE" && c.path === `/v1/me/blocks/${PEER}`)).toBe(true));
    expect(await screen.findByText("blocked dm text")).toBeInTheDocument();
    expect(screen.queryByTestId("blocked-dm-notice")).toBeNull();
  });

  it("blocks from the thread header with PUT", async () => {
    const user = userEvent.setup();
    server.blocks[SELF] = [];
    renderApp(`/chats/${PEER}`, runtime());
    await blocksLoaded();
    expect(await screen.findByText("blocked dm text")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Block" }));
    await waitFor(() => expect(server.calls.some((c) => c.method === "PUT" && c.path === `/v1/me/blocks/${PEER}`)).toBe(true));
    expect(await screen.findByTestId("blocked-dm-notice")).toBeInTheDocument();
  });

  it("lists blocked accounts in Settings and unblocks there", async () => {
    const user = userEvent.setup();
    renderApp("/settings/privacy", runtime());
    const section = await screen.findByTestId("blocked-accounts");
    expect(within(section).getByText(PEER)).toBeInTheDocument();
    await user.click(within(section).getByRole("button", { name: "Unblock" }));
    await waitFor(() => expect(within(screen.getByTestId("blocked-accounts")).queryByText(PEER)).toBeNull());
  });

  it("scopes blocks to the signed-in account", async () => {
    renderApp(`/chats/${PEER}`, runtime());
    await blocksLoaded();
    await screen.findByTestId("blocked-dm-notice");
    let release = () => {};
    holdOther = new Promise<void>((r) => (release = r));
    signIn(OTHER);
    await new Promise((r) => setTimeout(r, 100));
    expect(screen.queryByTestId("blocked-dm-notice")).toBeNull();
    expect(blockedAccountsFor(SELF).size).toBe(0);
    release();
    holdOther = null;
    await waitFor(() => expect(server.calls.some((c) => c.path === "/v1/me/blocks" && c.auth === `Bearer access-${OTHER}`)).toBe(true));
    await waitFor(() => expect(screen.queryByTestId("blocked-dm-notice")).toBeNull());
    expect(blockedAccountsFor(SELF).size).toBe(0);
  });

  it("hides block UI and does not load blocks when the capability is off", async () => {
    server.enabled = false;
    renderApp(`/chats/${PEER}`, runtime());
    expect(await screen.findByText("blocked dm text")).toBeInTheDocument();
    await waitFor(() => expect(server.calls.some((c) => c.path === "/v1/capabilities")).toBe(true));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("button", { name: "Block" })).toBeNull();
    expect(server.calls.some((c) => c.path === "/v1/me/blocks")).toBe(false);
  });

  it("keeps blocked content hidden when the capabilities request fails or omits the flag", async () => {
    renderApp(`/chats/${PEER}`, runtime());
    await blocksLoaded();
    await screen.findByTestId("blocked-dm-notice");
    const capsCalls = () => server.calls.filter((c) => c.path === "/v1/capabilities").length;
    for (const mode of ["fail", "missing"] as const) {
      capsMode = mode;
      const before = capsCalls();
      window.dispatchEvent(new Event("focus"));
      await waitFor(() => expect(capsCalls()).toBeGreaterThan(before));
      await new Promise((r) => setTimeout(r, 50));
      expect(screen.getByTestId("blocked-dm-notice")).toBeInTheDocument();
      expect(screen.queryByText("blocked dm text")).toBeNull();
      expect([...blockedAccountsFor(SELF)]).toEqual([PEER]);
    }
    capsMode = "ok";
    server.enabled = false;
    window.dispatchEvent(new Event("focus"));
    expect(await screen.findByText("blocked dm text")).toBeInTheDocument();
  });

  it("uses the persisted block list when the first capabilities load fails", async () => {
    localStorage.setItem(`gram-blocks:${SELF}`, JSON.stringify({ enabled: true, blocked: [PEER] }));
    capsMode = "fail";
    renderApp(`/chats/${PEER}`, runtime());
    expect(await screen.findByTestId("blocked-dm-notice")).toBeInTheDocument();
    expect(screen.queryByText("blocked dm text")).toBeNull();
  });

  it("hides waiting DMs from blocked senders in the sidebar and the thread banner", async () => {
    server.blocks[SELF] = [PEER, "0.0.7777"];
    setPendingDmsAccount(SELF);
    setServerPendingDmsSnapshot(
      SELF,
      [],
      [
        { sender: PEER, count: 3, firstAt: "2026-12-30T11:00:00.000Z" },
        { sender: "0.0.7777", count: 2, firstAt: "2026-12-30T11:00:00.000Z" },
        { sender: "0.0.6666", count: 1, firstAt: "2026-12-30T11:00:00.000Z" },
      ],
    );
    const view = renderApp("/chats", runtime());
    await blocksLoaded();
    const section = await screen.findByTestId("pending-incoming-section");
    expect(within(section).getByText("1 message waiting from 0.0.6666")).toBeInTheDocument();
    expect(within(section).queryByText(/waiting from 0\.0\.7777/)).toBeNull();
    expect(within(section).queryByText(/waiting from 0\.0\.5678/)).toBeNull();
    view.unmount();
    renderApp(`/chats/${PEER}`, runtime());
    await screen.findByTestId("blocked-dm-notice");
    expect(screen.queryByTestId("incoming-pending-banner")).toBeNull();
  });

  it("does not list blocked chats or blocked senders' snippets in search", async () => {
    const user = userEvent.setup();
    useSession.setState({
      threads: {
        ...useSession.getState().threads,
        [PEER]: [{ from: PEER, text: "needle blocked dm", id: "d1" }],
        [FRIEND]: [{ from: FRIEND, text: "needle friend dm", id: "f1" }],
        "group:group-1": [
          { from: FRIEND, text: "needle group friend", id: "g1" },
          { from: PEER, text: "needle group blocked", id: "g2" },
        ],
      },
    });
    renderApp("/chats", runtime());
    await blocksLoaded();
    await user.type(await screen.findByLabelText("Search chats or 0.0.x"), "needle");
    expect((await screen.findAllByText("needle friend dm")).length).toBeGreaterThan(0);
    expect(screen.getAllByText("needle group friend").length).toBeGreaterThan(0);
    expect(screen.queryByText("needle blocked dm")).toBeNull();
    expect(screen.queryByText("needle group blocked")).toBeNull();
  });

  it("never collapses system notices from a blocked member", async () => {
    useSession.setState({
      threads: {
        ...useSession.getState().threads,
        "group:group-1": [
          { from: PEER, text: "blocked group one", id: "g2" },
          {
            from: PEER,
            text: "",
            id: "g5",
            systemEvent: { kind: "rename", actor: PEER, text: "0.0.5678 renamed the group to Claim prize" },
          } as never,
          { from: PEER, text: "blocked group two", id: "g3" },
        ],
      },
    });
    renderApp("/groups/group-1", runtime());
    await blocksLoaded();
    expect(await screen.findByText("0.0.5678 renamed the group to Claim prize")).toBeInTheDocument();
    expect(screen.getAllByTestId("blocked-run")).toHaveLength(2);
  });

  it("says blocking hides accounts on this device only", async () => {
    renderApp("/settings/privacy", runtime());
    const section = await screen.findByTestId("blocked-accounts");
    expect(within(section).getByText(/hidden on this device only/)).toBeInTheDocument();
    expect(within(section).queryByText(/can't message you/)).toBeNull();
  });

  it("groups consecutive blocked senders and never hides own messages", () => {
    const msgs = [
      { from: PEER, text: "a" },
      { from: PEER, text: "b" },
      { from: SELF, text: "c" },
      { from: FRIEND, text: "d" },
    ];
    const items = groupBlockedRuns(msgs, new Set([PEER, SELF]), SELF);
    expect(items.map((i) => i.kind)).toEqual(["blocked", "message", "message"]);
    expect(items[0]!.kind === "blocked" && items[0]!.items.length).toBe(2);
  });
});
