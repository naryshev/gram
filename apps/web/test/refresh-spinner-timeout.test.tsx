import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { setRefreshTimeoutMsForTests } from "../src/components/AppShell.js";
import {
  CONNECTION_INTERRUPTED_MESSAGE,
  createChatService,
} from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { useSession } from "../src/state/session.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

function stubViewport(mobile: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: mobile && query.includes("max-width: 767px"),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

const never = <T,>() => new Promise<T>(() => {});

const bubble = (from: string, text: string) =>
  ({ id: "m-" + from + "-" + text, from, text, sentAt: "2026-12-28T00:00:00Z" }) as never;

async function waitForRefreshIdle() {
  await waitFor(() => {
    const refresh = screen.getByRole("button", { name: "Refresh chats" });
    expect(refresh).toHaveAttribute("aria-busy", "false");
    expect(refresh).not.toBeDisabled();
  });
}

describe("refresh spinner hard timeout", () => {
  beforeEach(() => {
    useSession.getState().reset();
    stubViewport(true);
    setRefreshTimeoutMsForTests(40);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  afterEach(() => {
    setRefreshTimeoutMsForTests(null);
  });

  it("clears the spinner when ensureReady hangs and lets the next tap run", async () => {
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    const runtime = composerRuntime();
    let calls = 0;
    vi.spyOn(runtime.chat, "ensureReady").mockImplementation(async () => {
      calls += 1;
      if (calls === 1) await never();
    });
    renderApp("/chats", runtime);
    const user = userEvent.setup();
    const refresh = await screen.findByRole("button", { name: "Refresh chats" });
    await user.click(refresh);
    await waitFor(() => expect(refresh).toHaveAttribute("aria-busy", "true"));

    await waitForRefreshIdle();
    await waitFor(() =>
      expect(document.querySelector(".refresh-live")).toHaveTextContent(/timed out/i),
    );

    await user.click(refresh);
    await waitFor(() => expect(calls).toBeGreaterThanOrEqual(2));
    await waitForRefreshIdle();
  });

  it("clears the spinner when refreshAll hangs and lets the next tap run", async () => {
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    const runtime = composerRuntime();
    let calls = 0;
    vi.spyOn(runtime.chat, "refreshAll").mockImplementation(async () => {
      calls += 1;
      if (calls === 1) await never();
    });
    renderApp("/chats", runtime);
    const user = userEvent.setup();
    const refresh = await screen.findByRole("button", { name: "Refresh chats" });
    await user.click(refresh);
    await waitFor(() => expect(refresh).toHaveAttribute("aria-busy", "true"));
    await waitForRefreshIdle();

    await user.click(refresh);
    await waitFor(() => expect(calls).toBeGreaterThanOrEqual(2));
    await waitForRefreshIdle();
  });

  it("clears the spinner when a signed-out connector.restore hangs and lets the next tap run", async () => {
    const runtime = composerRuntime();
    let hold = false;
    let restoreCalls = 0;
    vi.spyOn(runtime.connector, "restore").mockImplementation(() => {
      if (!hold) return Promise.resolve(null);
      restoreCalls += 1;
      if (restoreCalls === 1) return never();
      return Promise.resolve(null);
    });
    renderApp("/chats", runtime);
    const user = userEvent.setup();
    const refresh = await screen.findByRole("button", { name: "Refresh chats" });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    hold = true;
    await user.click(refresh);
    await waitFor(() => expect(refresh).toHaveAttribute("aria-busy", "true"));
    await waitForRefreshIdle();

    await user.click(refresh);
    await waitFor(() => expect(restoreCalls).toBeGreaterThanOrEqual(2));
    await waitForRefreshIdle();
  });

  it("does not let a timed-out refresh write the previous account after a wallet switch", async () => {
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1111" }));
    const runtime = composerRuntime();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(runtime.chat, "pollInbox").mockImplementation(async () => {
      await gate;
      return [];
    });
    vi.spyOn(runtime.chat, "loadThread").mockImplementation(async (peer: string) => [
      bubble(peer, "A-secret from " + peer),
    ]);
    renderApp("/chats", runtime);
    const user = userEvent.setup();
    const refresh = await screen.findByRole("button", { name: "Refresh chats" });
    await user.click(refresh);
    await waitFor(() => expect(refresh).toHaveAttribute("aria-busy", "true"));
    await waitForRefreshIdle();

    await act(async () => {
      useSession.getState().reset();
      useSession.getState().setSession(createMemorySession({ accountId: "0.0.2222" }));
      useSession.getState().setThread("0.0.3333", [bubble("0.0.3333", "B dm")]);
    });

    await act(async () => {
      release();
      await new Promise((r) => setTimeout(r, 40));
    });

    const state = useSession.getState();
    expect(state.session?.accountId).toBe("0.0.2222");
    expect(state.threads["0.0.1111"]).toBeUndefined();
    expect(state.threads["0.0.3333"]?.map((m) => m.text)).toEqual(["B dm"]);
    expect(refresh).toHaveAttribute("aria-busy", "false");
  });

  it("does not let a timed-out refresh clear a newer refresh spinner or write late threads", async () => {
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    const runtime = composerRuntime();
    let releaseFirst: () => void = () => {};
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let releaseSecond: () => void = () => {};
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let polls = 0;
    vi.spyOn(runtime.chat, "pollInbox").mockImplementation(async () => {
      polls += 1;
      if (polls === 1) await firstGate;
      else await secondGate;
      return [];
    });
    vi.spyOn(runtime.chat, "loadThread").mockImplementation(async (peer: string) => [
      bubble(peer, polls === 1 ? "late-first" : "second"),
    ]);
    renderApp("/chats", runtime);
    const user = userEvent.setup();
    const refresh = await screen.findByRole("button", { name: "Refresh chats" });
    await user.click(refresh);
    await waitFor(() => expect(refresh).toHaveAttribute("aria-busy", "true"));
    await waitForRefreshIdle();

    await user.click(refresh);
    await waitFor(() => expect(refresh).toHaveAttribute("aria-busy", "true"));

    await act(async () => {
      releaseFirst();
      await new Promise((r) => setTimeout(r, 30));
    });
    // The abandoned first refresh must not stop the newer refresh's spinner.
    expect(refresh).toHaveAttribute("aria-busy", "true");

    await act(async () => {
      releaseSecond();
    });
    await waitForRefreshIdle();
  });

  it("asks ensureReady not to open an interactive device-link signature", async () => {
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    const runtime = composerRuntime();
    const ensure = vi.spyOn(runtime.chat, "ensureReady");
    renderApp("/chats", runtime);
    const user = userEvent.setup();
    const refresh = await screen.findByRole("button", { name: "Refresh chats" });
    await user.click(refresh);
    await waitForRefreshIdle();
    expect(ensure).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: "0.0.1234" }),
      { interactiveDeviceLink: false },
    );
  });
});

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
  options: { signMessage?: (text: string) => Promise<{ signatureMapB64url: string }> } = {},
) {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const wallet = PrivateKey.generateED25519();
  accountKeys.set(accountId, wallet.publicKey.toStringRaw());
  const defaultSign = async (text: string) => {
    const prefix = new TextEncoder().encode("\x19Hedera Signed Message:\n" + text.length + text);
    return { signatureMapB64url: encodeBase64Url(wallet.sign(prefix)) };
  };
  return createMemorySession({
    accountId,
    signMessage: options.signMessage ?? defaultSign,
  });
}

describe("passive refresh does not wait on HashPack signMessage", () => {
  it("skips interactive signing when the local device is not linked", async () => {
    const fake = createFakeV1();
    let signCalls = 0;
    const session = await walletSession("0.0.5555", {
      signMessage: async () => {
        signCalls += 1;
        await never();
        return { signatureMapB64url: "" };
      },
    });
    const chat = createChatService(mirror(), null, sharedStores(), undefined, apiChatOptions(fake));
    await chat.ensureReady(session, { interactiveDeviceLink: false });
    expect(signCalls).toBe(0);
    expect(chat.deviceLinkPending?.()).toBe(true);
    await chat.refreshAll();
    expect(signCalls).toBe(0);
  });
});

describe("transient Load failed retry", () => {
  it("retries a transient TypeError Load failed once and succeeds", async () => {
    const fake = createFakeV1();
    const session = await walletSession("0.0.7777");
    let failures = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.startsWith("/v1/") && failures === 0) {
        failures += 1;
        throw new TypeError("Load failed");
      }
      return fake.fetch(request);
    };
    const chat = createChatService(mirror(), null, sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await chat.ensureReady(session);
    expect(failures).toBe(1);
  });

  it("surfaces the connection-interrupted message when Load failed persists", async () => {
    const fake = createFakeV1();
    const session = await walletSession("0.0.7778");
    let attempts = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.startsWith("/v1/")) {
        attempts += 1;
        throw new TypeError("Load failed");
      }
      return fake.fetch(request);
    };
    const chat = createChatService(mirror(), null, sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await expect(chat.ensureReady(session)).rejects.toThrow(CONNECTION_INTERRUPTED_MESSAGE);
    expect(attempts).toBe(2);
  });
});

