import { describe, expect, it, vi } from "vitest";
import { EnvelopeKind, encodeEnvelope, type LedgerMessage } from "@gram/protocol";
import { createCommit, encode, mlsMessageEncoder } from "ts-mls";

describe("restored group", () => {
  it("processes the next commit and encrypts after the module reloads", async () => {
    const first = await import("../src/index.js");
    const suite = await first.loadSuite();
    const ctx = first.createSpikeContext(suite);
    const alice = await first.generateDevice(ctx, "testnet", "0.0.1");
    const bob = await first.generateDevice(ctx, "testnet", "0.0.2");
    const head = () => ctx.directory.head();
    let aliceState = await first.openGroup(ctx, alice, false);
    const added = await createCommit({
      context: first.mlsContext(ctx, aliceState, head()),
      state: aliceState,
      extraProposals: await first.addProposals(ctx, aliceState, [bob.publicPackage], head()),
      ratchetTreeExtension: false,
    });
    aliceState = added.newState;
    const bobState = await first.joinFromWelcome({
      ctx,
      welcomeMessage: added.welcome!,
      joiner: bob,
      asOf: head(),
      tree: aliceState.ratchetTree,
    });
    const store = first.memoryKeyStore();
    await first.exportWrappedState(store, bobState);
    const next = await createCommit({
      context: first.mlsContext(ctx, aliceState, head()),
      state: aliceState,
      extraProposals: [],
      ratchetTreeExtension: false,
    });
    const stamp = ctx.directory.timestampOf(head());
    vi.resetModules();
    const second = await import("../src/index.js");
    expect(second).not.toBe(first);
    const restored = await second.importWrappedState(store);
    const message: LedgerMessage = {
      topicId: "0.0.9",
      firstSeq: 1,
      lastSeq: 1,
      consensusTimestamp: stamp,
      payload: encodeEnvelope({
        ver: 1,
        kind: EnvelopeKind.MLS_COMMIT,
        offchain: false,
        body: encode(mlsMessageEncoder, next.commit),
      }),
    };
    const processed = await second.process({
      ctx,
      state: restored,
      topicId: "0.0.9",
      message,
    });
    expect(processed.kind).toBe("newState");
    const again = await second.importWrappedState(store);
    const encrypted = await second.encryptApplication(ctx, again, new Uint8Array([1]), head());
    expect(encrypted.ciphertext.length).toBeGreaterThan(0);
  });
});
