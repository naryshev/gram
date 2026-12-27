import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { App } from "../src/App.js";
import type { AppRuntime } from "../src/adapters/runtime.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import { useSession } from "../src/state/session.js";

function stores(): (name: string) => KeyStore {
  const map = new Map<string, KeyStore>();
  return (name) => {
    const existing = map.get(name);
    if (existing) return existing;
    const created = memoryKeyStore();
    map.set(name, created);
    return created;
  };
}

describe("Saved Notes poll dedupe", () => {
  beforeEach(() => {
    useSession.getState().reset();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not duplicate a Saved Note after the 4s poll tick", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const key = PrivateKey.generateED25519();
    const session = createMemorySession({
      accountId: "0.0.100",
      signMessage: async (text) => {
        const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
        return { signatureMapB64url: encodeBase64Url(key.sign(prefix)) };
      },
    });
    const chat = createChatService(
      {
        async getAccount(accountId) {
          return {
            accountId,
            tinybars: 1n,
            hbar: "0",
            keyType: "ED25519",
            keyHex: key.publicKey.toStringRaw(),
          };
        },
        async getMessages() {
          return [];
        },
        async getTransaction() {
          return null;
        },
      },
      null,
      stores(),
      undefined,
      { apiUrl: null },
    );
    await chat.ensureReady(session);
    await chat.openSelf();
    useSession.getState().setSession(session);
    const runtime = {
      projectId: "test",
      directoryTopic: null,
      blobEndpoint: null,
      apiUrl: null,
      connector: {
        async connect() {
          return session;
        },
        async restore() {
          return session;
        },
      },
      mirror: {
        async getAccount(accountId: string) {
          return {
            accountId,
            tinybars: 1n,
            hbar: "0",
            keyType: "ED25519" as const,
            keyHex: key.publicKey.toStringRaw(),
          };
        },
        async getMessages() {
          return [];
        },
        async getTransaction() {
          return null;
        },
      },
      chat,
      blobs: {
        configured: false,
        async uploadAttachment() {
          throw new Error("no blobs");
        },
        async downloadAttachment() {
          throw new Error("no blobs");
        },
      },
      profileProviders: [],
    } as unknown as AppRuntime;

    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/chats/0.0.100"]}>
          <App runtime={runtime} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await user.type(await screen.findByLabelText("Message"), "note to self");
    await user.click(screen.getByRole("button", { name: /send message/i }));
    const log = await screen.findByRole("log", { name: "Messages" });
    expect(await within(log).findAllByText("note to self")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(4000);
    expect(within(log).getAllByText("note to self")).toHaveLength(1);
  });
});
