import { describe, expect, it } from "vitest";
import {
  MAX_BLOB_MLS,
  MAX_ENVELOPE_BYTES,
  decodeEnvelope,
  encodeEnvelope,
  EnvelopeKind,
} from "@gram/protocol";
import { createCommit, encode, mlsMessageEncoder, wireformats, type ClientState } from "ts-mls";
import { decodeWelcomeBody, encodeWelcomeBody } from "@gram/protocol";
import {
  POLICY_EXTENSION_TYPE,
  addProposals,
  buildWelcomeBody,
  createSpikeContext,
  encryptApplication,
  SPIKE_BLOB_ID,
  envelopeKindMatchesMls,
  process,
  frameMlsControl,
  frameWelcome,
  generateDevice,
  joinFromWelcome,
  leafIndicesMatching,
  loadSuite,
  mlsContext,
  offchainPointerMatches,
  openGroup,
  removeProposals,
  type SpikeContext,
} from "../src/index.js";
import { decodeState, encodeState, exportedRatchetTree } from "../src/mls-spike.js";

describe("ts-mls functional spike", () => {
  it("runs generate → group → add → welcome → join → app → remove", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "testnet", "0.0.1");
    const bob = await generateDevice(ctx, "testnet", "0.0.2");
    const carol = await generateDevice(ctx, "testnet", "0.0.3");

    let aliceState = await openGroup(ctx, alice, true);
    expect(
      aliceState.groupContext.extensions.some((ext) => ext.extensionType === POLICY_EXTENSION_TYPE),
    ).toBe(true);

    const before = encodeState(aliceState);
    const proposals = await addProposals(
      ctx,
      aliceState,
      [bob.publicPackage, carol.publicPackage],
      ctx.directory.head(),
    );
    const committed = await createCommit({
      context: mlsContext(ctx, aliceState, ctx.directory.head()),
      state: aliceState,
      extraProposals: proposals,
      ratchetTreeExtension: false,
    });
    aliceState = committed.newState;
    expect(committed.commit.wireformat).toBe(wireformats.mls_private_message);
    expect(committed.welcome).toBeDefined();

    const restored = decodeState(before);
    const processed = await deliver(
      ctx,
      restored,
      EnvelopeKind.MLS_COMMIT,
      encode(mlsMessageEncoder, committed.commit),
    );
    expect(processed.kind).toBe("newState");

    const welcome = committed.welcome;
    if (!welcome) throw new Error("missing welcome");
    const bobState = await joinFromWelcome({
      ctx,
      welcomeMessage: welcome,
      joiner: bob,
      asOf: ctx.directory.head(),
      tree: aliceState.ratchetTree,
    });
    const carolState = await joinFromWelcome({
      ctx,
      welcomeMessage: welcome,
      joiner: carol,
      asOf: ctx.directory.head(),
      tree: aliceState.ratchetTree,
    });

    const plaintext = new TextEncoder().encode("hello");
    const sent = await encryptApplication(ctx, aliceState, plaintext, ctx.directory.head());
    aliceState = sent.state;
    const bobRead = await deliver(ctx, bobState, EnvelopeKind.MLS_APP, sent.ciphertext);
    if (bobRead.kind !== "applicationMessage") throw new Error("expected application message");
    expect(new TextDecoder().decode(bobRead.message)).toBe("hello");

    const carolLeaves = leafIndicesMatching(aliceState, {
      network: "testnet",
      account: carol.account,
      deviceId: carol.deviceId,
    });
    expect(
      leafIndicesMatching(aliceState, {
        network: "testnet",
        account: "0.0.12",
        deviceId: carol.deviceId,
      }),
    ).toEqual([]);
    expect(carolLeaves.length).toBe(1);
    const removed = await createCommit({
      context: mlsContext(ctx, aliceState, ctx.directory.head()),
      state: aliceState,
      extraProposals: removeProposals(carolLeaves),
      ratchetTreeExtension: false,
    });
    aliceState = removed.newState;
    const bobAfter = await deliver(
      ctx,
      bobRead.newState,
      EnvelopeKind.MLS_COMMIT,
      encode(mlsMessageEncoder, removed.commit),
    );
    expect(bobAfter.kind).toBe("newState");

    const afterRemove = await encryptApplication(
      ctx,
      aliceState,
      new TextEncoder().encode("secret"),
      ctx.directory.head(),
    );
    if (bobAfter.kind !== "newState") throw new Error("bob did not apply the remove");
    const bobSees = await deliver(
      ctx,
      bobAfter.newState,
      EnvelopeKind.MLS_APP,
      afterRemove.ciphertext,
    );
    if (bobSees.kind !== "applicationMessage") throw new Error("expected application message");
    expect(new TextDecoder().decode(bobSees.message)).toBe("secret");
    await expect(
      deliver(ctx, carolState, EnvelopeKind.MLS_APP, afterRemove.ciphertext),
    ).rejects.toThrow();
  });

  it("rejects a credential that is not an active gram device", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "testnet", "0.0.1");
    const strangerCtx = createSpikeContext(suite);
    const stranger = await generateDevice(strangerCtx, "testnet", "0.0.9");
    const state = await openGroup(ctx, alice, false);
    await expect(
      addProposals(ctx, state, [stranger.publicPackage], ctx.directory.head()),
    ).rejects.toThrow();
  });

  it("can emit a public handshake when asked, and frames an oversize mls blob", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "testnet", "0.0.1");
    const bob = await generateDevice(ctx, "testnet", "0.0.2");
    const state = await openGroup(ctx, alice, false);
    const proposals = await addProposals(ctx, state, [bob.publicPackage], ctx.directory.head());
    const committed = await createCommit({
      context: mlsContext(ctx, state, ctx.directory.head()),
      state,
      extraProposals: proposals,
      wireAsPublicMessage: true,
      ratchetTreeExtension: false,
    });
    expect(committed.commit.wireformat).toBe(wireformats.mls_public_message);
    const publicCommit = encode(mlsMessageEncoder, committed.commit);
    expect(envelopeKindMatchesMls(EnvelopeKind.MLS_COMMIT, publicCommit)).toBe(false);
    await expect(deliver(ctx, state, EnvelopeKind.MLS_COMMIT, publicCommit)).rejects.toThrow(
      /public MLS messages are rejected/,
    );

    const welcomeBytes = encode(mlsMessageEncoder, committed.welcome!);
    const tree = await exportedRatchetTree(ctx, committed.newState);
    const welcomeBody = buildWelcomeBody({
      topicId: "0.0.9",
      welcome: welcomeBytes,
      tree,
      blobId: SPIKE_BLOB_ID,
    });
    expect(welcomeBody).not.toBeNull();
    const opened = decodeWelcomeBody(welcomeBody!);
    expect(opened?.welcome).toEqual(welcomeBytes);
    expect(
      opened && opened.ratchetTree.length === 59 && opened.ratchetTree.length !== tree.length,
    ).toBe(tree.length + welcomeBytes.length > MAX_ENVELOPE_BYTES);
    if (welcomeBody && welcomeBody.length > MAX_ENVELOPE_BYTES) {
      const framed = frameWelcome({
        topicId: "0.0.9",
        welcome: welcomeBytes,
        tree,
        blobId: SPIKE_BLOB_ID,
      });
      expect(framed).not.toBeNull();
      expect(offchainPointerMatches(framed!, welcomeBody)).toBe(true);
    }
    const big = new Uint8Array(7_000);
    big[0] = 1;
    expect(big.length).toBeLessThanOrEqual(MAX_BLOB_MLS);
    const framed = frameMlsControl(EnvelopeKind.MLS_COMMIT, big, SPIKE_BLOB_ID);
    expect(framed).not.toBeNull();
    expect(decodeEnvelope(framed!)?.offchain).toBe(true);
    expect(offchainPointerMatches(framed!, big)).toBe(true);
    const inline = encodeEnvelope({
      ver: 1,
      kind: EnvelopeKind.MLS_COMMIT,
      offchain: false,
      body: welcomeBytes,
    });
    expect(decodeEnvelope(inline)?.offchain).toBe(false);
    expect(envelopeKindMatchesMls(EnvelopeKind.MLS_COMMIT, welcomeBytes)).toBe(false);
    expect(
      envelopeKindMatchesMls(EnvelopeKind.MLS_COMMIT, encode(mlsMessageEncoder, committed.commit)),
    ).toBe(false);
    expect(
      envelopeKindMatchesMls(EnvelopeKind.MLS_APP, encode(mlsMessageEncoder, committed.commit)),
    ).toBe(false);
    expect(envelopeKindMatchesMls(EnvelopeKind.MLS_WELCOME, welcomeBody!)).toBe(true);
    const trailedWelcome = new Uint8Array(welcomeBytes.length + 1);
    trailedWelcome.set(welcomeBytes);
    expect(
      envelopeKindMatchesMls(
        EnvelopeKind.MLS_WELCOME,
        encodeWelcomeBody({
          topicId: "0.0.9",
          welcome: trailedWelcome,
          ratchetTree: Uint8Array.of(0x42),
        }),
      ),
    ).toBe(false);
    expect(envelopeKindMatchesMls(EnvelopeKind.MLS_COMMIT, welcomeBody!)).toBe(false);
  });
});

let deliverySeq = 0;

function deliver(
  ctx: SpikeContext,
  state: ClientState,
  kind: 0x01 | 0x02 | 0x03,
  body: Uint8Array,
) {
  deliverySeq += 1;
  return process({
    ctx,
    state,
    topicId: "0.0.9",
    message: {
      topicId: "0.0.9",
      firstSeq: deliverySeq,
      lastSeq: deliverySeq,
      consensusTimestamp: ctx.directory.timestampOf(ctx.directory.head()),
      payload: encodeEnvelope({ ver: 1, kind, offchain: false, body }),
    },
  });
}
