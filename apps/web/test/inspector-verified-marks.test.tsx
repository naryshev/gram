import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { useSession } from "../src/state/session.js";
import { useShell } from "../src/state/shell.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

type Lookup = "active" | "inactive" | "missing" | "error" | "pending";

function runtimeFor(kind: "dm" | "group", lookup: Lookup, active: string[] = ["0.0.5678"]) {
  const runtime = composerRuntime({ kind });
  runtime.apiUrl = "https://gram.test";
  runtime.chat.lookupWallet = async (raw: string) => {
    if (lookup === "pending") await new Promise(() => undefined);
    if (lookup === "error") throw new Error("Mirror account lookup failed (503)");
    const found = lookup !== "missing";
    if (lookup === "missing") {
      // A stale or inconsistent directory answer must not verify a missing account.
      return {
        accountId: raw, found: false, tinybars: null, hbar: null, keyType: null,
        gramDeviceActive: true, inboxTopic: null, status: raw + " missing",
      };
    }
    return {
      accountId: raw,
      found,
      tinybars: found ? 1n : null,
      hbar: found ? "0" : null,
      keyType: found ? "ED25519" : null,
      gramDeviceActive: found && active.includes(raw),
      inboxTopic: null,
      status: raw + " lookup",
    };
  };
  return runtime;
}

async function openInspector(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Conversation details" }));
  return screen.findByRole("complementary", { name: "Conversation inspector" });
}

function memberRow(inspector: HTMLElement, accountId: string): HTMLElement {
  const row = [...inspector.querySelectorAll<HTMLElement>(".member-row")].find((item) =>
    item.textContent?.includes(accountId),
  );
  if (!row) throw new Error("no member row for " + accountId);
  return row;
}

function deferredLookupRuntime() {
  const runtime = composerRuntime({ kind: "dm" });
  runtime.apiUrl = "https://gram.test";
  const pending = new Map<string, (active: boolean) => void>();
  const calls = new Map<string, Array<(active: boolean) => void>>();
  runtime.chat.lookupWallet = (raw: string) =>
    new Promise((resolve) => {
      const settle = (active: boolean) =>
        resolve({
          accountId: raw, found: true, tinybars: 1n, hbar: "0", keyType: "ED25519",
          gramDeviceActive: active, inboxTopic: null, status: raw + " lookup",
        });
      pending.set(raw, settle);
      calls.set(raw, [...(calls.get(raw) ?? []), settle]);
    });
  return { runtime, pending, calls };
}

describe("inspector verified marks follow the Gram device binding", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 404 })));
  });

  it("shows a gold check only on group members with an active Gram device", async () => {
    const user = userEvent.setup();
    renderApp("/groups/group-1", runtimeFor("group", "active", ["0.0.5678"]));
    const inspector = await openInspector(user);
    await waitFor(() =>
      expect(memberRow(inspector, "0.0.5678").querySelectorAll(".verified-mark")).toHaveLength(1),
    );
    const verified = memberRow(inspector, "0.0.5678").querySelector(".verified-mark");
    expect(verified).toHaveClass("gold");
    expect(memberRow(inspector, "0.0.1234").querySelectorAll(".verified-mark")).toHaveLength(0);
  });

  it("shows no check on a group member without a Gram device", async () => {
    const user = userEvent.setup();
    renderApp("/groups/group-1", runtimeFor("group", "inactive", []));
    const inspector = await openInspector(user);
    await within(inspector).findByRole("button", { name: /open profile for 0.0.5678/i });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(inspector.querySelectorAll(".member-row .verified-mark")).toHaveLength(0);
  });

  it("shows no check when the member lookup fails or the account is missing", async () => {
    for (const lookup of ["error", "missing"] as const) {
      const user = userEvent.setup();
      const view = renderApp("/groups/group-1", runtimeFor("group", lookup));
      const inspector = await openInspector(user);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(inspector.querySelectorAll(".verified-mark")).toHaveLength(0);
      view.unmount();
      useShell.getState().reset();
    }
  });

  it("shows no check while the lookup is still pending", async () => {
    const user = userEvent.setup();
    renderApp("/groups/group-1", runtimeFor("group", "pending"));
    const inspector = await openInspector(user);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(inspector.querySelectorAll(".verified-mark")).toHaveLength(0);
  });

  it("shows a gold check in the 1:1 inspector hero only for a wallet with an active Gram device", async () => {
    const user = userEvent.setup();
    const view = renderApp("/chats/0.0.5678", runtimeFor("dm", "active", ["0.0.5678"]));
    let inspector = await openInspector(user);
    await waitFor(() =>
      expect(inspector.querySelectorAll(".inspector-hero .verified-mark.gold")).toHaveLength(1),
    );
    expect(inspector.querySelectorAll(".inspector-hero .verified-mark:not(.gold)")).toHaveLength(0);
    view.unmount();
    useShell.getState().reset();

    const userTwo = userEvent.setup();
    renderApp("/chats/0.0.5678", runtimeFor("dm", "inactive", []));
    inspector = await openInspector(userTwo);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(inspector.querySelectorAll(".inspector-hero .verified-mark")).toHaveLength(0);
  });
});

describe("inspector verified marks never carry over between wallets", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    useSession.getState().openThread("0.0.8888");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 404 })));
  });

  it("clears the previous wallet's gold check when the inspector switches to another wallet", async () => {
    const user = userEvent.setup();
    const { runtime, pending, calls } = deferredLookupRuntime();
    renderApp("/chats/0.0.5678", runtime);
    let inspector = await openInspector(user);
    await waitFor(() => expect(pending.has("0.0.5678")).toBe(true));
    pending.get("0.0.5678")!(true);
    await waitFor(() =>
      expect(inspector.querySelectorAll(".inspector-hero .verified-mark.gold")).toHaveLength(1),
    );
    const row = await screen.findByRole("link", { name: /0[.]0[.]8888/ });
    await user.click(row);
    await waitFor(() => expect(pending.has("0.0.8888")).toBe(true));
    if (!screen.queryByRole("complementary", { name: "Conversation inspector" })) {
      await user.click(await screen.findByRole("button", { name: "Conversation details" }));
    }
    inspector = await screen.findByRole("complementary", { name: "Conversation inspector" });
    await waitFor(() => expect(inspector.querySelector(".inspector-hero")?.textContent).toContain("0.0.8888"));
    expect(inspector.querySelectorAll(".inspector-hero .verified-mark")).toHaveLength(0);

    // The late answer for the previous wallet must not mark the new wallet.
    pending.get("0.0.8888")!(false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Every answer for the wallet the user already left arrives late and must be ignored.
    for (const settle of calls.get("0.0.5678") ?? []) settle(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(inspector.querySelectorAll(".inspector-hero .verified-mark")).toHaveLength(0);
  });
});

describe("inspector verified marks ignore late answers for a wallet already left", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    useSession.getState().openThread("0.0.8888");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 404 })));
  });

  it("does not apply a late active answer for the previous wallet to the next wallet", async () => {
    const user = userEvent.setup();
    const { runtime, pending, calls } = deferredLookupRuntime();
    renderApp("/chats/0.0.5678", runtime);
    let inspector = await openInspector(user);
    // Leave 0.0.5678 while its lookup is still in flight.
    await waitFor(() => expect(pending.has("0.0.5678")).toBe(true));
    const row = await screen.findByRole("link", { name: /0[.]0[.]8888/ });
    await user.click(row);
    await waitFor(() => expect(pending.has("0.0.8888")).toBe(true));
    if (!screen.queryByRole("complementary", { name: "Conversation inspector" })) {
      await user.click(await screen.findByRole("button", { name: "Conversation details" }));
    }
    inspector = await screen.findByRole("complementary", { name: "Conversation inspector" });
    await waitFor(() => expect(inspector.querySelector(".inspector-hero")?.textContent).toContain("0.0.8888"));
    pending.get("0.0.8888")!(false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const late = calls.get("0.0.5678") ?? [];
    expect(late.length).toBeGreaterThan(0);
    for (const settle of late) settle(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(inspector.querySelector(".inspector-hero")?.textContent).toContain("0.0.8888");
    expect(inspector.querySelectorAll(".inspector-hero .verified-mark")).toHaveLength(0);
  });
});

describe("inspector verified marks share one lookup per wallet", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 404 })));
  });

  it("looks up each unique member at most once and hides the mark when inactive", async () => {
    const user = userEvent.setup();
    const runtime = runtimeFor("group", "active", ["0.0.1234"]);
    const base = runtime.chat.lookupWallet;
    const calls: string[] = [];
    runtime.chat.lookupWallet = async (raw: string) => {
      calls.push(raw);
      return base(raw);
    };
    const view = renderApp("/groups/group-1", runtime);
    const inspector = await openInspector(user);
    await waitFor(() =>
      expect(memberRow(inspector, "0.0.1234").querySelectorAll(".verified-mark.gold")).toHaveLength(1),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(memberRow(inspector, "0.0.5678").querySelectorAll(".verified-mark")).toHaveLength(0);
    const rows = inspector.querySelectorAll(".member-row").length;
    expect(rows).toBeGreaterThanOrEqual(2);
    const unique = new Set(calls);
    for (const account of unique) {
      expect(calls.filter((item) => item === account)).toHaveLength(1);
    }

    // Closing and reopening the inspector reuses the cached answers.
    view.unmount();
  });

  it("reuses cached Gram-device answers when the inspector remounts", async () => {
    const user = userEvent.setup();
    const runtime = runtimeFor("group", "active", ["0.0.5678"]);
    const base = runtime.chat.lookupWallet;
    const calls: string[] = [];
    runtime.chat.lookupWallet = async (raw: string) => {
      calls.push(raw);
      return base(raw);
    };
    renderApp("/groups/group-1", runtime);
    let inspector = await openInspector(user);
    await waitFor(() =>
      expect(memberRow(inspector, "0.0.5678").querySelectorAll(".verified-mark.gold")).toHaveLength(1),
    );
    const before = calls.length;
    await user.click(screen.getByRole("button", { name: "Conversation details" }));
    await waitFor(() =>
      expect(screen.queryByRole("complementary", { name: "Conversation inspector" })).toBeNull(),
    );
    inspector = await openInspector(user);
    await waitFor(() =>
      expect(memberRow(inspector, "0.0.5678").querySelectorAll(".verified-mark.gold")).toHaveLength(1),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls.length).toBe(before);
  });
});

describe("inspector verified marks fail closed for malformed member ids", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 404 })));
  });

  it("never shows a check next to a member id that is not a native 0.0.x account", async () => {
    const user = userEvent.setup();
    const runtime = runtimeFor("group", "active", ["0.0.1234", "0.0.5678", "0xabc"]);
    const listGroups = runtime.chat.listGroups.bind(runtime.chat);
    runtime.chat.listGroups = () =>
      listGroups().map((group) =>
        group.id === "group-1" ? { ...group, members: [...group.members, "0xabc"] } : group,
      );
    renderApp("/groups/group-1", runtime);
    const inspector = await openInspector(user);
    await waitFor(() =>
      expect(memberRow(inspector, "0.0.5678").querySelectorAll(".verified-mark.gold")).toHaveLength(1),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    const bad = [...inspector.querySelectorAll<HTMLElement>(".member-row")].find((row) =>
      row.textContent?.includes("0xabc"),
    );
    expect(bad).toBeDefined();
    expect(bad!.querySelectorAll(".verified-mark")).toHaveLength(0);
  });
});
