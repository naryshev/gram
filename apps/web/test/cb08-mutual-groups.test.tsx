import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { mutualGroups } from "../src/lib/mutual-groups.js";
import type { GroupRecord } from "../src/lib/groups.js";
import { useSession } from "../src/state/session.js";
import { useShell } from "../src/state/shell.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

const g = (id: string, members: string[], extra: Partial<GroupRecord> = {}): GroupRecord => ({
  id,
  name: extra.name ?? id,
  topicId: extra.topicId ?? "0.0.9" + id.length,
  owner: members[0] ?? "0.0.1234",
  members,
  kind: extra.kind ?? "group",
  ...extra,
});

describe("mutualGroups", () => {
  it("returns only groups containing both the signed-in wallet and the peer", () => {
    const groups = [
      g("crew", ["0.0.1234", "0.0.5678"], { name: "Crew" }),
      g("other", ["0.0.1234", "0.0.7777"], { name: "Other" }),
      g("foreign", ["0.0.5678", "0.0.7777"], { name: "Foreign" }),
    ];
    expect(mutualGroups(groups, "0.0.1234", "0.0.5678")).toEqual([{ id: "crew", name: "Crew" }]);
  });

  it("excludes channels, phantom self groups, duplicates, and the wallet's own profile", () => {
    const groups = [
      g("chan", ["0.0.1234", "0.0.5678"], { kind: "channel" }),
      g("crew", ["0.0.1234", "0.0.5678"], { name: "Crew" }),
      g("crew", ["0.0.1234", "0.0.5678"], { name: "Crew" }),
    ];
    expect(mutualGroups(groups, "0.0.1234", "0.0.5678")).toEqual([{ id: "crew", name: "Crew" }]);
    expect(mutualGroups(groups, "0.0.1234", "0.0.1234")).toEqual([]);
  });

  it("does not treat a partial account match as membership", () => {
    const groups = [g("crew", ["0.0.1234", "0.0.56780"], { name: "Crew" })];
    expect(mutualGroups(groups, "0.0.1234", "0.0.5678")).toEqual([]);
  });
});

describe("CB-08 Profile Card mutual groups", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 404 })));
  });

  it("lists the groups shared with the wallet and opens one on tap", async () => {
    const user = userEvent.setup();
    renderApp("/chats/0.0.5678", composerRuntime({ kind: "group" }));
    await screen.findByRole("button", { name: "Conversation details" }).catch(() => null);
    useShell.getState().openProfileCard("0.0.5678");
    const dialog = await screen.findByRole("dialog", { name: /profile/i });
    const section = await within(dialog).findByRole("region", { name: "Mutual groups" });
    expect(section).toHaveTextContent("2 mutual groups");
    const link = within(section).getByRole("link", { name: /Crew/ });
    expect(within(section).getByRole("link", { name: /Other crew/ })).toBeInTheDocument();
    await user.click(link);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /profile/i })).toBeNull());
    expect(await screen.findByRole("region", { name: /^Group Crew$/ })).toBeInTheDocument();
  });

  it("says No mutual groups when the wallet shares none", async () => {
    renderApp("/chats", composerRuntime({ kind: "dm" }));
    useShell.getState().openProfileCard("0.0.8888");
    const dialog = await screen.findByRole("dialog", { name: /profile/i });
    const section = await within(dialog).findByRole("region", { name: "Mutual groups" });
    expect(section).toHaveTextContent("0 mutual groups");
    expect(section).toHaveTextContent("No mutual groups");
  });

  it("does not show mutual groups on your own profile", async () => {
    renderApp("/chats", composerRuntime({ kind: "group" }));
    useShell.getState().openProfileCard("0.0.1234");
    const dialog = await screen.findByRole("dialog", { name: /your profile/i });
    expect(within(dialog).queryByRole("region", { name: "Mutual groups" })).toBeNull();
  });

  it("renders a hostile group name as plain text", async () => {
    useSession.getState().setGroups([
      g("evil", ["0.0.1234", "0.0.5678"], { name: "<img src=x onerror=alert(1)>\u202Eevil" }),
    ]);
    renderApp("/chats", composerRuntime({ kind: "dm" }));
    useShell.getState().openProfileCard("0.0.5678");
    const dialog = await screen.findByRole("dialog", { name: /profile/i });
    const section = await within(dialog).findByRole("region", { name: "Mutual groups" });
    expect(section.querySelector("img")).toBeNull();
    expect(section).toHaveTextContent("<img src=x onerror=alert(1)>");
  });
});
