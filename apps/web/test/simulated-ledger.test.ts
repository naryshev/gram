import { beforeEach, describe, expect, it } from "vitest";
import {
  SIMULATED_LEDGER_STORAGE_KEY,
  createBrowserFakeLedger,
  resetBrowserFakeLedgerForTests,
} from "../src/lib/simulated-ledger.js";
import { createSimulatedWalletConnector } from "../src/adapters/simulated-wallet.js";

describe("browser-persisted FakeLedger sync", () => {
  beforeEach(() => {
    resetBrowserFakeLedgerForTests();
    localStorage.clear();
  });

  it("shares directory topic, account keys, and sequence numbers across two ledger handles", async () => {
    await import("../src/polyfills.js");
    const tabA = createBrowserFakeLedger();
    await tabA.ensureReady();
    const alice = await createSimulatedWalletConnector(tabA).connectAccount("0.0.1001");
    const directory = tabA.directoryTopic();
    expect(directory).toBeTruthy();

    const tabB = createBrowserFakeLedger();
    await tabB.ensureReady();
    expect(tabB.directoryTopic()).toBe(directory);
    const bobAccount = await tabB.mirror.getAccount("0.0.1001");
    expect(bobAccount?.keyHex).toBeTruthy();

    const payload = new TextEncoder().encode("cross-tab-bytes");
    const submitted = await tabA.submit(directory!, payload);
    await tabB.reload();
    const seen = await tabB.mirror.getMessages(directory!, { afterSequence: 0 });
    expect(seen.some((message) => message.lastSeq === submitted.lastSeq)).toBe(true);
    expect(alice.accountId).toBe("0.0.1001");
  });

  it("persists ledger state across reload and keeps sequence numbers monotonic", async () => {
    await import("../src/polyfills.js");
    const first = createBrowserFakeLedger();
    await first.ensureReady();
    await createSimulatedWalletConnector(first).connectAccount("0.0.1002");
    const directory = first.directoryTopic()!;
    const submitted = await first.submit(directory, new TextEncoder().encode("before-reload"));
    const firstSeq = submitted.lastSeq;

    resetBrowserFakeLedgerForTests({ keepStorage: true });
    expect(localStorage.getItem(SIMULATED_LEDGER_STORAGE_KEY)).toBeTruthy();
    const reloaded = createBrowserFakeLedger();
    await reloaded.ensureReady();
    expect(reloaded.directoryTopic()).toBe(directory);
    const restored = await reloaded.mirror.getMessages(directory, { afterSequence: 0 });
    expect(restored.at(-1)?.lastSeq).toBe(firstSeq);
    const next = await reloaded.submit(directory, new TextEncoder().encode("after-reload"));
    expect(next.lastSeq).toBeGreaterThan(firstSeq);
  });

  it("notifies a second handle when BroadcastChannel reports a ledger update", async () => {
    await import("../src/polyfills.js");
    const tabA = createBrowserFakeLedger();
    const tabB = createBrowserFakeLedger();
    await tabA.ensureReady();
    await tabB.ensureReady();
    const directory = tabA.directoryTopic()!;
    const seen: number[] = [];
    const stop = tabB.subscribe(() => {
      seen.push(1);
    });
    await tabA.submit(directory, new TextEncoder().encode("ping"));
    await tabB.reload();
    stop();
    const messages = await tabB.mirror.getMessages(directory, { afterSequence: 0 });
    expect(messages.length).toBeGreaterThan(0);
    expect(seen.length).toBeGreaterThan(0);
  });
});
