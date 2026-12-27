import { beforeEach, describe, expect, it } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { createLiveRuntime } from "../src/adapters/runtime.js";
import {
  SIMULATED_SESSION_KEY,
  createSimulatedWalletConnector,
} from "../src/adapters/simulated-wallet.js";
import { createChatService } from "../src/lib/chat-service.js";
import { transferHbar } from "../src/lib/hcs.js";
import { setServerStoragePrefix, createServerRecord, listServers } from "../src/lib/servers.js";
import {
  SIMULATED_LEDGER_STORAGE_KEY,
  SIMULATED_STARTING_TINYBARS,
  createBrowserFakeLedger,
  resetBrowserFakeLedgerForTests,
} from "../src/lib/simulated-ledger.js";
import { createPrefixedLocalBlobStore } from "../src/adapters/blob-store.js";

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

describe("PR #8 review blockers", () => {
  beforeEach(() => {
    resetBrowserFakeLedgerForTests();
    localStorage.clear();
    sessionStorage.clear();
    setServerStoragePrefix("");
  });

  it("B1: simulated ChatService writes sim: keys and never falls back to live storage", async () => {
    await import("../src/polyfills.js");
    localStorage.setItem("gram-inbox:0.0.1001", "0.0.4242");
    localStorage.setItem("gram-threads:0.0.1001", JSON.stringify({ "0.0.1002": "0.0.8888" }));
    const ledger = createBrowserFakeLedger();
    await ledger.ensureReady();
    const session = await createSimulatedWalletConnector(ledger).connectAccount("0.0.1001");
    const chat = createChatService(
      ledger.mirror,
      ledger.directoryTopic(),
      sharedStores(),
      undefined,
      "sim:",
    );
    await chat.ensureReady(session);
    expect(localStorage.getItem("gram-inbox:0.0.1001")).toBe("0.0.4242");
    expect(localStorage.getItem("sim:gram-inbox:0.0.1001")).toMatch(/^0\.0\.\d+$/);
    expect(localStorage.getItem("sim:gram-inbox:0.0.1001")).not.toBe("0.0.4242");
    expect(localStorage.getItem("gram-threads:0.0.1001")).toContain("0.0.8888");
    setServerStoragePrefix("sim:");
    createServerRecord("Sim hall", "0.0.1001");
    expect(listServers()).toHaveLength(1);
    setServerStoragePrefix("");
    expect(listServers()).toHaveLength(0);
    expect(localStorage.getItem("sim:gram-servers")).toBeTruthy();
    expect(localStorage.getItem("gram-servers")).toBeNull();
  });

  it("B1: clearGramLocalData does not resurrect the simulated ledger from memory", async () => {
    await import("../src/polyfills.js");
    const runtime = createLiveRuntime();
    await runtime.activateSimulated?.();
    await runtime.simulatedConnector?.connectAccount("0.0.1001");
    expect(await runtime.mirror.getAccount("0.0.1001")).not.toBeNull();
    await runtime.clearLocalData?.();
    expect(localStorage.getItem(SIMULATED_LEDGER_STORAGE_KEY)).toBeNull();
    const reloaded = createBrowserFakeLedger();
    await reloaded.reload();
    expect(await reloaded.mirror.getAccount("0.0.1001")).toBeNull();
  });

  it("B2: switching accounts on one ChatService clears groups and replays Directory from zero", async () => {
    await import("../src/polyfills.js");
    const ledger = createBrowserFakeLedger();
    await ledger.ensureReady();
    const connector = createSimulatedWalletConnector(ledger);
    const alice = await connector.connectAccount("0.0.1001");
    const bob = await connector.connectAccount("0.0.1002");
    const chat = createChatService(ledger.mirror, ledger.directoryTopic(), sharedStores(), undefined, "sim:");
    await chat.ensureReady(alice);
    await chat.createGroup("Alice Secret Group", []);
    expect(chat.listGroups().map((group) => group.name)).toContain("Alice Secret Group");

    await chat.ensureReady(bob);
    expect(chat.listGroups()).toEqual([]);
    const opened = await chat.openPeer("0.0.1001");
    expect(opened.topicId).toBeTruthy();
    expect(opened.status).toMatch(/simulated local thread/);
    expect(opened.status).not.toMatch(/mainnet thread/);
  });

  it("B3: simulated session account is stored per-tab in sessionStorage", async () => {
    await import("../src/polyfills.js");
    const ledger = createBrowserFakeLedger();
    const connector = createSimulatedWalletConnector(ledger);
    await connector.connectAccount("0.0.1001");
    expect(sessionStorage.getItem(SIMULATED_SESSION_KEY)).toBe("0.0.1001");
    expect(localStorage.getItem(SIMULATED_SESSION_KEY)).toBeNull();
    sessionStorage.setItem(SIMULATED_SESSION_KEY, "0.0.1001");
    await connector.connectAccount("0.0.1002");
    expect(sessionStorage.getItem(SIMULATED_SESSION_KEY)).toBe("0.0.1002");
    expect(localStorage.getItem(SIMULATED_SESSION_KEY)).toBeNull();
  });

  it("B4: concurrent tab submits keep both ops and revisions stay unique", async () => {
    await import("../src/polyfills.js");
    const tabA = createBrowserFakeLedger();
    const tabB = createBrowserFakeLedger();
    await tabA.ensureReady();
    await tabB.ensureReady();
    const directory = tabA.directoryTopic()!;
    await Promise.all([
      tabA.submit(directory, new TextEncoder().encode("from-a")),
      tabB.submit(directory, new TextEncoder().encode("from-b")),
    ]);
    await tabA.reload();
    await tabB.reload();
    const seenA = await tabA.mirror.getMessages(directory, { afterSequence: 0 });
    const seenB = await tabB.mirror.getMessages(directory, { afterSequence: 0 });
    const textsA = seenA.map((message) => new TextDecoder().decode(message.payload));
    const textsB = seenB.map((message) => new TextDecoder().decode(message.payload));
    expect(textsA).toEqual(expect.arrayContaining(["from-a", "from-b"]));
    expect(textsB).toEqual(expect.arrayContaining(["from-a", "from-b"]));
    const snapshot = JSON.parse(localStorage.getItem(SIMULATED_LEDGER_STORAGE_KEY) ?? "{}") as {
      revision?: string;
    };
    expect(snapshot.revision).toMatch(/^\d+:/);
  });

  it("B4: simulated HBAR rejects overdrafts and only writes balances for modified accounts", async () => {
    await import("../src/polyfills.js");
    const ledger = createBrowserFakeLedger();
    await ledger.ensureReady();
    const connector = createSimulatedWalletConnector(ledger);
    const alice = await connector.connectAccount("0.0.1001");
    await connector.connectAccount("0.0.1002");
    await expect(transferHbar(alice, "0.0.1002", SIMULATED_STARTING_TINYBARS + 1n)).rejects.toThrow(
      /more than the simulated wallet balance/,
    );
    const before = JSON.parse(localStorage.getItem(SIMULATED_LEDGER_STORAGE_KEY) ?? "{}") as {
      ops: Array<{ t: string; account?: string }>;
    };
    const balanceOpsBefore = before.ops.filter((op) => op.t === "balance").length;
    await transferHbar(alice, "0.0.1002", 100_000_000n);
    const afterAccount = await ledger.mirror.getAccount("0.0.1001");
    expect(afterAccount?.tinybars).toBe(SIMULATED_STARTING_TINYBARS - 100_000_000n);
    const after = JSON.parse(localStorage.getItem(SIMULATED_LEDGER_STORAGE_KEY) ?? "{}") as {
      ops: Array<{ t: string; account?: string }>;
    };
    const newBalanceOps = after.ops.filter((op) => op.t === "balance").slice(balanceOpsBefore);
    expect(newBalanceOps.map((op) => op.account).sort()).toEqual(["0.0.1001", "0.0.1002"]);
  });

  it("R2: rejects a simulated transfer whose negative rows are not all from the connected account", async () => {
    await import("../src/polyfills.js");
    const { Hbar, TransferTransaction } = await import("@hiero-ledger/sdk");
    const ledger = createBrowserFakeLedger();
    await ledger.ensureReady();
    const connector = createSimulatedWalletConnector(ledger);
    await connector.connectAccount("0.0.1001");
    await connector.connectAccount("0.0.1002");
    await connector.connectAccount("0.0.1003");
    const tx = new TransferTransaction()
      .addHbarTransfer("0.0.1001", Hbar.fromTinybars("-100000000"))
      .addHbarTransfer("0.0.1002", Hbar.fromTinybars("-50000000"))
      .addHbarTransfer("0.0.1003", Hbar.fromTinybars("150000000"));
    await expect(ledger.execute("0.0.1001", tx.toBytes())).rejects.toThrow(
      /debit must come from the connected account/,
    );
  });

  it("stores simulated attachment blobs under the sim: prefix so another handle can read them", async () => {
    const tabA = createPrefixedLocalBlobStore("sim:");
    const tabB = createPrefixedLocalBlobStore("sim:");
    const uploaded = await tabA.uploadAttachment(new TextEncoder().encode("secret"), new Uint8Array(32));
    expect(localStorage.getItem(`sim:blob:${uploaded.blobId}`)).toBeTruthy();
    const downloaded = await tabB.downloadAttachment(uploaded.blobId);
    expect(new TextDecoder().decode(downloaded)).toBe("secret");
  });
});
