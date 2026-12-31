import { describe, expect, it, vi } from "vitest";
import {
  WALLET_NOT_RESPONDING_MESSAGE,
  WalletNotRespondingError,
  assertWalletSessionAlive,
  pingWalletSession,
} from "../src/adapters/wallet-connect.js";

function connector(options: {
  ping?: (params: { topic: string }) => Promise<void>;
  sessions?: Array<{ topic: string; expiry?: number }>;
}) {
  return {
    signers: [{ getAccountId: () => ({ toString: () => "0.0.1234" }) }],
    walletConnectClient: {
      ping: options.ping,
      session: {
        getAll: () =>
          options.sessions ?? [
            {
              topic: "live-topic",
              expiry: Math.floor(Date.now() / 1000) + 3600,
              namespaces: { hedera: { accounts: ["hedera:mainnet:0.0.1234"] } },
            },
          ],
      },
      core: { relayer: { connected: true } },
    },
  } as never;
}

describe("WalletConnect dead-session detection", () => {
  it("treats a ping ack as a live session", async () => {
    const ping = vi.fn(async () => undefined);
    await expect(pingWalletSession(connector({ ping }), "0.0.1234", 50)).resolves.toBe(true);
    expect(ping).toHaveBeenCalledWith({ topic: "live-topic" });
  });

  it("treats a ping that never acks as a dead session", async () => {
    const ping = vi.fn(() => new Promise<void>(() => undefined));
    await expect(pingWalletSession(connector({ ping }), "0.0.1234", 30)).resolves.toBe(false);
  });

  it("treats Ping request expired as a dead session", async () => {
    const ping = vi.fn(async () => {
      throw new Error("Ping request expired without receiving any acknowledgement");
    });
    await expect(pingWalletSession(connector({ ping }), "0.0.1234", 50)).resolves.toBe(false);
  });

  it("treats a missing ping method as liveness unknown, not alive", async () => {
    await expect(pingWalletSession(connector({}), "0.0.1234", 50)).resolves.toBe(false);
  });

  it("refuses to proceed when the session ping fails", async () => {
    const ping = vi.fn(async () => {
      throw new Error("Ping request expired without receiving any acknowledgement");
    });
    await expect(assertWalletSessionAlive(connector({ ping }), "0.0.1234", 50)).rejects.toBeInstanceOf(
      WalletNotRespondingError,
    );
    await expect(assertWalletSessionAlive(connector({ ping }), "0.0.1234", 50)).rejects.toThrow(
      WALLET_NOT_RESPONDING_MESSAGE,
    );
  });
});
