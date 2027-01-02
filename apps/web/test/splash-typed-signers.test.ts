import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { testBindingInput } from "./wallet-sign-fixture.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { sessionState, walletSessionIsLive } from "../src/adapters/wallet-connect.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import {
  gateSessionUntilSplashRelease,
  holdForSplash,
  releaseSplash,
} from "../src/state/splash-release.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";

function sharedStores(): (name: string) => KeyStore {
  const stores = new Map<string, KeyStore>();
  return (name) => {
    const existing = stores.get(name);
    if (existing) return existing;
    const created = memoryKeyStore();
    stores.set(name, created);
    return created;
  };
}

const accountKeys = new Map<string, string>();

function mirror(): MirrorClient {
  return {
    async getAccount(accountId) {
      const keyHex = accountKeys.get(accountId);
      if (!keyHex) return null;
      return { accountId, tinybars: 500_000_000n, hbar: "5", keyType: "ED25519", keyHex };
    },
    async getMessages() {
      return [];
    },
    async getTransaction() {
      return null;
    },
  };
}

async function walletSession(accountId: string) {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const wallet = PrivateKey.generateED25519();
  accountKeys.set(accountId, wallet.publicKey.toStringRaw());
  return createMemorySession({
    accountId,
    signMessage: async (text: string) => {
      const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
      return { signatureMapB64url: encodeBase64Url(wallet.sign(prefix)) };
    },
  });
}

afterEach(() => {
  releaseSplash();
});

describe("splash gate typed signers", () => {
  it("leaves signBinding undefined when the inner session does not define it", () => {
    holdForSplash();
    const session = createMemorySession({ accountId: "0.0.1234" });
    expect(session.signBinding).toBeUndefined();
    const gated = gateSessionUntilSplashRelease(session);
    expect(gated.kind).toBe("memory");
    expect(gated.signBinding).toBeUndefined();
    expect(gated.signRevocation).toBeUndefined();
    expect(gated.signLogin).toBeUndefined();
    expect(gated.signManageDevices).toBeUndefined();
    expect(gated.signDeviceReset).toBeUndefined();
    expect(gated.signHistoryBackup).toBeUndefined();
  });

  it("calls a memory session typed signBinding once after splash release", async () => {
    holdForSplash();
    const inner = await walletSession("0.0.2234");
    const signBinding = vi.fn(async function (this: { accountId: string }, input: ReturnType<typeof testBindingInput>) {
      expect(this.accountId).toBe("0.0.2234");
      const signed = await inner.signMessage("binding");
      return { ...signed, text: input.account };
    });
    const session = Object.assign(inner, { signBinding });
    const gated = gateSessionUntilSplashRelease(session);
    expect(gated.signBinding).toEqual(expect.any(Function));
    expect(gated.signBinding?.length).toBe(signBinding.length);

    const pending = gated.signBinding!(testBindingInput("0.0.2234"));
    await Promise.resolve();
    expect(signBinding).not.toHaveBeenCalled();
    releaseSplash();
    await pending;
    expect(signBinding).toHaveBeenCalledTimes(1);
  });

  it("lets a cold-launch device link reach /v1/devices/register", async () => {
    holdForSplash();
    const fake = createFakeV1();
    const inner = await walletSession("0.0.9690555");
    expect(inner.signBinding).toBeUndefined();
    const gated = gateSessionUntilSplashRelease(inner);
    let prepares = 0;
    let registers = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === "/v1/devices/prepare") prepares += 1;
      if (path === "/v1/devices/register") registers += 1;
      return fake.fetch(request);
    };
    const chat = createChatService(mirror(), null, sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    const ready = chat.ensureReady(gated);
    await vi.waitFor(() => expect(prepares).toBe(1));
    expect(registers).toBe(0);
    releaseSplash();
    await ready;
    expect(registers).toBe(1);
  });

  it("does not treat an unknown wallet session as dead", () => {
    expect(sessionState("0.0.1234")).toBe("unknown");
    expect(walletSessionIsLive("0.0.1234")).toBe(false);
  });

  it("keeps the session kind across splash and mainnet wrappers", async () => {
    const { assertMainnetSession } = await import("../src/adapters/chain-wallet.js");
    holdForSplash();
    const memory = createMemorySession({ accountId: "0.0.1234" });
    const gated = gateSessionUntilSplashRelease(memory);
    expect(gated.kind).toBe("memory");
    expect(assertMainnetSession(gated).kind).toBe("memory");
    const spread = { ...gated };
    expect(spread.kind).toBe("memory");
  });

  it("rejects an unknown session kind before any signature", async () => {
    const { signWalletBinding } = await import("../src/lib/wallet-sign.js");
    const { UNKNOWN_WALLET_SESSION_KIND_MESSAGE } = await import("../src/lib/wallet-sign.js");
    const signMessage = vi.fn(async () => ({ signatureMapB64url: "nope" }));
    const session = {
      ...createMemorySession({ accountId: "0.0.1234", signMessage }),
      kind: "other" as never,
    };
    await expect(signWalletBinding(session, testBindingInput("0.0.1234"))).rejects.toThrow(
      UNKNOWN_WALLET_SESSION_KIND_MESSAGE,
    );
    expect(signMessage).not.toHaveBeenCalled();
  });
});
