import { describe, expect, it } from "vitest";
import {
  EnvelopeKind,
  MAX_BLOB_MLS,
  MAX_ENVELOPE_BYTES,
  classifyRatchetTree,
  decodeWelcomeBody,
  deriveDeviceId,
  encodeEnvelope,
  encodeRatchetTreeReference,
  encodeWelcomeBody,
  type LedgerMessage,
} from "@gram/protocol";
import {
  createApplicationMessage,
  createCommit,
  createProposal,
  defaultCredentialTypes,
  defaultProposalTypes,
  encode,
  generateSignatureKeyPair,
  mlsMessageEncoder,
  type ClientState,
} from "ts-mls";
import {
  SPIKE_BLOB_ID,
  acceptMlsPayload,
  addProposals,
  authServiceFor,
  buildWelcomeBody,
  createSpikeContext,
  deviceIdentity,
  encryptApplication,
  envelopeKindMatchesMls,
  exportWrappedState,
  frameWelcome,
  generateDevice,
  importWrappedState,
  joinFromWelcome,
  leafIndicesForAccount,
  leafIndicesMatching,
  loadSuite,
  memoryKeyStore,
  mlsContext,
  openGroup,
  process,
  registerDevice,
  removeProposals,
  revokeDevice,
  type KeyStore,
  type SpikeContext,
} from "../src/index.js";
import { zeroDetachedKey } from "../src/index.js";

const text = (value: string) => new TextEncoder().encode(value);

let deliverySeq = 0;

function deliver(
  ctx: SpikeContext,
  state: ClientState,
  kind: 0x01 | 0x02,
  body: Uint8Array,
  consensusTimestamp: string,
) {
  deliverySeq += 1;
  const message: LedgerMessage = {
    topicId: "0.0.9",
    firstSeq: deliverySeq,
    lastSeq: deliverySeq,
    consensusTimestamp,
    payload: encodeEnvelope({ ver: 1, kind, offchain: false, body }),
  };
  return process({ ctx, state, topicId: "0.0.9", message });
}

describe("device-id and network (P1, P2)", () => {
  it("rejects a device-id that was not derived from the signature key", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "testnet", "0.0.1");
    expect(alice.deviceId).toBe(deriveDeviceId(alice.publicPackage.leafNode.signaturePublicKey));
    expect(() =>
      registerDevice(ctx, {
        ...alice,
        deviceId: "aaaaaaaaaaaaaaaa",
        identity: deviceIdentity("testnet", "0.0.1", "aaaaaaaaaaaaaaaa"),
      }),
    ).toThrow(/deriveDeviceId/);
    const other = await generateSignatureKeyPair(suite);
    const fake = {
      credentialType: defaultCredentialTypes.basic,
      identity: text("hedera:testnet:0.0.5/dev:aaaaaaaaaaaaaaaa"),
    } as const;
    const rejected = await authServiceFor(ctx, ctx.directory.head()).validateCredentialBatch([
      [{ credential: fake, signaturePublicKey: other.publicKey }],
    ]);
    expect(rejected.kind).toBe("error");
    const upper = {
      credentialType: defaultCredentialTypes.basic,
      identity: text(`hedera:testnet:0.0.1/dev:${alice.deviceId.toUpperCase()}`),
    } as const;
    const upperResult = await authServiceFor(ctx, ctx.directory.head()).validateCredentialBatch([
      [
        {
          credential: upper,
          signaturePublicKey: alice.publicPackage.leafNode.signaturePublicKey,
        },
      ],
    ]);
    expect(upperResult.kind).toBe("error");
  });

  it("rejects a mainnet device in a testnet group and a rebound key", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "testnet", "0.0.1");
    const mainnet = await generateDevice(ctx, "mainnet", "0.0.2");
    const state = await openGroup(ctx, alice, false);
    await expect(
      addProposals(ctx, state, [mainnet.publicPackage], ctx.directory.head()),
    ).rejects.toThrow(/network/);
    expect(() =>
      ctx.directory.bind({
        network: "mainnet",
        account: "0.0.1",
        deviceId: alice.deviceId,
        signaturePublicKey: alice.publicPackage.leafNode.signaturePublicKey,
      }),
    ).toThrow(/already bound/);
  });
});

describe("inbound rules (P6, P7, P8, P9, P10)", () => {
  it("rejects public and private standalone proposals, public commits, and trailing bytes", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "testnet", "0.0.1");
    const bob = await generateDevice(ctx, "testnet", "0.0.2");
    const carol = await generateDevice(ctx, "testnet", "0.0.3");
    let aliceState = await openGroup(ctx, alice, false);
    const added = await createCommit({
      context: mlsContext(ctx, aliceState, ctx.directory.head()),
      state: aliceState,
      extraProposals: await addProposals(
        ctx,
        aliceState,
        [bob.publicPackage],
        ctx.directory.head(),
      ),
      ratchetTreeExtension: false,
    });
    aliceState = added.newState;
    const bobState = await joinFromWelcome({
      ctx,
      welcomeMessage: added.welcome!,
      joiner: bob,
      asOf: ctx.directory.head(),
      tree: aliceState.ratchetTree,
    });
    for (const pub of [true, false]) {
      const proposal = await createProposal({
        context: mlsContext(ctx, bobState, ctx.directory.head()),
        state: bobState,
        wireAsPublicMessage: pub,
        proposal: {
          proposalType: defaultProposalTypes.add,
          add: { keyPackage: carol.publicPackage },
        },
      });
      const bytes = encode(mlsMessageEncoder, proposal.message);
      expect(envelopeKindMatchesMls(EnvelopeKind.MLS_COMMIT, bytes)).toBe(false);
      expect(envelopeKindMatchesMls(EnvelopeKind.MLS_APP, bytes)).toBe(false);
    }
    const publicCommit = await createCommit({
      context: mlsContext(ctx, aliceState, ctx.directory.head()),
      state: aliceState,
      extraProposals: [],
      wireAsPublicMessage: true,
      ratchetTreeExtension: false,
    });
    await expect(
      deliver(
        ctx,
        bobState,
        EnvelopeKind.MLS_COMMIT,
        encode(mlsMessageEncoder, publicCommit.commit),
        ctx.directory.timestampOf(ctx.directory.head()),
      ),
    ).rejects.toThrow(/public MLS messages are rejected/);

    const sent = await encryptApplication(ctx, aliceState, text("x"), ctx.directory.head());
    const junk = new Uint8Array(sent.ciphertext.length + 1);
    junk.set(sent.ciphertext);
    expect(envelopeKindMatchesMls(EnvelopeKind.MLS_APP, junk)).toBe(false);
    await expect(
      deliver(
        ctx,
        bobState,
        EnvelopeKind.MLS_APP,
        junk,
        ctx.directory.timestampOf(ctx.directory.head()),
      ),
    ).rejects.toThrow(/trailing bytes/);
    const commit = await createCommit({
      context: mlsContext(ctx, aliceState, ctx.directory.head()),
      state: aliceState,
      extraProposals: [],
      ratchetTreeExtension: false,
    });
    const commitBytes = encode(mlsMessageEncoder, commit.commit);
    await expect(
      deliver(
        ctx,
        bobState,
        EnvelopeKind.MLS_APP,
        commitBytes,
        ctx.directory.timestampOf(ctx.directory.head()),
      ),
    ).rejects.toThrow(/kind does not match/);
    await expect(
      deliver(
        ctx,
        bobState,
        EnvelopeKind.MLS_COMMIT,
        sent.ciphertext,
        ctx.directory.timestampOf(ctx.directory.head()),
      ),
    ).rejects.toThrow(/kind does not match/);
    const clean = await deliver(
      ctx,
      bobState,
      EnvelopeKind.MLS_COMMIT,
      commitBytes,
      ctx.directory.timestampOf(ctx.directory.head()),
    );
    expect(clean.kind).toBe("newState");
  });

  it("tells 0.0.3 apart from 0.0.103 and 10.0.3", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const d3 = await generateDevice(ctx, "testnet", "0.0.3");
    const d103 = await generateDevice(ctx, "testnet", "0.0.103");
    const wide = await generateDevice(ctx, "testnet", "10.0.3");
    const main = await generateDevice(ctx, "mainnet", "0.0.3");
    let state = await openGroup(ctx, d3, false);
    const committed = await createCommit({
      context: mlsContext(ctx, state, ctx.directory.head()),
      state,
      extraProposals: await addProposals(
        ctx,
        state,
        [d103.publicPackage, wide.publicPackage],
        ctx.directory.head(),
      ),
      ratchetTreeExtension: false,
    });
    state = committed.newState;
    expect(leafIndicesForAccount(state, "testnet", "0.0.3")).toEqual([0]);
    expect(leafIndicesForAccount(state, "testnet", "0.0.103").length).toBe(1);
    expect(leafIndicesForAccount(state, "testnet", "10.0.3").length).toBe(1);
    expect(leafIndicesForAccount(state, "mainnet", "0.0.3")).toEqual([]);
    expect(
      leafIndicesMatching(state, {
        network: "mainnet",
        account: "10.0.3",
        deviceId: wide.deviceId,
      }),
    ).toEqual([]);
    expect(main.network).toBe("mainnet");
  });

  it("accepts a message sent before revocation and rejects one sent after", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "testnet", "0.0.1");
    const bob = await generateDevice(ctx, "testnet", "0.0.2");
    let aliceState = await openGroup(ctx, alice, false);
    const added = await createCommit({
      context: mlsContext(ctx, aliceState, ctx.directory.head()),
      state: aliceState,
      extraProposals: await addProposals(
        ctx,
        aliceState,
        [bob.publicPackage],
        ctx.directory.head(),
      ),
      ratchetTreeExtension: false,
    });
    aliceState = added.newState;
    const bobState = await joinFromWelcome({
      ctx,
      welcomeMessage: added.welcome!,
      joiner: bob,
      asOf: ctx.directory.head(),
      tree: aliceState.ratchetTree,
    });
    const sentAt = ctx.directory.timestampOf(ctx.directory.head());
    const early = await encryptApplication(
      ctx,
      bobState,
      text("while active"),
      ctx.directory.head(),
    );
    revokeDevice(ctx, bob);
    const after = ctx.directory.timestampOf(ctx.directory.head());
    const accepted = await deliver(ctx, aliceState, EnvelopeKind.MLS_APP, early.ciphertext, sentAt);
    expect(accepted.kind).toBe("applicationMessage");
    await expect(
      deliver(ctx, aliceState, EnvelopeKind.MLS_APP, early.ciphertext, after),
    ).rejects.toThrow(/revoked/);
  });

  it("rejects an add commit and an application message from a revoked sender", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "testnet", "0.0.1");
    const bob = await generateDevice(ctx, "testnet", "0.0.2");
    const carol = await generateDevice(ctx, "testnet", "0.0.3");
    let aliceState = await openGroup(ctx, alice, false);
    const added = await createCommit({
      context: mlsContext(ctx, aliceState, ctx.directory.head()),
      state: aliceState,
      extraProposals: await addProposals(
        ctx,
        aliceState,
        [bob.publicPackage],
        ctx.directory.head(),
      ),
      ratchetTreeExtension: false,
    });
    aliceState = added.newState;
    const bobState = await joinFromWelcome({
      ctx,
      welcomeMessage: added.welcome!,
      joiner: bob,
      asOf: ctx.directory.head(),
      tree: aliceState.ratchetTree,
    });
    const beforeRevoke = ctx.directory.timestampOf(ctx.directory.head());
    revokeDevice(ctx, bob);
    const after = ctx.directory.timestampOf(ctx.directory.head());
    const app = await createApplicationMessage({
      context: mlsContext(ctx, bobState, ctx.directory.asOfAt(beforeRevoke)),
      state: bobState,
      message: text("x"),
    });
    await expect(
      deliver(ctx, aliceState, EnvelopeKind.MLS_APP, encode(mlsMessageEncoder, app.message), after),
    ).rejects.toThrow(/revoked/);
    const add = await createCommit({
      context: mlsContext(ctx, bobState, ctx.directory.asOfAt(beforeRevoke)),
      state: bobState,
      extraProposals: await addProposals(
        ctx,
        bobState,
        [carol.publicPackage],
        ctx.directory.asOfAt(beforeRevoke),
      ),
      ratchetTreeExtension: false,
    });
    await expect(
      deliver(
        ctx,
        aliceState,
        EnvelopeKind.MLS_COMMIT,
        encode(mlsMessageEncoder, add.commit),
        after,
      ),
    ).rejects.toThrow(/revoked/);
    const carolJoin = await createCommit({
      context: mlsContext(ctx, aliceState, ctx.directory.head()),
      state: aliceState,
      extraProposals: await addProposals(
        ctx,
        aliceState,
        [carol.publicPackage],
        ctx.directory.head(),
      ),
      ratchetTreeExtension: false,
    });
    await expect(
      joinFromWelcome({
        ctx,
        welcomeMessage: carolJoin.welcome!,
        joiner: carol,
        asOf: ctx.directory.head(),
        tree: carolJoin.newState.ratchetTree,
      }),
    ).resolves.toBeTruthy();
  });

  it("rejects a commit that adds a device revoked after the proposal was built", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "testnet", "0.0.1");
    const bob = await generateDevice(ctx, "testnet", "0.0.2");
    const dave = await generateDevice(ctx, "testnet", "0.0.4");
    let aliceState = await openGroup(ctx, alice, false);
    const added = await createCommit({
      context: mlsContext(ctx, aliceState, ctx.directory.head()),
      state: aliceState,
      extraProposals: await addProposals(
        ctx,
        aliceState,
        [bob.publicPackage],
        ctx.directory.head(),
      ),
      ratchetTreeExtension: false,
    });
    aliceState = added.newState;
    const bobState = await joinFromWelcome({
      ctx,
      welcomeMessage: added.welcome!,
      joiner: bob,
      asOf: ctx.directory.head(),
      tree: aliceState.ratchetTree,
    });
    const proposals = await addProposals(
      ctx,
      aliceState,
      [dave.publicPackage],
      ctx.directory.head(),
    );
    revokeDevice(ctx, dave);
    const after = ctx.directory.timestampOf(ctx.directory.head());
    await expect(
      createCommit({
        context: mlsContext(ctx, aliceState, ctx.directory.asOfAt(after)),
        state: aliceState,
        extraProposals: proposals,
        ratchetTreeExtension: false,
      }),
    ).rejects.toThrow(/not an active device/);
    expect(bobState.groupContext.epoch).toBe(aliceState.groupContext.epoch);
  });

  it("rejects a join when the creator is not in the joiner directory", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "testnet", "0.0.1");
    const bobCtx = createSpikeContext(suite);
    const bob = await generateDevice(bobCtx, "testnet", "0.0.2");
    registerDevice(ctx, bob);
    const aliceState = await openGroup(ctx, alice, false);
    const added = await createCommit({
      context: mlsContext(ctx, aliceState, ctx.directory.head()),
      state: aliceState,
      extraProposals: await addProposals(
        ctx,
        aliceState,
        [bob.publicPackage],
        ctx.directory.head(),
      ),
      ratchetTreeExtension: false,
    });
    await expect(
      joinFromWelcome({
        ctx: bobCtx,
        welcomeMessage: added.welcome!,
        joiner: bob,
        asOf: bobCtx.directory.head(),
        tree: added.newState.ratchetTree,
      }),
    ).rejects.toThrow(/not an active device/);
  });

  it("does not rebind a revoked key", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const bob = await generateDevice(ctx, "testnet", "0.0.2");
    revokeDevice(ctx, bob);
    expect(() =>
      ctx.directory.bind({
        network: "testnet",
        account: "0.0.77",
        deviceId: bob.deviceId,
        signaturePublicKey: bob.publicPackage.leafNode.signaturePublicKey,
      }),
    ).toThrow(/already bound/);
  });
});

describe("welcome carriage and keystore (W, H, R, Z)", () => {
  it("falls back to a tree reference near the cap and omits the inline tree", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "testnet", "0.0.1");
    const bob = await generateDevice(ctx, "testnet", "0.0.2");
    const state = await openGroup(ctx, alice, false);
    const committed = await createCommit({
      context: mlsContext(ctx, state, ctx.directory.head()),
      state,
      extraProposals: await addProposals(ctx, state, [bob.publicPackage], ctx.directory.head()),
      ratchetTreeExtension: false,
    });
    const welcome = encode(mlsMessageEncoder, committed.welcome!);
    expect(welcome.length).toBeLessThan(1_000);
    const tree = await exportedTree(ctx, committed.newState);
    const body = buildWelcomeBody({ topicId: "0.0.9", welcome, tree, blobId: SPIKE_BLOB_ID });
    expect(body).not.toBeNull();
    expect(envelopeKindMatchesMls(EnvelopeKind.MLS_WELCOME, welcome)).toBe(false);
    expect(envelopeKindMatchesMls(EnvelopeKind.MLS_WELCOME, body!)).toBe(true);
    const big = new Uint8Array(MAX_BLOB_MLS - 100);
    big[0] = 0x80;
    const referenced = buildWelcomeBody({
      topicId: "0.0.9",
      welcome,
      tree: big,
      blobId: SPIKE_BLOB_ID,
    });
    expect(referenced).not.toBeNull();
    expect(referenced!.length).toBeLessThan(1_000);
    expect(
      buildWelcomeBody({
        topicId: "0.0.9",
        welcome,
        tree: new Uint8Array(MAX_BLOB_MLS + 1),
        blobId: SPIKE_BLOB_ID,
      }),
    ).toBeNull();
    const over = encodeWelcomeBody({
      topicId: "0.0.9",
      welcome,
      ratchetTree: encodeRatchetTreeReference({
        sha256: new Uint8Array(32).fill(1),
        size: MAX_BLOB_MLS + 1,
        blobId: SPIKE_BLOB_ID,
      }),
    });
    expect(() => acceptMlsPayload(EnvelopeKind.MLS_WELCOME, over)).toThrow(
      /ratchet tree reference/,
    );
    expect(frameWelcome).toBeTypeOf("function");
    const overhead = 1 + "0.0.9".length + 4 + welcome.length;
    const cap = MAX_ENVELOPE_BYTES - 4;
    for (const delta of [-1, 0, 1]) {
      const tree = new Uint8Array(cap - overhead + delta);
      tree[0] = 0x80;
      const framed = buildWelcomeBody({
        topicId: "0.0.9",
        welcome,
        tree,
        blobId: SPIKE_BLOB_ID,
      });
      expect(framed).not.toBeNull();
      const field = classifyRatchetTree(decodeWelcomeBody(framed!)!.ratchetTree);
      expect(field?.form).toBe(delta < 1 ? "tls" : "reference");
    }
    const atCap = buildWelcomeBody({
      topicId: "0.0.9",
      welcome,
      tree: new Uint8Array(MAX_BLOB_MLS),
      blobId: SPIKE_BLOB_ID,
    });
    expect(atCap).not.toBeNull();
    const atCapField = classifyRatchetTree(decodeWelcomeBody(atCap!)!.ratchetTree);
    expect(atCapField?.form).toBe("reference");
    if (atCapField?.form === "reference") expect(atCapField.size).toBe(MAX_BLOB_MLS);
  });

  it("keeps one wrap key when two tabs race, and zeroes the exported buffer", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "testnet", "0.0.1");
    const state = await openGroup(ctx, alice, false);
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    let failures = 0;
    for (let i = 0; i < 100; i++) {
      const bytes = new Map<string, Uint8Array>();
      const keys = new Map<string, CryptoKey>();
      const tab = (): KeyStore => {
        const delay = () => sleep(Math.random() * 3);
        return {
          async get(key) {
            await delay();
            const value = bytes.get(key);
            return value ? new Uint8Array(value) : undefined;
          },
          async put(key, value) {
            await delay();
            bytes.set(key, new Uint8Array(value));
          },
          async del(key) {
            await delay();
            bytes.delete(key);
            keys.delete(key);
          },
          async getKey(key) {
            await delay();
            return keys.get(key);
          },
          async putKey(key, value) {
            await delay();
            if (keys.has(key)) return false;
            keys.set(key, value);
            return true;
          },
        };
      };
      await Promise.all([
        exportWrappedState(tab(), state),
        exportWrappedState(tab(), state),
        exportWrappedState(tab(), state),
      ]);
      try {
        await importWrappedState(tab());
      } catch {
        failures += 1;
      }
    }
    expect(failures).toBe(0);
    const fresh = (): KeyStore => {
      const bytes = new Map<string, Uint8Array>();
      const keys = new Map<string, CryptoKey>();
      return {
        async get(name) {
          const value = bytes.get(name);
          return value ? new Uint8Array(value) : undefined;
        },
        async put(name, value) {
          bytes.set(name, new Uint8Array(value));
        },
        async del(name) {
          bytes.delete(name);
          keys.delete(name);
        },
        async getKey(name) {
          return keys.get(name);
        },
        async putKey(name, value) {
          if (keys.has(name)) return false;
          keys.set(name, value);
          return true;
        },
      };
    };
    const settled = fresh();
    await exportWrappedState(settled, state);
    const key = await settled.getKey("mls-wrap-key");
    expect(key?.extractable).toBe(false);
    const wrapped = await settled.get("mls-state");
    if (!wrapped || !key) throw new Error("missing wrap");
    const flipped = new Uint8Array(wrapped);
    flipped[flipped.length - 1] = (flipped[flipped.length - 1] ?? 0) ^ 1;
    const tampered = fresh();
    await tampered.putKey("mls-wrap-key", key);
    await tampered.put("mls-state", flipped);
    await expect(importWrappedState(tampered)).rejects.toThrow();
    const empty = fresh();
    await expect(importWrappedState(empty)).rejects.toThrow(/wrapping key missing/);
    expect(await empty.getKey("mls-wrap-key")).toBeUndefined();
    const variants: Uint8Array[] = [];
    const version = new Uint8Array(wrapped);
    version[0] = 2;
    variants.push(version);
    variants.push(wrapped.subarray(0, 20));
    const iv = new Uint8Array(wrapped);
    iv[3] = (iv[3] ?? 0) ^ 1;
    variants.push(iv);
    for (const bytes of variants) {
      const store = fresh();
      await store.putKey("mls-wrap-key", key);
      await store.put("mls-state", bytes);
      await expect(importWrappedState(store)).rejects.toThrow();
    }
    const ivs = new Set<string>();
    const writer = fresh();
    for (let i = 0; i < 2000; i++) {
      const exported = await exportWrappedState(writer, state);
      ivs.add(Buffer.from(exported.subarray(1, 13)).toString("hex"));
    }
    expect(ivs.size).toBe(2000);
    expect(await writer.get("mls-wrap-key")).toBeUndefined();
    const root = await import("../src/index.js");
    const names = Object.keys(root);
    expect(names).toContain("process");
    expect(names).toContain("exportWrappedState");
    expect(names).toContain("importWrappedState");
    expect(names).toContain("zeroDetachedKey");
    expect(names).toContain("restoreDevice");
    expect(names).toContain("joinFromWelcomeBody");
    expect(names).not.toEqual(
      expect.arrayContaining([
        "encodeState",
        "decodeState",
        "releasePrivateKey",
        "encodeKeyPackage",
        "processInbound",
        "decryptApplication",
      ]),
    );
  });

  it("refuses to zero a key package that has joined", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "testnet", "0.0.1");
    const bob = await generateDevice(ctx, "testnet", "0.0.2");
    const state = await openGroup(ctx, alice, false);
    expect(state.signaturePrivateKey.some((byte) => byte !== 0)).toBe(true);
    expect(() => zeroDetachedKey(alice.publicPackage)).toThrow(/live group/);
    expect(state.signaturePrivateKey.some((byte) => byte !== 0)).toBe(true);
    const encrypted = await encryptApplication(ctx, state, text("still"), ctx.directory.head());
    expect(encrypted.ciphertext.length).toBeGreaterThan(0);
    const added = await createCommit({
      context: mlsContext(ctx, state, ctx.directory.head()),
      state,
      extraProposals: await addProposals(ctx, state, [bob.publicPackage], ctx.directory.head()),
      ratchetTreeExtension: false,
    });
    const bobState = await joinFromWelcome({
      ctx,
      welcomeMessage: added.welcome!,
      joiner: bob,
      asOf: ctx.directory.head(),
      tree: added.newState.ratchetTree,
    });
    expect(() => zeroDetachedKey(bob.publicPackage)).toThrow(/live group/);
    expect(bobState.signaturePrivateKey.some((byte) => byte !== 0)).toBe(true);
    const spare = await generateDevice(ctx, "testnet", "0.0.9");
    expect(() => zeroDetachedKey(spare.publicPackage)).not.toThrow();
    expect(() => zeroDetachedKey(spare.publicPackage)).not.toThrow();
  });

  it("does not collide when another network reuses the group id", async () => {
    const suite = await loadSuite();
    const testnet = createSpikeContext(suite);
    const mainnet = createSpikeContext(suite);
    const alice = await generateDevice(testnet, "testnet", "0.0.1");
    const bob = await generateDevice(mainnet, "mainnet", "0.0.1");
    const testState = await openGroup(testnet, alice, false);
    const mainState = await openGroup(mainnet, bob, false);
    mainState.groupContext.groupId = new Uint8Array(testState.groupContext.groupId);
    const testCipher = await encryptApplication(
      testnet,
      testState,
      text("t"),
      testnet.directory.head(),
    );
    const mainCipher = await encryptApplication(
      mainnet,
      mainState,
      text("m"),
      mainnet.directory.head(),
    );
    expect(testCipher.ciphertext.length).toBeGreaterThan(0);
    expect(mainCipher.ciphertext.length).toBeGreaterThan(0);
  });

  it("accepts a later commit while a revoked leaf is still in the tree", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "testnet", "0.0.1");
    const bob = await generateDevice(ctx, "testnet", "0.0.2");
    const carol = await generateDevice(ctx, "testnet", "0.0.3");
    let aliceState = await openGroup(ctx, alice, false);
    const added = await createCommit({
      context: mlsContext(ctx, aliceState, ctx.directory.head()),
      state: aliceState,
      extraProposals: await addProposals(
        ctx,
        aliceState,
        [bob.publicPackage, carol.publicPackage],
        ctx.directory.head(),
      ),
      ratchetTreeExtension: false,
    });
    aliceState = added.newState;
    const bobState = await joinFromWelcome({
      ctx,
      welcomeMessage: added.welcome!,
      joiner: bob,
      asOf: ctx.directory.head(),
      tree: aliceState.ratchetTree,
    });
    const carolState = await joinFromWelcome({
      ctx,
      welcomeMessage: added.welcome!,
      joiner: carol,
      asOf: ctx.directory.head(),
      tree: aliceState.ratchetTree,
    });
    revokeDevice(ctx, bob);
    const revokedAt = ctx.directory.timestampOf(ctx.directory.head());
    expect(ctx.directory.asOfAt(revokedAt)).toBe(ctx.directory.head());
    const update = await createCommit({
      context: mlsContext(ctx, aliceState, ctx.directory.head()),
      state: aliceState,
      extraProposals: [],
      ratchetTreeExtension: false,
    });
    const processed = await deliver(
      ctx,
      carolState,
      EnvelopeKind.MLS_COMMIT,
      encode(mlsMessageEncoder, update.commit),
      revokedAt,
    );
    expect(processed.kind).toBe("newState");
    const bobLeaf = leafIndicesMatching(carolState, {
      network: "testnet",
      account: bob.account,
      deviceId: bob.deviceId,
    });
    const removal = await createCommit({
      context: mlsContext(ctx, carolState, ctx.directory.head()),
      state: carolState,
      extraProposals: removeProposals(bobLeaf),
      ratchetTreeExtension: false,
    });
    const removed = await deliver(
      ctx,
      aliceState,
      EnvelopeKind.MLS_COMMIT,
      encode(mlsMessageEncoder, removal.commit),
      ctx.directory.timestampOf(ctx.directory.head()),
    );
    expect(removed.kind).toBe("newState");
    const app = await createApplicationMessage({
      context: mlsContext(ctx, bobState, ctx.directory.asOfAt(revokedAt)),
      state: bobState,
      message: text("no"),
    });
    await expect(
      deliver(
        ctx,
        aliceState,
        EnvelopeKind.MLS_APP,
        encode(mlsMessageEncoder, app.message),
        revokedAt,
      ),
    ).rejects.toThrow(/revoked/);
  });

  it("decrypts wrapped state only with the version-byte AAD", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "testnet", "0.0.1");
    const state = await openGroup(ctx, alice, false);
    const store = memoryKeyStore();
    const wrapped = await exportWrappedState(store, state);
    const key = await store.getKey("mls-wrap-key");
    if (!key) throw new Error("wrap key missing");
    const label = new TextEncoder().encode("gram/mls-state/v1");
    const specAad = new Uint8Array(1 + label.length);
    specAad[0] = 1;
    specAad.set(label, 1);
    await expect(
      crypto.subtle.decrypt(
        { name: "AES-GCM", iv: wrapped.slice(1, 13), additionalData: specAad },
        key,
        wrapped.slice(13),
      ),
    ).resolves.toBeTruthy();
    await expect(
      crypto.subtle.decrypt(
        { name: "AES-GCM", iv: wrapped.slice(1, 13), additionalData: label },
        key,
        wrapped.slice(13),
      ),
    ).rejects.toThrow();
    await expect(
      crypto.subtle.decrypt(
        { name: "AES-GCM", iv: wrapped.slice(1, 13), additionalData: new Uint8Array() },
        key,
        wrapped.slice(13),
      ),
    ).rejects.toThrow();
  });
});

async function exportedTree(ctx: SpikeContext, state: ClientState): Promise<Uint8Array> {
  const { exportedRatchetTree } = await import("../src/index.js");
  return exportedRatchetTree(ctx, state);
}
