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
    const button = await screen.findByRole("button", { name: "Try again" });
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
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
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
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Reconnect wallet" })).toBeTruthy();
    expect(ensureReady).not.toHaveBeenCalled();
    expect(calls).not.toContain("deeplink");
  });

  it("offers Reconnect wallet after 25s with no wallet response", async () => {
    vi.useFakeTimers();
    render(<DeviceLinkRetryBanner />);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.queryByRole("button", { name: "Reconnect wallet" })).toBeNull();
    act(() => {
      vi.advanceTimersByTime(25_000);
    });
    expect(screen.getByRole("button", { name: "Reconnect wallet" })).toBeTruthy();
    expect(ensureReady).toHaveBeenCalledTimes(1);
  });
  it("starts one fresh pairing when Reconnect wallet is tapped", async () => {
    wc.live = false;
    render(<DeviceLinkRetryBanner />);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    const reconnect = await screen.findByRole("button", { name: "Reconnect wallet" });
    fireEvent.click(reconnect);
    fireEvent.click(reconnect);
    await waitFor(() => expect(ensureReady).toHaveBeenCalledTimes(1));
    expect(calls.filter((c) => c === "reconnect")).toHaveLength(1);
  });
});
