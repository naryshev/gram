import { describe, expect, it } from "vitest";
import {
  MAX_BLOB_MLS,
  MAX_ENVELOPE_BYTES,
  decodeEnvelope,
  encodeEnvelope,
  EnvelopeKind,
} from "@gram/protocol";
import { createCommit, encode, mlsMessageEncoder, processMessage, wireformats } from "ts-mls";
import {
  POLICY_EXTENSION_TYPE,
  addProposals,
  createSpikeContext,
  decodeState,
  decryptApplication,
  deviceIdFor,
  encodeState,
  encryptApplication,
  SPIKE_BLOB_ID,
  envelopeKindMatchesMls,
  processInbound,
  frameMlsControl,
  generateDevice,
  joinFromWelcome,
  leafIndicesMatching,
  loadSuite,
  mlsContext,
  offchainPointerMatches,
  openGroup,
  removeProposals,
} from "../src/index.js";

describe("ts-mls functional spike", () => {
  it("runs generate → group → add → welcome → join → app → remove", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "0.0.1", deviceIdFor(1, 0));
    const bob = await generateDevice(ctx, "0.0.2", deviceIdFor(2, 0));
    const carol = await generateDevice(ctx, "0.0.3", deviceIdFor(3, 0));

    let aliceState = await openGroup(ctx, alice, true);
    expect(
      aliceState.groupContext.extensions.some((ext) => ext.extensionType === POLICY_EXTENSION_TYPE),
    ).toBe(true);

    const before = encodeState(aliceState);
    const proposals = await addProposals(ctx, aliceState, [bob.publicPackage, carol.publicPackage]);
    const committed = await createCommit({
      context: mlsContext(ctx),
      state: aliceState,
      extraProposals: proposals,
    });
    aliceState = committed.newState;
    expect(committed.commit.wireformat).toBe(wireformats.mls_private_message);
    expect(committed.welcome).toBeDefined();

    const restored = decodeState(before);
    const processed = await processMessage({
      context: mlsContext(ctx),
      state: restored,
      message: committed.commit,
    });
    expect(processed.kind).toBe("newState");

    const welcome = committed.welcome;
    if (!welcome) throw new Error("missing welcome");
    const bobState = await joinFromWelcome({
      ctx,
      welcomeMessage: welcome,
      joiner: bob,
      tree: aliceState.ratchetTree,
    });
    const carolState = await joinFromWelcome({
      ctx,
      welcomeMessage: welcome,
      joiner: carol,
      tree: aliceState.ratchetTree,
    });

    const plaintext = new TextEncoder().encode("hello");
    const sent = await encryptApplication(ctx, aliceState, plaintext);
    aliceState = sent.state;
    const bobRead = await decryptApplication(ctx, bobState, sent.ciphertext);
    expect(new TextDecoder().decode(bobRead.plaintext)).toBe("hello");

    const carolLeaves = leafIndicesMatching(aliceState, "0.0.3/");
    expect(carolLeaves.length).toBe(1);
    const removed = await createCommit({
      context: mlsContext(ctx),
      state: aliceState,
      extraProposals: removeProposals(carolLeaves),
    });
    aliceState = removed.newState;
    const bobAfter = await processMessage({
      context: mlsContext(ctx),
      state: bobRead.state,
      message: removed.commit,
    });
    expect(bobAfter.kind).toBe("newState");

    const afterRemove = await encryptApplication(
      ctx,
      aliceState,
      new TextEncoder().encode("secret"),
    );
    if (bobAfter.kind !== "newState") throw new Error("bob did not apply the remove");
    const bobSees = await decryptApplication(ctx, bobAfter.newState, afterRemove.ciphertext);
    expect(new TextDecoder().decode(bobSees.plaintext)).toBe("secret");
    await expect(decryptApplication(ctx, carolState, afterRemove.ciphertext)).rejects.toThrow();
  });

  it("rejects a credential that is not an active gram device", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "0.0.1", deviceIdFor(1, 0));
    const strangerCtx = createSpikeContext(suite);
    const stranger = await generateDevice(strangerCtx, "0.0.9", deviceIdFor(9, 0));
    const state = await openGroup(ctx, alice, false);
    await expect(addProposals(ctx, state, [stranger.publicPackage])).rejects.toThrow();
  });

  it("can emit a public handshake when asked, and frames an oversize mls blob", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "0.0.1", deviceIdFor(1, 0));
    const bob = await generateDevice(ctx, "0.0.2", deviceIdFor(2, 0));
    const state = await openGroup(ctx, alice, false);
    const proposals = await addProposals(ctx, state, [bob.publicPackage]);
    const committed = await createCommit({
      context: mlsContext(ctx),
      state,
      extraProposals: proposals,
      wireAsPublicMessage: true,
    });
    expect(committed.commit.wireformat).toBe(wireformats.mls_public_message);
    const publicCommit = encode(mlsMessageEncoder, committed.commit);
    expect(envelopeKindMatchesMls(EnvelopeKind.MLS_COMMIT, publicCommit)).toBe(false);
    await expect(processInbound({ ctx, state, message: committed.commit })).rejects.toThrow(
      /public-message commits are rejected/,
    );

    const welcomeBytes = encode(mlsMessageEncoder, committed.welcome!);
    const padded = new Uint8Array(MAX_ENVELOPE_BYTES);
    padded.set(welcomeBytes.subarray(0, Math.min(welcomeBytes.length, padded.length)));
    if (welcomeBytes.length > MAX_ENVELOPE_BYTES) {
      const framed = frameMlsControl(EnvelopeKind.MLS_WELCOME, welcomeBytes, SPIKE_BLOB_ID);
      expect(framed).not.toBeNull();
      expect(offchainPointerMatches(framed!, welcomeBytes)).toBe(true);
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
    expect(
      envelopeKindMatchesMls(EnvelopeKind.MLS_COMMIT, encode(mlsMessageEncoder, committed.commit)),
    ).toBe(false);
    expect(
      envelopeKindMatchesMls(EnvelopeKind.MLS_APP, encode(mlsMessageEncoder, committed.commit)),
    ).toBe(false);
    expect(envelopeKindMatchesMls(EnvelopeKind.MLS_WELCOME, welcomeBytes)).toBe(true);
    expect(envelopeKindMatchesMls(EnvelopeKind.MLS_COMMIT, welcomeBytes)).toBe(false);
  });
});
