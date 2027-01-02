import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp as renderWithRouter } from "./render-app.js";
import type { GroupRecord } from "../src/lib/groups.js";
import { useSession } from "../src/state/session.js";

const OWNER = "0.0.9690555";
const FRIEND = "0.0.10857167";

function communityGroup(overrides: Partial<GroupRecord> = {}): GroupRecord {
  return {
    id: "gen-1",
    name: "General",
    topicId: "0.0.1000102",
    owner: OWNER,
    members: [OWNER],
    kind: "group",
    serverId: "comm-1",
    role: "owner",
    ...overrides,
  };
}

function mount(group: GroupRecord, accountId = OWNER) {
  const runtime = composerRuntime();
  runtime.chat.listGroups = () => [group];
  runtime.chat.onGroups = (listener) => {
    listener([group]);
    return () => {};
  };
  useSession.getState().setSession(createMemorySession({ accountId }));
  useSession.getState().setGroups([group]);
  renderWithRouter(`/groups/${group.id}`, runtime);
  return runtime;
}

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("Community group share sheet", () => {
  it("removes the Invite people banner and shows the share icon for a group admin", async () => {
    mount(communityGroup());
    expect(await screen.findByRole("button", { name: "Share group" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Invite people" })).toBeNull();
    expect(screen.queryByLabelText("Invite people")).toBeNull();
  });

  it("hides the share icon from members who cannot add members", async () => {
    mount(communityGroup({ owner: "0.0.1", role: "member", members: ["0.0.1", OWNER] }), OWNER);
    await screen.findByLabelText("Group messages");
    expect(screen.queryByRole("button", { name: "Share group" })).toBeNull();
  });

  it("opens the share sheet and creates a join link targeting the group", async () => {
    const runtime = mount(communityGroup());
    const createInvite = vi.fn(async () => ({
      invite: {
        code: "sharecode",
        serverId: "comm-1",
        createdBy: OWNER,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 86400000).toISOString(),
      },
      url: "https://gram.example/i/sharecode",
    }));
    runtime.chat.createInvite = createInvite;

    fireEvent.click(await screen.findByRole("button", { name: "Share group" }));
    expect(await screen.findByTestId("group-share-sheet")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Add friends/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Create join link/ }));
    await waitFor(() =>
      expect(createInvite).toHaveBeenCalledWith("comm-1", { targetConversationId: "gen-1" }),
    );
    expect(await screen.findByText("https://gram.example/i/sharecode")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Share" })).toBeTruthy();
  });

  it("adds selected friends through the existing add-member flow", async () => {
    const runtime = mount(communityGroup());
    const addGroupMembers = vi.fn(async () => communityGroup({ members: [OWNER, FRIEND] }));
    runtime.chat.addGroupMembers = addGroupMembers;
    localStorage.setItem(
      `gram-friends:${OWNER}`,
      JSON.stringify([{ accountId: FRIEND, nickname: "Test friend" }]),
    );

    fireEvent.click(await screen.findByRole("button", { name: "Share group" }));
    fireEvent.click(await screen.findByRole("button", { name: /Add friends/ }));
    const box = await screen.findByRole("checkbox");
    fireEvent.click(box);
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() =>
      expect(addGroupMembers).toHaveBeenCalledWith("gen-1", [FRIEND], { allowPending: true }),
    );
  });

  it("keeps the Invite people banner for a standalone group", async () => {
    mount(communityGroup({ id: "solo-1", name: "Founders", serverId: undefined }));
    expect(await screen.findByRole("heading", { name: "Invite people" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Share group" })).toBeNull();
  });
});
