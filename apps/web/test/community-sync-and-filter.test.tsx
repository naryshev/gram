import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GroupRecord } from "../src/lib/groups.js";
import type { ServerRecord } from "../src/lib/servers.js";

const ME = "0.0.9690555";
const ROCKET_BOOSTER: ServerRecord = {
  id: "GFAUAly1PFqyTFsiKs39bQ",
  name: "Rocket Booster",
  description: "Test community",
  owner: ME,
  role: "owner",
  memberCount: 2,
  admins: [],
  members: [ME],
  pending: [],
  channels: [],
  groups: [
    {
      id: "grp-rb-general",
      topicId: "0.0.88801",
      name: "Rocket Booster General",
      avatarHash: null,
      isAnnouncement: false,
      memberCount: 2,
      isMember: true,
      isPending: false,
      role: "owner",
    },
  ],
};

const STANDALONE_GROUP: GroupRecord = {
  id: "grp-standalone",
  name: "Weekend Crew",
  topicId: "0.0.88802",
  owner: ME,
  role: "owner",
  members: [ME, "0.0.10857167"],
  kind: "group",
};

const COMMUNITY_GROUP: GroupRecord = {
  id: "grp-rb-general",
  name: "Rocket Booster General",
  topicId: "0.0.88801",
  owner: ME,
  role: "owner",
  members: [ME, "0.0.10857167"],
  kind: "group",
  serverId: ROCKET_BOOSTER.id,
};

const mocks = vi.hoisted(() => ({
  refreshCommunities: vi.fn(async () => [ROCKET_BOOSTER]),
  listDevicesWithWallet: vi.fn(async () => [
    { deviceId: "dev-old-1", name: "Chrome on Windows", linkedAt: "2026-12-01T10:00:00Z", lastSeen: "2026-12-20T12:00:00Z" },
    { deviceId: "dev-old-2", name: "Safari on iPhone", linkedAt: "2026-12-02T10:00:00Z", lastSeen: "2026-12-28T12:00:00Z" },
  ]),
  revokeDeviceWithWallet: vi.fn(async () => undefined),
}));

vi.mock("../src/adapters/wallet-connect.js", () => ({
  openHashPackApp: vi.fn(() => true),
  walletSessionIsLive: vi.fn(() => true),
}));

const mockRuntime = {
  chat: {
    listGroups: () => [STANDALONE_GROUP, COMMUNITY_GROUP],
    listServers: () => [],
    refreshCommunities: mocks.refreshCommunities,
    lookupWallet: async () => ({ gramDeviceActive: true }),
    listDevicesWithWallet: mocks.listDevicesWithWallet,
    revokeDeviceWithWallet: mocks.revokeDeviceWithWallet,
  },
};

vi.mock("../src/components/RuntimeProvider.js", () => ({
  useRuntime: () => mockRuntime,
}));

import { ConversationSidebar } from "../src/components/ConversationSidebar.js";
import { DeviceCapPanel } from "../src/components/DeviceCapPanel.js";
import { useSession } from "../src/state/session.js";

beforeEach(() => {
  localStorage.clear();
  mocks.refreshCommunities.mockClear();
  mocks.listDevicesWithWallet.mockClear();
  mocks.revokeDeviceWithWallet.mockClear();
  useSession.getState().setSession({
    accountId: ME,
    network: "mainnet",
    walletName: "HashPack",
    signMessage: async () => ({ signatureMapB64url: "sig" }),
    executeTransaction: async () => ({ transactionId: "tx" }),
    disconnect: async () => undefined,
  } as never);
  useSession.getState().setGroups([STANDALONE_GROUP, COMMUNITY_GROUP]);
  useSession.getState().setCommunities([]);
});

afterEach(() => {
  useSession.getState().setCommunities([]);
  useSession.getState().setGroups([]);
  useSession.getState().setSession(null);
});

describe("ConversationSidebar community sync & group filtering", () => {
  it("loads Rocket Booster on a fresh browser with empty storage and excludes community groups from Chats", async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={["/chats"]}>
          <ConversationSidebar />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(mocks.refreshCommunities).toHaveBeenCalledTimes(1);
      expect(screen.getByText("Rocket Booster")).toBeTruthy();
    });

    // Standalone group stays in Chats list; community child group does not leak into Chats list.
    expect(screen.getByText("Weekend Crew")).toBeTruthy();
    expect(screen.queryByText("Rocket Booster General")).toBeNull();
  });
});

describe("DeviceCapPanel", () => {
  it("lists devices with wallet signature, revokes one, and lets user continue linking", async () => {
    const onContinue = vi.fn();
    render(
      <DeviceCapPanel
        wallet={{
          accountId: ME,
          network: "mainnet",
          walletName: "HashPack",
          signMessage: async () => ({ signatureMapB64url: "sig" }),
          executeTransaction: async () => ({ transactionId: "tx" }),
          disconnect: async () => undefined,
        } as never}
        onContinue={onContinue}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Show linked devices" }));
    await waitFor(() => {
      expect(screen.getByText("Chrome on Windows")).toBeTruthy();
      expect(screen.getByText("Safari on iPhone")).toBeTruthy();
    });

    const revokeButtons = screen.getAllByRole("button", { name: "Revoke" });
    fireEvent.click(revokeButtons[0]!);

    await waitFor(() => {
      expect(mocks.revokeDeviceWithWallet).toHaveBeenCalledWith(expect.anything(), "dev-old-1");
      expect(screen.queryByText("Chrome on Windows")).toBeNull();
    });

    fireEvent.click(screen.getByTestId("device-cap-continue"));
    expect(onContinue).toHaveBeenCalledTimes(1);
  });
});
