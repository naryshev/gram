
import { describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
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

async function walletSession(
  accountId: string,
  signMessage?: (text: string) => Promise<{ signatureMapB64url: string }>,
) {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const wallet = PrivateKey.generateED25519();
  accountKeys.set(accountId, wallet.publicKey.toStringRaw());
  const defaultSign = async (text: string) => {
    const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
    return { signatureMapB64url: encodeBase64Url(wallet.sign(prefix)) };
  };
  return createMemorySession({ accountId, signMessage: signMessage ?? defaultSign });
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

describe("device-link approval loop", () => {
  it("coalesces concurrent ensureReady and 401 DEVICE_NOT_ACTIVE recovery into one prepare and one signMessage", async () => {
    const fake = createFakeV1();
    const base = await walletSession("0.0.9690555");
    let signCalls = 0;
    let releaseSign: (() => void) | null = null;
    const session = createMemorySession({
      accountId: "0.0.9690555",
      signMessage: async (text: string) => {
        signCalls += 1;
        await new Promise<void>((resolve) => {
          releaseSign = resolve;
        });
        return base.signMessage(text);
      },
    });
    let prepares = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname === "/v1/devices/prepare") prepares += 1;
      return fake.fetch(request);
    };
    const chat = createChatService(mirror(), null, sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });

    const first = chat.ensureReady(session);
    await vi.waitFor(() => expect(signCalls).toBe(1));
    const second = chat.ensureReady(session);
    // An authenticated call while the device is unlinked routes 401 DEVICE_NOT_ACTIVE
    // back into device binding; it must join the in-flight prompt, not open another.
    const third = chat.createGroup("Concurrent", []).catch((cause: unknown) => cause);
    const fourth = chat.listFriendRequests().catch((cause: unknown) => cause);
    await tick(100);
    expect(signCalls).toBe(1);
    expect(prepares).toBe(1);

    releaseSign!();
    await first;
    await second;
    await third;
    await fourth;
    expect(signCalls).toBe(1);
    expect(prepares).toBe(1);
  });

  it("retries POST /v1/devices/register after iOS Load failed with the same approved signature and loads friend requests", async () => {
    const fake = createFakeV1();
    let signCalls = 0;
    const base = await walletSession("0.0.9690556");
    const session = createMemorySession({
      accountId: "0.0.9690556",
      signMessage: async (text: string) => {
        signCalls += 1;
        return base.signMessage(text);
      },
    });
    const registerBodies: string[] = [];
    let registerAttempts = 0;
    let friendRequestGets = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === "/v1/devices/register") {
        registerAttempts += 1;
        registerBodies.push(await request.clone().text());
        if (registerAttempts <= 2) throw new TypeError("Load failed");
      }
      if (path === "/v1/friend-requests" && request.method === "GET") friendRequestGets += 1;
      return fake.fetch(request);
    };
    const chat = createChatService(mirror(), null, sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });

    await chat.ensureReady(session);
    expect(signCalls).toBe(1);
    expect(registerAttempts).toBe(3);
    expect(new Set(registerBodies).size).toBe(1);
    await vi.waitFor(() => expect(friendRequestGets).toBeGreaterThan(0));
  });

  it("keeps an approved signature when register still fails, and finishes later without prompting again", async () => {
    const fake = createFakeV1();
    let signCalls = 0;
    const base = await walletSession("0.0.9690557");
    const session = createMemorySession({
      accountId: "0.0.9690557",
      signMessage: async (text: string) => {
        signCalls += 1;
        return base.signMessage(text);
      },
    });
    let registerDown = true;
    const registerBodies: string[] = [];
    let prepares = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === "/v1/devices/prepare") prepares += 1;
      if (path === "/v1/devices/register") {
        registerBodies.push(await request.clone().text());
        if (registerDown) throw new TypeError("Load failed");
      }
      return fake.fetch(request);
    };
    const chat = createChatService(mirror(), null, sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });

    await expect(chat.ensureReady(session)).rejects.toThrow(/Connection interrupted/);
    expect(signCalls).toBe(1);
    expect(registerBodies.length).toBe(3);

    registerDown = false;
    // Background restore later: re-sends the approved signature, no new HashPack prompt.
    await chat.ensureReady(session);
    expect(signCalls).toBe(1);
    expect(prepares).toBe(1);
    expect(registerBodies.length).toBe(4);
    expect(new Set(registerBodies).size).toBe(1);
  });

  it("does not re-prompt HashPack from background retries after the user rejects the signature", async () => {
    const fake = createFakeV1();
    let signCalls = 0;
    let prepares = 0;
    const session = await walletSession("0.0.9690558", async () => {
      signCalls += 1;
      throw new Error("User rejected");
    });
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname === "/v1/devices/prepare") prepares += 1;
      return fake.fetch(request);
    };
    const chat = createChatService(mirror(), null, sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });

    await expect(chat.ensureReady(session)).rejects.toThrow(/Sign the device link request/i);
    expect(signCalls).toBe(1);
    expect(prepares).toBe(1);

    // Mount restore / background ensureReady / polling must not loop the prompt.
    await chat.ensureReady(session).catch(() => undefined);
    await chat.ensureReady(session).catch(() => undefined);
    await chat.pollInbox().catch(() => undefined);
    await chat.refreshFriendRequests().catch(() => undefined);
    await chat.listFriendRequests().catch(() => undefined);
    expect(signCalls).toBe(1);
    expect(prepares).toBe(1);

    // An explicit user action may ask again, exactly once.
    await chat.createGroup("Retry", []).catch(() => undefined);
    expect(signCalls).toBe(2);
  });
});

describe("friend requests after 401 DEVICE_NOT_ACTIVE recovery", () => {
  it("loads GET /v1/friend-requests once the device link completes through recovery", async () => {
    const fake = createFakeV1();
    let allowSign = false;
    const base = await walletSession("0.0.9690559");
    const session = createMemorySession({
      accountId: "0.0.9690559",
      signMessage: async (text: string) => {
        if (!allowSign) throw new Error("dismissed");
        return base.signMessage(text);
      },
    });
    let friendRequestGets = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === "/v1/friend-requests" && request.method === "GET") friendRequestGets += 1;
      return fake.fetch(request);
    };
    const chat = createChatService(mirror(), null, sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await expect(chat.ensureReady(session)).rejects.toThrow(/Sign the device link request/i);
    expect(friendRequestGets).toBe(0);
    allowSign = true;
    await chat.createGroup("Recover", []);
    await vi.waitFor(() => expect(friendRequestGets).toBeGreaterThan(0));
  });
});

describe("stale device-link state across an account switch (B1)", () => {
  it("does not let account A's late register success clear account B's rejection cooldown", async () => {
    const fake = createFakeV1();
    let releaseA: (() => void) | null = null;
    const a = await walletSession("0.0.7100081");
    let bSigns = 0;
    const bBase = await walletSession("0.0.7100082");
    const b = createMemorySession({
      accountId: "0.0.7100082",
      signMessage: async (t: string) => {
        bSigns += 1;
        throw new Error("User rejected");
        return bBase.signMessage(t);
      },
    });
    let holdA = true;
    const fetchImpl: typeof fetch = async (i, init) => {
      const req = new Request(i, init);
      if (new URL(req.url).pathname === "/v1/devices/register") {
        const body = await req.clone().text();
        if (body.includes("0.0.7100081") && holdA) {
          await new Promise<void>((r) => {
            releaseA = r;
          });
        }
      }
      return fake.fetch(req);
    };
    const chat = createChatService(mirror(), null, sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    const pa = chat.ensureReady(a).catch((e: unknown) => e);
    await vi.waitFor(() => expect(releaseA).not.toBeNull());
    // Switch to B, which rejects its HashPack prompt: B is now cooling down.
    await chat.ensureReady(b).catch(() => undefined);
    expect(bSigns).toBe(1);
    expect(chat.deviceLinkPending?.()).toBe(true);
    // A's register succeeds only after the switch.
    holdA = false;
    releaseA!();
    await pa;
    await tick(50);
    expect(chat.deviceLinkPending?.()).toBe(true);
    // Background retries for B must stay blocked by B's cooldown.
    await chat.ensureReady(b).catch(() => undefined);
    await chat.pollInbox().catch(() => undefined);
    await chat.refreshFriendRequests().catch(() => undefined);
    expect(bSigns).toBe(1);
  });

  it("does not let account A's late register failure mark account B as link-pending", async () => {
    const fake = createFakeV1();
    const a = await walletSession("0.0.7100071");
    const b = await walletSession("0.0.7100072");
    let releaseA: (() => void) | null = null;
    const fetchImpl: typeof fetch = async (i, init) => {
      const req = new Request(i, init);
      if (new URL(req.url).pathname === "/v1/devices/register") {
        const body = await req.clone().text();
        if (body.includes("0.0.7100071")) {
          await new Promise<void>((r) => {
            releaseA = r;
          });
          throw new TypeError("Load failed");
        }
      }
      return fake.fetch(req);
    };
    const chat = createChatService(mirror(), null, sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    const pa = chat.ensureReady(a).catch((e: unknown) => e);
    await vi.waitFor(() => expect(releaseA).not.toBeNull());
    // B links normally.
    await chat.ensureReady(b);
    expect(chat.deviceLinkPending?.()).toBe(false);
    releaseA!();
    await pa;
    // Let A's register retries (500ms, 1200ms) run out.
    await tick(6000);
    expect(chat.deviceLinkPending?.()).toBe(false);
  }, 20000);

  it("does not let account A's late signature rejection put account B into cooldown", async () => {
    const fake = createFakeV1();
    let releaseA: (() => void) | null = null;
    let aSigns = 0;
    const a = await walletSession("0.0.7100091", async () => {
      aSigns += 1;
      await new Promise<void>((r) => {
        releaseA = r;
      });
      throw new Error("User rejected");
    });
    let bSigns = 0;
    const bBase = await walletSession("0.0.7100092");
    const b = createMemorySession({
      accountId: "0.0.7100092",
      signMessage: async (t: string) => {
        bSigns += 1;
        return bBase.signMessage(t);
      },
    });
    const chat = createChatService(mirror(), null, sharedStores(), undefined, apiChatOptions(fake));
    const pa = chat.ensureReady(a).catch((e: unknown) => e);
    await vi.waitFor(() => expect(releaseA).not.toBeNull());
    await chat.ensureReady(b);
    expect(bSigns).toBe(1);
    releaseA!();
    await pa;
    expect(aSigns).toBe(1);
    expect(chat.deviceLinkPending?.()).toBe(false);
  });
});

describe("explicit device link is scoped per call (B2)", () => {
  it("keeps a background ensureReady blocked by cooldown while an explicit action is in flight", async () => {
    const fake = createFakeV1();
    const acct = "0.0.7100131";
    let signCalls = 0;
    const s = await walletSession(acct, async () => {
      signCalls += 1;
      throw new Error("User rejected");
    });
    let holdDir = false;
    let releaseDir: (() => void) | null = null;
    const fetchImpl: typeof fetch = async (i, init) => {
      const req = new Request(i, init);
      if (holdDir && new URL(req.url).pathname === "/v1/directory/" + acct) {
        await new Promise<void>((r) => {
          releaseDir = r;
        });
      }
      return fake.fetch(req);
    };
    const chat = createChatService(mirror(), null, sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await chat.ensureReady(s).catch(() => undefined);
    expect(signCalls).toBe(1);
    await chat.ensureReady(s).catch(() => undefined);
    expect(signCalls).toBe(1);

    // Explicit action held on directoryGet BEFORE it reaches signing, so it is in
    // flight (and explicit) while the background ensureReady runs.
    holdDir = true;
    const explicit = chat.sendFriendRequest("0.0.7100133").catch(() => undefined);
    await vi.waitFor(() => expect(releaseDir).not.toBeNull(), { timeout: 3000 });
    const bg = chat.ensureReady(s).catch(() => undefined);
    await tick(100);
    holdDir = false;
    releaseDir!();
    await Promise.allSettled([explicit, bg]);
    await tick(100);
    // Only the explicit action may re-prompt: exactly one extra signature.
    expect(signCalls).toBe(2);

    // Afterwards background callers are still blocked by the cooldown.
    await chat.ensureReady(s).catch(() => undefined);
    await chat.pollInbox().catch(() => undefined);
    expect(signCalls).toBe(2);
  }, 15000);

  it("still lets an explicit action re-prompt after a rejection", async () => {
    const fake = createFakeV1();
    let signCalls = 0;
    const s = await walletSession("0.0.7100141", async () => {
      signCalls += 1;
      throw new Error("User rejected");
    });
    const chat = createChatService(mirror(), null, sharedStores(), undefined, apiChatOptions(fake));
    await chat.ensureReady(s).catch(() => undefined);
    expect(signCalls).toBe(1);
    await chat.sendFriendRequest("0.0.7100142").catch(() => undefined);
    expect(signCalls).toBe(2);
    await chat.createGroup("Again", []).catch(() => undefined);
    expect(signCalls).toBe(3);
    await chat.ensureReady(s).catch(() => undefined);
    expect(signCalls).toBe(3);
  });
});
