import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp as renderWithRouter } from "./render-app.js";
import type { ServerRecord } from "../src/lib/servers.js";
import type { GroupRecord } from "../src/lib/groups.js";
import { useSession } from "../src/state/session.js";
import { useShell } from "../src/state/shell.js";

function renderApp(runtime: ReturnType<typeof composerRuntime>, initialEntries: string[] = ["/chats"]) {
  return renderWithRouter(initialEntries[0] ?? "/chats", runtime);
}

const OWNER_ACCOUNT = "0.0.9690555";
const MEMBER_ACCOUNT = "0.0.10857167";

function makeCommunity(overrides: Partial<ServerRecord> = {}): ServerRecord {
  return {
    id: "comm-1",
    name: "Hiking Club",
    description: "Weekend trails and updates.",
    icon: "🏔️",
    avatarHash: null,
    avatarDataUrl: null,
    owner: OWNER_ACCOUNT,
    role: "owner",
    memberCount: 2,
    announcementsConversationId: "ann-1",
    generalConversationId: "gen-1",
    createdAt: "2026-12-30T10:00:00.000Z",
    groups: [
      {
        id: "ann-1",
        topicId: "0.0.1000101",
        name: "Announcements",
        avatarHash: null,
        isAnnouncement: true,
        memberCount: 2,
        isMember: true,
        isPending: false,
        role: "owner",
      },
      {
        id: "gen-1",
        topicId: "0.0.1000102",
        name: "General",
        avatarHash: null,
        isAnnouncement: false,
        memberCount: 2,
        isMember: true,
        isPending: false,
        role: "owner",
      },
      {
        id: "other-1",
        topicId: null,
        name: "Trail Runners",
        avatarHash: null,
        isAnnouncement: false,
        memberCount: 1,
        isMember: false,
        isPending: false,
        role: null,
      },
    ],
    admins: [OWNER_ACCOUNT],
    members: [OWNER_ACCOUNT, MEMBER_ACCOUNT],
    pending: [],
    channels: [{ id: "ann-1", name: "Announcements", groupId: "ann-1" }],
    ...overrides,
  };
}

describe("Communities UI", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
    useSession.getState().reset();
    useShell.getState().reset();
  });

  it("opens New community from New chat sheet, walks through Intro -> Form, and creates a community", async () => {
    const runtime = composerRuntime();
    const createdCommunity = makeCommunity({ id: "comm-new", name: "Studying", icon: "📚" });
    let resolveCreate: ((srv: ServerRecord) => void) | null = null;
    const createSpy = vi.fn(
      () =>
        new Promise<ServerRecord>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    runtime.chat.createCommunity = createSpy;
    runtime.chat.listServers = () => (createSpy.mock.calls.length > 0 ? [createdCommunity] : []);
    runtime.chat.onCommunities = (listener) => {
      listener([]);
      return () => {};
    };

    useSession.getState().setSession(createMemorySession({ accountId: OWNER_ACCOUNT }));
    renderApp(runtime, ["/chats"]);

    // Open New chat sheet
    const newChatButtons = screen.getAllByRole("button", { name: "New chat" });
    fireEvent.click(newChatButtons[0]!);

    // Click New community row
    const newCommRow = await screen.findByRole("button", { name: /New community/i });
    fireEvent.click(newCommRow);

    // Intro screen (ref 20)
    expect(await screen.findByText("Create a new community")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Get started" }));

    // New community sheet (refs 14-17)
    const nameInput = await screen.findByLabelText("Community name");
    const submitBtn = screen.getByRole("button", { name: "Create community" }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    fireEvent.change(nameInput, { target: { value: "Studying" } });
    expect(submitBtn.disabled).toBe(false);

    fireEvent.click(submitBtn);
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    // Loading state disables the submit button
    expect(submitBtn.disabled).toBe(true);

    // Resolve creation -> navigates to Community Home
    useSession.getState().setCommunities([createdCommunity]);
    resolveCreate!(createdCommunity);
    expect(await screen.findByTestId("community-home")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Studying" })).toBeTruthy();
  });

  it("renders Community Home for admin with + Add group, Settings/Invite/Delete menu, and attaches existing standalone group", async () => {
    const runtime = composerRuntime();
    const community = makeCommunity();
    const standaloneGroup: GroupRecord = {
      id: "standalone-1",
      name: "Weekend Campers",
      topicId: "0.0.1000200",
      owner: OWNER_ACCOUNT,
      members: [OWNER_ACCOUNT],
      kind: "group",
      role: "owner",
    };
    const attachSpy = vi.fn(async () => {});
    runtime.chat.attachGroupToCommunity = attachSpy;
    runtime.chat.listServers = () => [community];
    runtime.chat.listGroups = () => [standaloneGroup];
    runtime.chat.onCommunities = (listener) => {
      listener([community]);
      return () => {};
    };
    runtime.chat.onGroups = (listener) => {
      listener([standaloneGroup]);
      return () => {};
    };

    useSession.getState().setSession(createMemorySession({ accountId: OWNER_ACCOUNT }));
    useSession.getState().setCommunities([community]);
    useSession.getState().setGroups([standaloneGroup]);

    renderApp(runtime, ["/servers/comm-1"]);

    expect(await screen.findByRole("heading", { name: "Hiking Club" })).toBeTruthy();
    expect(screen.getByTestId("community-announcements-row")).toBeTruthy();
    expect(screen.getByText("Groups you're in")).toBeTruthy();
    expect(screen.getByText("General")).toBeTruthy();
    expect(screen.getByText("Other groups")).toBeTruthy();
    expect(screen.getByText("Trail Runners")).toBeTruthy();

    // ••• menu for owner has Settings, Invite, Delete community (no Leave)
    fireEvent.click(screen.getByRole("button", { name: "Community options" }));
    expect(screen.getByRole("menuitem", { name: "Settings" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Invite" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Delete community" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Leave community" })).toBeNull();

    // Close menu and open + Add group -> Add existing group
    fireEvent.click(screen.getByTestId("community-add-group-btn"));
    fireEvent.click(screen.getByRole("tab", { name: "Add existing group" }));
    expect(screen.getAllByText("Weekend Campers").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(attachSpy).toHaveBeenCalledWith("comm-1", "standalone-1"));
  });

  it("renders Community Home for plain member (no + Add group, Leave menu, Join other group) and hides Announcements composer", async () => {
    const runtime = composerRuntime();
    const community = makeCommunity({
      role: "member",
      admins: [OWNER_ACCOUNT],
    });
    const joinSpy = vi.fn(async () => ({ status: "pending" as const }));
    runtime.chat.joinCommunityGroup = joinSpy;
    runtime.chat.listServers = () => [community];
    runtime.chat.onCommunities = (listener) => {
      listener([community]);
      return () => {};
    };

    useSession.getState().setSession(createMemorySession({ accountId: MEMBER_ACCOUNT }));
    useSession.getState().setCommunities([community]);

    renderApp(runtime, ["/servers/comm-1"]);

    expect(await screen.findByRole("heading", { name: "Hiking Club" })).toBeTruthy();
    expect(screen.queryByTestId("community-add-group-btn")).toBeNull();

    // ••• menu for plain member has Leave community, no Settings/Delete
    fireEvent.click(screen.getByRole("button", { name: "Community options" }));
    expect(screen.getByRole("menuitem", { name: "Leave community" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Settings" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Delete community" })).toBeNull();

    // Member can click Join on Other groups
    fireEvent.click(screen.getByRole("button", { name: "Join" }));
    await waitFor(() => expect(joinSpy).toHaveBeenCalledWith("comm-1", "other-1"));

    // Navigate to Announcements -> composer hidden, "Only admins can post" shown
    fireEvent.click(screen.getByTestId("community-announcements-row"));
    expect(await screen.findByTestId("announcements-readonly")).toBeTruthy();
    expect(screen.getByText("Only admins can post")).toBeTruthy();
    expect(screen.queryByLabelText("Announcement message")).toBeNull();
  });

  it("filters Chats list with the Communities pill", async () => {
    const runtime = composerRuntime();
    const community = makeCommunity();
    const standaloneGroup: GroupRecord = {
      id: "grp-1",
      name: "Standalone Chat",
      topicId: "0.0.1000250",
      owner: OWNER_ACCOUNT,
      members: [OWNER_ACCOUNT],
      kind: "group",
    };
    runtime.chat.listServers = () => [community];
    runtime.chat.listGroups = () => [standaloneGroup];
    runtime.chat.onCommunities = (listener) => {
      listener([community]);
      return () => {};
    };
    runtime.chat.onGroups = (listener) => {
      listener([standaloneGroup]);
      return () => {};
    };

    useSession.getState().setSession(createMemorySession({ accountId: OWNER_ACCOUNT }));
    useSession.getState().setCommunities([community]);
    useSession.getState().setGroups([standaloneGroup]);

    renderApp(runtime, ["/chats"]);

    // Under "All", both community and standalone group appear
    expect(await screen.findAllByText("Hiking Club")).toBeTruthy();
    expect(screen.getAllByText("Standalone Chat")).toBeTruthy();

    // Select Communities pill -> only communities remain
    const commPills = screen.getAllByRole("button", { name: "Communities" });
    fireEvent.click(commPills[0]!);
    expect(screen.getAllByText("Hiking Club").length).toBeGreaterThan(0);
    expect(screen.queryByText("Standalone Chat")).toBeNull();
  });
  it("lets an admin revoke an invite link and does not offer revoke to a plain member", async () => {
    const community = makeCommunity({ role: "admin" });
      const setup = (account: typeof OWNER_ACCOUNT | typeof MEMBER_ACCOUNT, initial: ServerRecord) => {
      const runtime = composerRuntime();
      runtime.chat.listServers = () => [initial];
      runtime.chat.onCommunities = (listener) => {
        listener([initial]);
        return () => {};
      };
      runtime.chat.createInvite = vi.fn(async () => ({
        invite: {
          code: "invite-revoke-test",
          serverId: initial.id,
          createdBy: account,
          createdAt: "2026-12-30T10:00:00.000Z",
          expiresAt: "2026-12-31T10:00:00.000Z",
        },
        url: "https://example.test/i/invite-revoke-test",
      }));
      useSession.getState().setSession(createMemorySession({ accountId: account }));
      useSession.getState().setCommunities([initial]);
      renderApp(runtime, ["/servers/comm-1"]);
      return runtime;
    };

    const runtime = setup(OWNER_ACCOUNT, community);
    const revoke = vi.fn(async () => {});
    runtime.chat.revokeInvite = revoke;
    fireEvent.click(await screen.findByRole("button", { name: "Community options" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Invite" }));
    fireEvent.click(await screen.findByRole("button", { name: "Revoke invite link" }));
    await waitFor(() => expect(revoke).toHaveBeenCalledWith("comm-1", "invite-revoke-test"));
    expect(await screen.findByText("This invite link has been revoked and can no longer be used.")).toBeTruthy();
    expect(screen.queryByText("https://example.test/i/invite-revoke-test")).toBeNull();
    expect(screen.queryByRole("button", { name: "Revoke invite link" })).toBeNull();

    cleanup();

    setup(MEMBER_ACCOUNT, makeCommunity({ role: "member" }));
    fireEvent.click(await screen.findByRole("button", { name: "Community options" }));
    expect(screen.queryByRole("menuitem", { name: "Invite" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Revoke invite link" })).toBeNull();
  });
});
