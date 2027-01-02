import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
const wc = vi.hoisted(() => ({ live: true }));

vi.mock("../src/adapters/wallet-connect.js", () => ({
  openHashPackApp: () => {
    calls.push("deeplink");
    return true;
  },
  walletSessionIsLive: () => wc.live,
}));
vi.mock("../src/adapters/chain-wallet.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/adapters/chain-wallet.js")>()),
  connectWallet: vi.fn(async () => {
    calls.push("pair");
    return { accountId: "0.0.10857167", network: "mainnet", signMessage: async () => ({ signatureMapB64url: "x" }) };
  }),
}));

const ensureReady = vi.fn(async () => {
  calls.push("sign-request");
  await new Promise(() => undefined); // wallet never answers
});
const runtime = {
  connector: {
    reconnect: async () => {
      calls.push("reconnect");
      wc.live = true;
      return {
        accountId: "0.0.10857167",
        network: "mainnet",
        walletName: "HashPack",
        signMessage: async () => ({ signatureMapB64url: "x" }),
        executeTransaction: async () => ({ transactionId: "x" }),
        disconnect: async () => undefined,
      };
    },
  },
  chat: {
    deviceLinkPending: () => true,
    ensureReady,
    openSelf: async () => ({ topicId: null, status: "" }),
  },
};
vi.mock("../src/components/RuntimeProvider.js", () => ({ useRuntime: () => runtime }));

import { DeviceLinkRetryBanner } from "../src/components/DeviceLinkRetryBanner.js";
import { useSession } from "../src/state/session.js";

beforeEach(() => {
  calls.length = 0;
  wc.live = true;
  ensureReady.mockClear();
  useSession.getState().setSession({
    accountId: "0.0.10857167",
    network: "mainnet",
    walletName: "HashPack",
    signMessage: async () => ({ signatureMapB64url: "x" }),
    executeTransaction: async () => ({ transactionId: "x" }),
    disconnect: async () => undefined,
  } as never);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  useSession.getState().setSession(null);
});

describe("DeviceLinkRetryBanner", () => {
  it("opens HashPack synchronously on Try again, before the sign request, exactly once per tap", async () => {
    render(<DeviceLinkRetryBanner />);
    const button = await screen.findByRole("button", { name: "Link this device" });
    fireEvent.click(button);
    fireEvent.click(button);
    // Deep link happened synchronously inside the click, before any await.
    expect(calls[0]).toBe("deeplink");
    expect(calls.filter((c) => c === "deeplink")).toHaveLength(1);
    // Double tap while in flight is ignored.
    const open = screen.getByRole("button", { name: "Open HashPack" });
    expect(open).toBeTruthy();
    await act(async () => {
      await Promise.resolve();
    });
    expect(ensureReady).toHaveBeenCalledTimes(1);
    expect(calls.filter((c) => c === "sign-request")).toHaveLength(1);
    expect(calls.indexOf("deeplink")).toBeLessThan(calls.indexOf("sign-request"));
  });

  it("Open HashPack re-fires the deep link without sending another request", async () => {
    render(<DeviceLinkRetryBanner />);
    fireEvent.click(await screen.findByRole("button", { name: "Link this device" }));
    await act(async () => {
      await Promise.resolve();
    });
    const before = ensureReady.mock.calls.length;
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 1000);
    fireEvent.click(screen.getByRole("button", { name: "Open HashPack" }));
    clock.mockRestore();
    expect(calls.filter((c) => c === "deeplink")).toHaveLength(2);
    expect(ensureReady.mock.calls.length).toBe(before);
  });

  it("offers Reconnect wallet when the WalletConnect session is stale, without sending a request", async () => {
    wc.live = false;
    render(<DeviceLinkRetryBanner />);
    fireEvent.click(await screen.findByRole("button", { name: "Link this device" }));
    expect(await screen.findByRole("button", { name: "Reconnect wallet" })).toBeTruthy();
    expect(ensureReady).not.toHaveBeenCalled();
    expect(calls).not.toContain("deeplink");
  });

  it("does not preempt an in-flight login signature with the reconnect banner", async () => {
    vi.useFakeTimers();
    render(<DeviceLinkRetryBanner />);
    fireEvent.click(screen.getByRole("button", { name: "Link this device" }));
    expect(screen.queryByRole("button", { name: "Reconnect wallet" })).toBeNull();
    act(() => {
      vi.advanceTimersByTime(25_000);
    });
    expect(screen.queryByRole("button", { name: "Reconnect wallet" })).toBeNull();
    expect(screen.getByRole("button", { name: "Open HashPack" })).toBeTruthy();
    expect(ensureReady).toHaveBeenCalledTimes(1);
  });
  it("starts one fresh pairing when Reconnect wallet is tapped", async () => {
    wc.live = false;
    render(<DeviceLinkRetryBanner />);
    fireEvent.click(await screen.findByRole("button", { name: "Link this device" }));
    const reconnect = await screen.findByRole("button", { name: "Reconnect wallet" });
    fireEvent.click(reconnect);
    fireEvent.click(reconnect);
    await waitFor(() => expect(ensureReady).toHaveBeenCalledTimes(1));
    expect(calls.filter((c) => c === "reconnect")).toHaveLength(1);
  });

  it("shows one device limit sheet, suppresses the retry toast, and revokes inline devices unchanged", async () => {
    const capMessage = "account already has 5 active devices";
    const device = {
      deviceId: "dev-windows",
      name: "Chrome on Windows",
      linkedAt: "2026-12-01T10:00:00Z",
      lastSeen: "2026-12-20T12:00:00Z",
    };
    const listDevicesWithWallet = vi.fn(async () => {
      calls.push("list");
      return [device];
    });
    const revokeDeviceWithWallet = vi.fn(async () => {
      calls.push("revoke");
    });
    Object.assign(runtime.chat, { listDevicesWithWallet, revokeDeviceWithWallet });
    ensureReady.mockRejectedValueOnce(new Error(capMessage));
    try {
      render(<DeviceLinkRetryBanner />);
      fireEvent.click(await screen.findByRole("button", { name: "Link this device" }));
      const sheet = await screen.findByTestId("device-cap-sheet");
      const panel = screen.getByRole("region", { name: "Manage linked devices" });
      expect(sheet.contains(panel)).toBe(true);
      expect(screen.queryByTestId("device-link-retry")).toBeNull();
      expect(screen.queryByText(capMessage)).toBeNull();
      expect(screen.queryByRole("button", { name: "Link this device" })).toBeNull();
      expect(screen.getAllByText("Device limit reached (5 of 5)")).toHaveLength(1);
      expect(
        screen.getByText(
          "Revoke an unused device with a wallet signature to free a slot, then continue linking this device.",
        ),
      ).toBeTruthy();
      expect(listDevicesWithWallet).not.toHaveBeenCalled();

      calls.length = 0;
      fireEvent.click(screen.getByRole("button", { name: "Show linked devices" }));
      expect(calls[0]).toBe("deeplink");
      const row = await screen.findByTestId("device-cap-row");
      expect(panel.contains(row)).toBe(true);
      expect(row.textContent).toContain("Chrome on Windows");

      calls.length = 0;
      fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
      expect(calls.slice(0, 2)).toEqual(["deeplink", "revoke"]);
      expect(revokeDeviceWithWallet).toHaveBeenCalledWith(
        expect.objectContaining({ accountId: "0.0.10857167" }),
        "dev-windows",
      );
      const proceed = await screen.findByTestId("device-cap-continue");
      expect(screen.queryByTestId("device-cap-row")).toBeNull();

      fireEvent.click(proceed);
      expect(await screen.findByText("Approve the device link in HashPack.")).toBeTruthy();
      expect(screen.queryByTestId("device-cap-sheet")).toBeNull();
    } finally {
      Reflect.deleteProperty(runtime.chat, "listDevicesWithWallet");
      Reflect.deleteProperty(runtime.chat, "revokeDeviceWithWallet");
    }
  });
});
