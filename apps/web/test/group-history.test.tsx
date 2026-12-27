import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { App } from "../src/App.js";
import type { AppRuntime } from "../src/adapters/runtime.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { useSession } from "../src/state/session.js";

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

function createFakeLedger() {
  const topics = new Map<string, Array<{ payload: Uint8Array; consensusTimestamp: string }>>();
  const entities = new Map<string, string>();
  let nextTopic = 8000;
  let nextTx = 1;
  let clock = 0;
  const ledger = {
    mirror: null as unknown as MirrorClient,
    async execute(accountId: string, bytes: Uint8Array) {
      const { TopicCreateTransaction, TopicMessageSubmitTransaction, Transaction } = await import(
        "@hiero-ledger/sdk"
      );
      const tx = Transaction.fromBytes(new Uint8Array(bytes));
      const transactionId = `${accountId}@${1_700_000_000 + nextTx}.00000000${nextTx}`;
      nextTx += 1;
      if (tx instanceof TopicCreateTransaction) {
        const topicId = `0.0.${nextTopic++}`;
        topics.set(topicId, []);
        entities.set(transactionId, topicId);
      } else if (tx instanceof TopicMessageSubmitTransaction) {
        const topicId = tx.topicId?.toString() ?? "";
        const message = tx.message;
        const payload = message instanceof Uint8Array ? message : new Uint8Array(message ?? []);
        const list = topics.get(topicId) ?? [];
        clock += 1;
        list.push({
          payload,
          consensusTimestamp: `${Math.floor(Date.now() / 1000)}.${String(clock).padStart(9, "0")}`,
        });
        topics.set(topicId, list);
      }
      return { transactionId };
    },
  };
  ledger.mirror = {
    async getAccount(accountId) {
      const keyHex = accountKeys.get(accountId);
      if (!keyHex) return null;
      return { accountId, tinybars: 500_000_000n, hbar: "5", keyType: "ED25519", keyHex };
    },
    async getMessages(topicId, options = {}) {
      const rows = topics.get(topicId) ?? [];
      const after = options.afterSequence ?? 0;
      return rows.flatMap((row, index) => {
        const sequence = index + 1;
        if (sequence <= after) return [];
        return [
          {
            topicId,
            firstSeq: sequence,
            lastSeq: sequence,
            consensusTimestamp: row.consensusTimestamp,
            payload: row.payload,
          },
        ];
      });
    },
    async getTransaction(transactionId) {
      const entityId = entities.get(transactionId) ?? null;
      if (!entityId) return null;
      return {
        transactionId,
        entityId,
        consensusTimestamp: `${Math.floor(Date.now() / 1000)}.000000000`,
        result: "SUCCESS",
        transfers: [],
      };
    },
  };
  return ledger;
}

async function walletSession(accountId: string, ledger: ReturnType<typeof createFakeLedger>) {
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const wallet = PrivateKey.generateED25519();
  accountKeys.set(accountId, wallet.publicKey.toStringRaw());
  return createMemorySession({
    accountId,
    signMessage: async (text) => {
      const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
      return { signatureMapB64url: encodeBase64Url(wallet.sign(prefix)) };
    },
    executeTransaction: async (bytes) => ledger.execute(accountId, bytes),
  });
}

function runtimeFor(
  chat: ReturnType<typeof createChatService>,
  session: Awaited<ReturnType<typeof walletSession>>,
  mirror: MirrorClient,
): AppRuntime {
  return {
    projectId: "test",
    directoryTopic: "0.0.77",
    apiUrl: "https://gram.test",
    blobEndpoint: null,
    connector: {
      async connect() {
        return session;
      },
      async restore() {
        return session;
      },
    },
    mirror,
    chat,
    blobs: {
      configured: false,
      async uploadAttachment() {
        throw new Error("no blob store");
      },
      async downloadAttachment() {
        throw new Error("no blob store");
      },
    },
    profileProviders: [],
  };
}

function renderGroup(path: string, runtime: AppRuntime, strict = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <App runtime={runtime} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree);
}

describe("group history across remount and StrictMode", () => {
  beforeEach(() => {
    useSession.getState().reset();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("keeps a real MLS group message after remount and under StrictMode", async () => {
    const fake = createFakeV1();
    await import("../src/polyfills.js");
    const ledger = createFakeLedger();
    const alice = await walletSession("0.0.100", ledger);
    const bob = await walletSession("0.0.200", ledger);
    const carol = await walletSession("0.0.300", ledger);
    const aliceChat = createChatService(ledger.mirror, "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    const bobChat = createChatService(ledger.mirror, "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    const carolChat = createChatService(ledger.mirror, "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    await aliceChat.ensureReady(alice);
    await bobChat.ensureReady(bob);
    await carolChat.ensureReady(carol);
    const group = await aliceChat.createGroup("Crew", ["0.0.200", "0.0.300"]);
    await bobChat.pollInbox();
    await carolChat.pollInbox();
    await aliceChat.sendGroupText(group.id, "hello history");
    const bobGroup = bobChat.listGroups()[0];
    expect(bobGroup).toBeTruthy();

    useSession.getState().setSession(bob);
    const first = renderGroup(`/groups/${bobGroup!.id}`, runtimeFor(bobChat, bob, ledger.mirror));
    expect(await screen.findByText("hello history")).toBeInTheDocument();
    first.unmount();

    const second = renderGroup(`/groups/${bobGroup!.id}`, runtimeFor(bobChat, bob, ledger.mirror));
    expect(await screen.findByText("hello history")).toBeInTheDocument();
    second.unmount();

    useSession.getState().reset();
    useSession.getState().setSession(carol);
    const carolGroup = carolChat.listGroups()[0];
    expect(carolGroup).toBeTruthy();
    renderGroup(`/groups/${carolGroup!.id}`, runtimeFor(carolChat, carol, ledger.mirror), true);
    expect(await screen.findByText("hello history")).toBeInTheDocument();
  }, 15_000);
});
