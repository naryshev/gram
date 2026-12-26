import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  EnvelopeKind,
  MAX_BLOB_MLS,
  encodeEnvelope,
  encodeRatchetTreeReference,
  encodeWelcomeBody,
  type LedgerMessage,
} from "@gram/protocol";
import { sha256 } from "@noble/hashes/sha2.js";
import { encode, mlsMessageEncoder } from "ts-mls";
import {
  POLICY_EXTENSION_TYPE,
  SPIKE_BLOB_ID,
  addProposals,
  createCommit,
  createSpikeContext,
  decodeRatchetTree,
  encryptApplication,
  exportWrappedState,
  generateDevice,
  importWrappedState,
  joinFromWelcome,
  joinFromWelcomeBody,
  loadSuite,
  memoryKeyStore,
  mlsContext,
  openGroup,
  policyExtension,
  process,
  restoreDevice,
  takeDeviceSecret,
  zeroDetachedKey,
} from "../src/index.js";

const text = (value: string) => new TextEncoder().encode(value);

function ledger(
  kind: 0x01 | 0x02,
  body: Uint8Array,
  consensusTimestamp: string,
  lastSeq: number,
): LedgerMessage {
  return {
    topicId: "0.0.9",
    firstSeq: lastSeq,
    lastSeq,
    consensusTimestamp,
    payload: encodeEnvelope({ ver: 1, kind, offchain: false, body }),
  };
}

async function pair(network: "mainnet" | "testnet" = "testnet") {
  const suite = await loadSuite();
  const ctx = createSpikeContext(suite);
  const alice = await generateDevice(ctx, network, "0.0.1");
  const bob = await generateDevice(ctx, network, "0.0.2");
  const head = () => ctx.directory.head();
  let aliceState = await openGroup(ctx, alice, true);
  const added = await createCommit({
    context: mlsContext(ctx, aliceState, head()),
    state: aliceState,
    extraProposals: await addProposals(ctx, aliceState, [bob.publicPackage], head()),
    ratchetTreeExtension: false,
  });
  aliceState = added.newState;
  const bobState = await joinFromWelcome({
    ctx,
    welcomeMessage: added.welcome!,
    joiner: bob,
    asOf: head(),
    tree: aliceState.ratchetTree,
  });
  return { ctx, alice, bob, aliceState, bobState, added, head };
}

describe("PR #3 review follow-ups", () => {
  it("S-R4-1: a mainnet group processes a later commit and rejects a testnet add", async () => {
    const { ctx, aliceState, bobState, head } = await pair("mainnet");
    const later = await createCommit({
      context: mlsContext(ctx, aliceState, head()),
      state: aliceState,
      extraProposals: [],
      ratchetTreeExtension: false,
    });
    const processed = await process({
      ctx,
      state: bobState,
      topicId: "0.0.9",
      message: ledger(
        EnvelopeKind.MLS_COMMIT,
        encode(mlsMessageEncoder, later.commit),
        ctx.directory.timestampOf(head()),
        1,
      ),
    });
    expect(processed.kind).toBe("newState");

    const eve = await generateDevice(ctx, "testnet", "0.0.3");
    await expect(addProposals(ctx, later.newState, [eve.publicPackage], head())).rejects.toThrow(
      /network/,
    );
  });

  it("N-R4-1: the 0xFF01 policy extension does not carry a network field", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "mainnet", "0.0.1");
    const extension = policyExtension(alice.network, alice.account);
    const payload = JSON.parse(new TextDecoder().decode(extension.extensionData)) as Record<
      string,
      unknown
    >;
    expect(payload).toEqual({
      v: 1,
      owner: "0.0.1",
      admins: ["0.0.1"],
      addPolicy: "admins",
      max: 500,
      maxDevicesPerAccount: 5,
    });
    expect("network" in payload).toBe(false);
    const state = await openGroup(ctx, alice, true);
    const stored = state.groupContext.extensions.find(
      (item) => item.extensionType === POLICY_EXTENSION_TYPE,
    );
    expect(stored && "extensionData" in stored).toBe(true);
    if (stored && "extensionData" in stored && stored.extensionData instanceof Uint8Array) {
      const body = JSON.parse(new TextDecoder().decode(stored.extensionData)) as Record<
        string,
        unknown
      >;
      expect("network" in body).toBe(false);
    }
  });

  it("N-R4-3: join derives the network from the joiner key package, not DeviceMaterial", async () => {
    const { ctx, bob, added, aliceState, head } = await pair("testnet");
    const liar = { ...bob, network: "mainnet" as const };
    const joined = await joinFromWelcome({
      ctx,
      welcomeMessage: added.welcome!,
      joiner: liar,
      asOf: head(),
      tree: aliceState.ratchetTree,
    });
    const own = joined.ratchetTree[joined.privatePath.leafIndex * 2];
    expect(own && own.nodeType === 1).toBe(true);
    if (own && own.nodeType === 1 && "identity" in own.leaf.credential) {
      expect(new TextDecoder().decode(own.leaf.credential.identity)).toBe(bob.identity);
    }
  });

  it("exports zeroDetachedKey and refuses a package attached to a live group", async () => {
    const root = await import("../src/index.js");
    expect(typeof root.zeroDetachedKey).toBe("function");
    const { alice, aliceState } = await pair("testnet");
    expect(() => zeroDetachedKey(alice.publicPackage)).toThrow(/live group/);
    expect(aliceState.signaturePrivateKey.some((byte) => byte !== 0)).toBe(true);
    const spareCtx = createSpikeContext(await loadSuite());
    const spare = await generateDevice(spareCtx, "testnet", "0.0.9");
    expect(() => zeroDetachedKey(spare.publicPackage)).not.toThrow();
  });

  it("treats a redelivered (topicId, lastSeq) as a no-op", async () => {
    const { ctx, aliceState, bobState, head } = await pair("testnet");
    const sent = await encryptApplication(ctx, aliceState, text("once"), head());
    const message = ledger(
      EnvelopeKind.MLS_APP,
      sent.ciphertext,
      ctx.directory.timestampOf(head()),
      7,
    );
    const first = await process({ ctx, state: bobState, topicId: "0.0.9", message });
    expect(first.kind).toBe("applicationMessage");
    if (first.kind !== "applicationMessage") throw new Error("expected application");
    const second = await process({
      ctx,
      state: first.newState,
      topicId: "0.0.9",
      message,
    });
    expect(second.kind).toBe("newState");
    if (second.kind !== "newState") throw new Error("expected duplicate no-op");
    expect(second.newState).toBe(first.newState);
    const again = await encryptApplication(ctx, first.newState, text("still"), head());
    expect(again.ciphertext.length).toBeGreaterThan(0);
  });

  it("lets two members on one context process the same (topicId, lastSeq)", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "testnet", "0.0.1");
    const bob = await generateDevice(ctx, "testnet", "0.0.2");
    const carol = await generateDevice(ctx, "testnet", "0.0.3");
    const head = () => ctx.directory.head();
    let aliceState = await openGroup(ctx, alice, false);
    const added = await createCommit({
      context: mlsContext(ctx, aliceState, head()),
      state: aliceState,
      extraProposals: await addProposals(
        ctx,
        aliceState,
        [bob.publicPackage, carol.publicPackage],
        head(),
      ),
      ratchetTreeExtension: false,
    });
    aliceState = added.newState;
    const bobState = await joinFromWelcome({
      ctx,
      welcomeMessage: added.welcome!,
      joiner: bob,
      asOf: head(),
      tree: aliceState.ratchetTree,
    });
    const carolState = await joinFromWelcome({
      ctx,
      welcomeMessage: added.welcome!,
      joiner: carol,
      asOf: head(),
      tree: aliceState.ratchetTree,
    });
    const sent = await encryptApplication(ctx, aliceState, text("both"), head());
    const message = ledger(
      EnvelopeKind.MLS_APP,
      sent.ciphertext,
      ctx.directory.timestampOf(head()),
      10,
    );
    const bobRead = await process({ ctx, state: bobState, topicId: "0.0.9", message });
    const carolRead = await process({ ctx, state: carolState, topicId: "0.0.9", message });
    expect(bobRead.kind).toBe("applicationMessage");
    expect(carolRead.kind).toBe("applicationMessage");
    if (bobRead.kind !== "applicationMessage" || carolRead.kind !== "applicationMessage") {
      throw new Error("expected both members to decrypt");
    }
    expect(new TextDecoder().decode(bobRead.message)).toBe("both");
    expect(new TextDecoder().decode(carolRead.message)).toBe("both");
    const bobAgain = await process({
      ctx,
      state: bobRead.newState,
      topicId: "0.0.9",
      message,
    });
    expect(bobAgain.kind).toBe("newState");
    if (bobAgain.kind !== "newState") throw new Error("expected duplicate no-op");
    expect(bobAgain.newState).toBe(bobRead.newState);
  });

  it("rejects ratchetTreeExtension: true on the crypto createCommit API", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "testnet", "0.0.1");
    const state = await openGroup(ctx, alice, false);
    await expect(
      createCommit({
        context: mlsContext(ctx, state, ctx.directory.head()),
        state,
        extraProposals: [],
        ratchetTreeExtension: true,
      }),
    ).rejects.toThrow(/ratchetTreeExtension/);
    const ok = await createCommit({
      context: mlsContext(ctx, state, ctx.directory.head()),
      state,
      extraProposals: [],
    });
    expect(ok.commit).toBeDefined();
  });

  it("matches the wrapped-state header golden vector", async () => {
    const vector = JSON.parse(
      readFileSync(new URL("../vectors/wrapped-state-header.json", import.meta.url), "utf8"),
    ) as {
      versionByte: number;
      ivBytes: number;
      aadHex: string;
      aadWithoutVersionHex: string;
      aadLabel: string;
    };
    const label = new TextEncoder().encode(vector.aadLabel);
    const aad = new Uint8Array(1 + label.length);
    aad[0] = vector.versionByte;
    aad.set(label, 1);
    expect(Buffer.from(aad).toString("hex")).toBe(vector.aadHex);
    expect(Buffer.from(label).toString("hex")).toBe(vector.aadWithoutVersionHex);

    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "testnet", "0.0.1");
    const state = await openGroup(ctx, alice, false);
    const store = memoryKeyStore();
    const wrapped = await exportWrappedState(store, state);
    expect(wrapped[0]).toBe(vector.versionByte);
    expect(wrapped.length).toBeGreaterThan(1 + vector.ivBytes);
    const key = await store.getKey("mls-wrap-key");
    if (!key) throw new Error("wrap key missing");
    await expect(
      crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: wrapped.slice(1, 1 + vector.ivBytes),
          additionalData: aad,
        },
        key,
        wrapped.slice(1 + vector.ivBytes),
      ),
    ).resolves.toBeTruthy();
    await expect(
      crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: wrapped.slice(1, 1 + vector.ivBytes),
          additionalData: label,
        },
        key,
        wrapped.slice(1 + vector.ivBytes),
      ),
    ).rejects.toThrow();
    const restored = await importWrappedState(store);
    expect(restored.groupContext.epoch).toBe(state.groupContext.epoch);
  });
});

describe("restore-capable device API", () => {
  it("reloads persisted device keys, opens, joins, encrypts, and keeps the zeroDetachedKey guard", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "mainnet", "0.0.1");
    const bob = await generateDevice(ctx, "mainnet", "0.0.2");
    const aliceSecret = takeDeviceSecret(alice);
    const bobSecret = takeDeviceSecret(bob);

    const restoredCtx = createSpikeContext(suite);
    const aliceRestored = await restoreDevice(restoredCtx, {
      account: alice.account,
      publicPackage: aliceSecret.publicPackage,
      privatePackage: aliceSecret.privatePackage,
    });
    const bobRestored = await restoreDevice(restoredCtx, {
      account: bob.account,
      publicPackage: bobSecret.publicPackage,
      privatePackage: bobSecret.privatePackage,
    });
    expect(aliceRestored.network).toBe("mainnet");
    expect(aliceRestored.deviceId).toBe(alice.deviceId);
    expect(aliceRestored.identity).toBe(alice.identity);

    const head = () => restoredCtx.directory.head();
    let aliceState = await openGroup(restoredCtx, aliceRestored, true);
    expect(() => zeroDetachedKey(aliceRestored.publicPackage)).toThrow(/live group/);
    const added = await createCommit({
      context: mlsContext(restoredCtx, aliceState, head()),
      state: aliceState,
      extraProposals: await addProposals(
        restoredCtx,
        aliceState,
        [bobRestored.publicPackage],
        head(),
      ),
      ratchetTreeExtension: false,
    });
    aliceState = added.newState;
    const bobState = await joinFromWelcome({
      ctx: restoredCtx,
      welcomeMessage: added.welcome!,
      joiner: bobRestored,
      asOf: head(),
      tree: aliceState.ratchetTree,
    });
    expect(() => zeroDetachedKey(bobRestored.publicPackage)).toThrow(/live group/);

    const sent = await encryptApplication(restoredCtx, aliceState, text("reload"), head());
    const read = await process({
      ctx: restoredCtx,
      state: bobState,
      topicId: "0.0.9",
      message: ledger(
        EnvelopeKind.MLS_APP,
        sent.ciphertext,
        restoredCtx.directory.timestampOf(head()),
        1,
      ),
    });
    expect(read.kind).toBe("applicationMessage");
    if (read.kind === "applicationMessage") {
      expect(new TextDecoder().decode(read.message)).toBe("reload");
    }
  });

  it("joins from a WelcomeBody without a caller-supplied ratchet tree object", async () => {
    const { joinFromWelcomeBody, exportedRatchetTree, buildWelcomeBody, SPIKE_BLOB_ID } =
      await import("../src/index.js");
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
    const welcome = encode(mlsMessageEncoder, added.welcome!);
    const tree = await exportedRatchetTree(ctx, aliceState);
    const body = buildWelcomeBody({
      topicId: "0.0.9",
      welcome,
      tree,
      blobId: SPIKE_BLOB_ID,
    });
    expect(body).not.toBeNull();
    const bobState = await joinFromWelcomeBody({
      ctx,
      welcomeBody: body!,
      joiner: bob,
      asOf: ctx.directory.head(),
    });
    const sent = await encryptApplication(ctx, aliceState, text("body"), ctx.directory.head());
    const read = await process({
      ctx,
      state: bobState,
      topicId: "0.0.9",
      message: ledger(
        EnvelopeKind.MLS_APP,
        sent.ciphertext,
        ctx.directory.timestampOf(ctx.directory.head()),
        2,
      ),
    });
    expect(read.kind).toBe("applicationMessage");
  });

  it("does not alias live keys when a taken secret or restore input is zeroed", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "testnet", "0.0.1");
    const aliceState = await openGroup(ctx, alice, false);
    const taken = takeDeviceSecret(alice);
    expect(taken.privatePackage.signaturePrivateKey).not.toBe(aliceState.signaturePrivateKey);
    taken.privatePackage.initPrivateKey.fill(0);
    taken.privatePackage.hpkePrivateKey.fill(0);
    taken.privatePackage.signaturePrivateKey.fill(0);
    expect(aliceState.signaturePrivateKey.some((byte) => byte !== 0)).toBe(true);
    const encrypted = await encryptApplication(ctx, aliceState, text("live"), ctx.directory.head());
    expect(encrypted.ciphertext.length).toBeGreaterThan(0);

    const spare = await generateDevice(ctx, "testnet", "0.0.9");
    const spareTaken = takeDeviceSecret(spare);
    const spareCopy = new Uint8Array(spareTaken.privatePackage.signaturePrivateKey);
    zeroDetachedKey(spare.publicPackage);
    expect(spareTaken.privatePackage.signaturePrivateKey).toEqual(spareCopy);

    const bob = await generateDevice(ctx, "testnet", "0.0.2");
    const bobSecret = takeDeviceSecret(bob);
    const restored = await restoreDevice(ctx, {
      account: bob.account,
      publicPackage: bobSecret.publicPackage,
      privatePackage: bobSecret.privatePackage,
    });
    bobSecret.privatePackage.initPrivateKey.fill(0);
    bobSecret.privatePackage.hpkePrivateKey.fill(0);
    bobSecret.privatePackage.signaturePrivateKey.fill(0);
    const bobState = await openGroup(ctx, restored, false);
    expect(bobState.signaturePrivateKey.some((byte) => byte !== 0)).toBe(true);
    const bobEncrypted = await encryptApplication(
      ctx,
      bobState,
      text("restored"),
      ctx.directory.head(),
    );
    expect(bobEncrypted.ciphertext.length).toBeGreaterThan(0);
  });

  it("rejects empty, all-zero, and mismatched private packages on restore", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "testnet", "0.0.1");
    const bob = await generateDevice(ctx, "testnet", "0.0.2");
    const aliceSecret = takeDeviceSecret(alice);
    const bobSecret = takeDeviceSecret(bob);
    await expect(
      restoreDevice(ctx, {
        account: alice.account,
        publicPackage: alice.publicPackage,
        privatePackage: {
          initPrivateKey: new Uint8Array(0),
          hpkePrivateKey: new Uint8Array(0),
          signaturePrivateKey: new Uint8Array(0),
        },
      }),
    ).rejects.toThrow(/private/);
    await expect(
      restoreDevice(ctx, {
        account: alice.account,
        publicPackage: alice.publicPackage,
        privatePackage: {
          initPrivateKey: new Uint8Array(32),
          hpkePrivateKey: new Uint8Array(32),
          signaturePrivateKey: new Uint8Array(
            aliceSecret.privatePackage.signaturePrivateKey.length,
          ),
        },
      }),
    ).rejects.toThrow(/private/);
    await expect(
      restoreDevice(ctx, {
        account: alice.account,
        publicPackage: alice.publicPackage,
        privatePackage: bobSecret.privatePackage,
      }),
    ).rejects.toThrow(/signature/);
  });

  it("rejects empty and oversize ratchet trees before decoding", () => {
    expect(() => decodeRatchetTree(new Uint8Array())).toThrow(/ratchet tree/);
    expect(() => decodeRatchetTree(new Uint8Array(MAX_BLOB_MLS + 1))).toThrow(/ratchet tree/);
  });

  it("joins from a 59-byte ratchet-tree reference and rejects bad fetches", async () => {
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
    const welcome = encode(mlsMessageEncoder, added.welcome!);
    const { exportedRatchetTree } = await import("../src/index.js");
    const tree = await exportedRatchetTree(ctx, aliceState);
    const reference = encodeRatchetTreeReference({
      sha256: sha256(tree),
      size: tree.length,
      blobId: SPIKE_BLOB_ID,
    });
    const body = encodeWelcomeBody({
      topicId: "0.0.9",
      welcome,
      ratchetTree: reference,
    });
    await expect(
      joinFromWelcomeBody({
        ctx,
        welcomeBody: body,
        joiner: bob,
        asOf: ctx.directory.head(),
      }),
    ).rejects.toThrow(/off-chain ratchet tree/);
    await expect(
      joinFromWelcomeBody({
        ctx,
        welcomeBody: body,
        joiner: bob,
        asOf: ctx.directory.head(),
        treeBytes: tree.subarray(0, tree.length - 1),
      }),
    ).rejects.toThrow(/size/);
    const flipped = new Uint8Array(tree);
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    await expect(
      joinFromWelcomeBody({
        ctx,
        welcomeBody: body,
        joiner: bob,
        asOf: ctx.directory.head(),
        treeBytes: flipped,
      }),
    ).rejects.toThrow(/hash/);
    const oversize = encodeWelcomeBody({
      topicId: "0.0.9",
      welcome,
      ratchetTree: encodeRatchetTreeReference({
        sha256: sha256(tree),
        size: MAX_BLOB_MLS + 1,
        blobId: SPIKE_BLOB_ID,
      }),
    });
    await expect(
      joinFromWelcomeBody({
        ctx,
        welcomeBody: oversize,
        joiner: bob,
        asOf: ctx.directory.head(),
        treeBytes: tree,
      }),
    ).rejects.toThrow(/reference/);
    const joined = await joinFromWelcomeBody({
      ctx,
      welcomeBody: body,
      joiner: bob,
      asOf: ctx.directory.head(),
      treeBytes: tree,
    });
    expect(joined.groupContext.epoch).toBe(aliceState.groupContext.epoch);
  });
});
