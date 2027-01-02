import { describe, expect, it } from "vitest";
import {
  createSpikeContext,
  exportWrappedState,
  generateDevice,
  importWrappedState,
  loadSuite,
  memoryKeyStore,
  takeDeviceSecret,
  type DeviceMaterial,
} from "@gram/crypto";
import {
  defaultCapabilities,
  defaultCredentialTypes,
  encode,
  generateKeyPackageWithKey,
  generateSignatureKeyPair,
  mlsMessageEncoder,
  protocolVersions,
  wireformats,
} from "ts-mls";
import {
  decodeEnvelope,
  encodeEnvelope,
  encodeRatchetTreeReference,
  encodeWelcomeBody,
  EnvelopeKind,
  type LedgerMessage,
} from "@gram/protocol";
import type { ClientState, KeyPackage } from "ts-mls";
import type { CommitPolicy, MlsEngine, OpenDirectResult, SyncMembersResult } from "../src/lib/mls-chat.js";
import type { StoredDevice } from "../src/lib/device-keys.js";

export interface MlsCharacterizationApi {
  createEngine(stored: StoredDevice): Promise<MlsEngine>;
  decodeKeyPackageBytes(bytes: Uint8Array): KeyPackage;
  frameWelcomeForTopic(topicId: string, welcomeBytes: Uint8Array, tree: Uint8Array): Uint8Array;
  peekPrivateMessageEpoch(payload: Uint8Array): { groupId: Uint8Array; epoch: bigint } | null;
  accountsFromWelcomeBody(welcomeBody: Uint8Array): string[];
  accountsFromState(state: ClientState): string[];
  devicesInState(state: ClientState): Set<string>;
  leafIndicesForDevices(state: ClientState, targets: Set<string>): number[];
  sameGroupId(a: ClientState, b: ClientState): boolean;
  peerAccountFromState(state: ClientState, ownAccount: string): string | null;
  isPolicyError(error: unknown): boolean;
}

interface TestDevice extends StoredDevice {
  engine: MlsEngine;
}

const TOPIC = "0.0.9401";
const GROUP_TOPIC = "0.0.9402";

async function makeDevice(account: string): Promise<StoredDevice> {
  const suite = await loadSuite();
  const ctx = createSpikeContext(suite);
  const material = await generateDevice(ctx, "mainnet", account);
  return {
    suite,
    material,
    privatePackage: takeDeviceSecret(material).privatePackage,
  };
}

function bind(
  engines: MlsEngine[],
  devices: Array<{ material: DeviceMaterial }>,
  timestamp = "1700000000.000000001",
): void {
  for (const engine of engines) {
    for (const device of devices) {
      const seq = engine.directory.bind({
        network: "mainnet",
        account: device.material.account,
        deviceId: device.material.deviceId,
        signaturePublicKey: device.material.publicPackage.leafNode.signaturePublicKey,
      });
      engine.directory.note(seq, timestamp);
    }
  }
}

function ledger(topicId: string, seq: number, payload: Uint8Array, ts?: string): LedgerMessage {
  return {
    topicId,
    firstSeq: seq,
    lastSeq: seq,
    consensusTimestamp: ts ?? `1700000000.${String(seq).padStart(9, "0")}`,
    payload,
  };
}

function text(bytes: Uint8Array | null): string | null {
  return bytes ? new TextDecoder().decode(bytes) : null;
}

function signingKeyHex(device: { material: DeviceMaterial }): string {
  return [...device.material.publicPackage.leafNode.signaturePublicKey]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function encodeKeyPackageBytes(keyPackage: DeviceMaterial["publicPackage"]): Uint8Array {
  return encode(mlsMessageEncoder, {
    wireformat: wireformats.mls_key_package,
    version: protocolVersions.mls10,
    keyPackage,
  });
}

async function keyPackageWithIdentity(identity: string): Promise<Uint8Array> {
  const suite = await loadSuite();
  const signatureKeyPair = await generateSignatureKeyPair(suite);
  const generated = await generateKeyPackageWithKey({
    credential: {
      credentialType: defaultCredentialTypes.basic,
      identity: new TextEncoder().encode(identity),
    },
    cipherSuite: suite,
    capabilities: defaultCapabilities(),
    signatureKeyPair,
  });
  return encodeKeyPackageBytes(generated.publicPackage);
}

async function keyPackageSignedBy(
  device: TestDevice,
  credential:
    | { credentialType: typeof defaultCredentialTypes.basic; identity: Uint8Array }
    | { credentialType: typeof defaultCredentialTypes.x509; certificates: Uint8Array[] },
): Promise<Uint8Array> {
  const generated = await generateKeyPackageWithKey({
    credential,
    cipherSuite: device.suite,
    capabilities: defaultCapabilities(),
    signatureKeyPair: {
      publicKey: device.material.publicPackage.leafNode.signaturePublicKey,
      signKey: device.privatePackage.signaturePrivateKey,
    },
  });
  return encodeKeyPackageBytes(generated.publicPackage);
}

async function pair(api: MlsCharacterizationApi): Promise<{
  alice: TestDevice;
  bob: TestDevice;
  opened: OpenDirectResult;
  bobState: ClientState;
}> {
  const aliceStored = await makeDevice("0.0.5001");
  const bobStored = await makeDevice("0.0.5002");
  const alice = { ...aliceStored, engine: await api.createEngine(aliceStored) };
  const bob = { ...bobStored, engine: await api.createEngine(bobStored) };
  bind([alice.engine, bob.engine], [alice, bob]);
  const opened = await alice.engine.openDirect(bob.material);
  const welcome = decodeEnvelope(api.frameWelcomeForTopic(TOPIC, opened.welcomeBytes, opened.tree));
  if (!welcome) throw new Error("welcome envelope");
  const bobState = await bob.engine.joinWelcome(welcome.body, bob.engine.directory.head());
  return { alice, bob, opened, bobState };
}

export function defineMlsCharacterizationTests(api: MlsCharacterizationApi): void {
  describe("MLS characterization", () => {
    it("creates a direct group, frames a Welcome, and lists both accounts", async () => {
      const { alice, bob, opened, bobState } = await pair(api);
      expect(opened.state.groupContext.epoch).toBe(1n);
      expect(alice.engine.listAccounts(opened.state).sort()).toEqual(["0.0.5001", "0.0.5002"]);
      expect(bob.engine.listAccounts(bobState).sort()).toEqual(["0.0.5001", "0.0.5002"]);
      expect(api.sameGroupId(opened.state, bobState)).toBe(true);
      expect(api.peerAccountFromState(opened.state, "0.0.5001")).toBe("0.0.5002");
      expect([...api.devicesInState(opened.state)].sort()).toEqual(
        [`0.0.5001/${alice.material.deviceId}`, `0.0.5002/${bob.material.deviceId}`].sort(),
      );
      const welcome = decodeEnvelope(api.frameWelcomeForTopic(TOPIC, opened.welcomeBytes, opened.tree));
      expect(welcome?.kind).toBe(EnvelopeKind.MLS_WELCOME);
      expect(api.accountsFromWelcomeBody(welcome!.body).sort()).toEqual(["0.0.5001", "0.0.5002"]);
      const peek = api.peekPrivateMessageEpoch(opened.commitEnvelope);
      expect(peek?.epoch).toBe(0n);
      expect(alice.engine.signingKeyHex()).toHaveLength(64);
      expect(api.decodeKeyPackageBytes(alice.engine.encodeOwnKeyPackage()).leafNode.signaturePublicKey).toEqual(
        alice.material.publicPackage.leafNode.signaturePublicKey,
      );
    });

    it("creates an empty group with no commit or Welcome, then a multi-member group", async () => {
      const aliceStored = await makeDevice("0.0.5101");
      const bobStored = await makeDevice("0.0.5102");
      const carolStored = await makeDevice("0.0.5103");
      const alice = await api.createEngine(aliceStored);
      const bob = await api.createEngine(bobStored);
      const carol = await api.createEngine(carolStored);
      bind([alice, bob, carol], [aliceStored, bobStored, carolStored]);

      const empty = await alice.createGroup([]);
      expect(empty.commitEnvelope).toEqual(new Uint8Array());
      expect(empty.welcomeBytes).toEqual(new Uint8Array());
      expect(empty.state.groupContext.epoch).toBe(0n);
      expect(alice.listAccounts(empty.state)).toEqual(["0.0.5101"]);

      const group = await alice.createGroup([bobStored.material, carolStored.material]);
      expect(group.state.groupContext.epoch).toBe(1n);
      expect(alice.listAccounts(group.state).sort()).toEqual(["0.0.5101", "0.0.5102", "0.0.5103"]);
      const welcome = decodeEnvelope(api.frameWelcomeForTopic(GROUP_TOPIC, group.welcomeBytes, group.tree));
      const bobState = await bob.joinWelcome(welcome!.body, bob.directory.head());
      const carolState = await carol.joinWelcome(welcome!.body, carol.directory.head());
      const sent = await alice.encryptBytes(group.state, new TextEncoder().encode("group-hello"));
      expect(sent.state.groupContext.epoch).toBe(1n);
      const bobGot = await bob.decryptApp(bobState, GROUP_TOPIC, ledger(GROUP_TOPIC, 1, sent.envelope));
      const carolGot = await carol.decryptApp(carolState, GROUP_TOPIC, ledger(GROUP_TOPIC, 1, sent.envelope));
      expect(text(bobGot.plaintext)).toBe("group-hello");
      expect(text(carolGot.plaintext)).toBe("group-hello");
      expect(bobGot.sender).toBe("0.0.5101");
      expect(carolGot.sender).toBe("0.0.5101");
    });

    it("adds and removes members, including syncMembers remove-only commits", async () => {
      const aliceStored = await makeDevice("0.0.5201");
      const bobStored = await makeDevice("0.0.5202");
      const carolStored = await makeDevice("0.0.5203");
      const alice = await api.createEngine(aliceStored);
      const bob = await api.createEngine(bobStored);
      const carol = await api.createEngine(carolStored);
      bind([alice, bob, carol], [aliceStored, bobStored, carolStored]);

      const opened = await alice.openDirect(bobStored.material);
      const welcome = decodeEnvelope(api.frameWelcomeForTopic(TOPIC, opened.welcomeBytes, opened.tree));
      let bobState = await bob.joinWelcome(welcome!.body, bob.directory.head());

      await expect(alice.addMembers(opened.state, [])).rejects.toThrow("Choose at least one member to add.");
      await expect(alice.syncMembers(opened.state, [], [])).rejects.toThrow(
        "Choose at least one device to add or remove.",
      );

      const added = await alice.addMembers(opened.state, [carolStored.material]);
      expect(added.state.groupContext.epoch).toBe(2n);
      expect(api.peekPrivateMessageEpoch(added.commitEnvelope)?.epoch).toBe(1n);
      bobState = (await bob.decryptApp(bobState, TOPIC, ledger(TOPIC, 2, added.commitEnvelope))).state;
      expect(bob.listAccounts(bobState).sort()).toEqual(["0.0.5201", "0.0.5202", "0.0.5203"]);
      const carolWelcome = decodeEnvelope(api.frameWelcomeForTopic(TOPIC, added.welcomeBytes, added.tree!));
      const carolState = await carol.joinWelcome(carolWelcome!.body, carol.directory.head());
      expect(carolState.groupContext.epoch).toBe(2n);

      const afterAdd = await alice.encryptBytes(added.state, new TextEncoder().encode("after-add"));
      expect(text((await bob.decryptApp(bobState, TOPIC, ledger(TOPIC, 3, afterAdd.envelope))).plaintext)).toBe(
        "after-add",
      );
      expect(text((await carol.decryptApp(carolState, TOPIC, ledger(TOPIC, 3, afterAdd.envelope))).plaintext)).toBe(
        "after-add",
      );

      await expect(alice.removeAccounts(opened.state, ["0.0.5299"])).rejects.toThrow(
        "That account is not in this group.",
      );
      const removed = await alice.removeAccounts(afterAdd.state, ["0.0.5203"]);
      expect(removed.state.groupContext.epoch).toBe(3n);
      expect(alice.listAccounts(removed.state).sort()).toEqual(["0.0.5201", "0.0.5202"]);

      const bobIndices = api.leafIndicesForDevices(
        opened.state,
        new Set([`0.0.5202/${bobStored.material.deviceId}`]),
      );
      expect(bobIndices).toEqual([1]);
      const syncRemoved: SyncMembersResult = await alice.syncMembers(opened.state, [], bobIndices);
      expect(syncRemoved.welcomeBytes).toBeUndefined();
      expect(syncRemoved.tree).toBeUndefined();
      expect(alice.listAccounts(syncRemoved.state)).toEqual(["0.0.5201"]);
    });

    it("encrypts and decrypts application messages, including empty plaintext", async () => {
      const { alice, bob, opened, bobState } = await pair(api);
      const sent = await alice.engine.encryptBytes(opened.state, new TextEncoder().encode("hello"));
      const decoded = await bob.engine.decryptApp(bobState, TOPIC, ledger(TOPIC, 1, sent.envelope));
      expect(text(decoded.plaintext)).toBe("hello");
      expect(decoded.sender).toBe("0.0.5001");
      expect(decoded.state.groupContext.epoch).toBe(1n);

      const reply = await bob.engine.encryptBytes(decoded.state, new TextEncoder().encode("reply"));
      const aliceGot = await alice.engine.decryptApp(sent.state, TOPIC, ledger(TOPIC, 2, reply.envelope));
      expect(text(aliceGot.plaintext)).toBe("reply");
      expect(aliceGot.sender).toBe("0.0.5002");

      const empty = await alice.engine.encryptBytes(aliceGot.state, new Uint8Array());
      const emptyGot = await bob.engine.decryptApp(decoded.state, TOPIC, ledger(TOPIC, 3, empty.envelope));
      expect(emptyGot.plaintext).toEqual(new Uint8Array());
      expect(emptyGot.sender).toBe("0.0.5001");
    });

    it("requires commits before later-epoch application messages and rejects stale epochs", async () => {
      const { alice, bob, opened, bobState } = await pair(api);
      const carolStored = await makeDevice("0.0.5003");
      const carol = await api.createEngine(carolStored);
      bind([alice.engine, bob.engine, carol], [alice, bob, carolStored]);

      const sent = await alice.engine.encryptBytes(opened.state, new TextEncoder().encode("m1"));
      const bob1 = await bob.engine.decryptApp(bobState, TOPIC, ledger(TOPIC, 1, sent.envelope));
      const added = await alice.engine.addMembers(sent.state, [carolStored.material]);
      const later = await alice.engine.encryptBytes(added.state, new TextEncoder().encode("m2"));

      await expect(bob.engine.decryptApp(bob1.state, TOPIC, ledger(TOPIC, 3, later.envelope))).rejects.toThrow(
        /AEAD decrypt failed/,
      );

      const bob2 = await bob.engine.decryptApp(bob1.state, TOPIC, ledger(TOPIC, 2, added.commitEnvelope));
      expect(bob2.state.groupContext.epoch).toBe(2n);
      const bob3 = await bob.engine.decryptApp(bob2.state, TOPIC, ledger(TOPIC, 3, later.envelope));
      expect(text(bob3.plaintext)).toBe("m2");

      await expect(
        bob.engine.decryptApp(bob3.state, TOPIC, ledger(TOPIC, 4, added.commitEnvelope)),
      ).rejects.toThrow(/epoch too old|Desired gen in the past/);
    });

    it("deduplicates a delivery by topic sequence on the engine context", async () => {
      const { alice, bob, opened, bobState } = await pair(api);
      const sent = await alice.engine.encryptBytes(opened.state, new TextEncoder().encode("once"));
      const first = await bob.engine.decryptApp(bobState, TOPIC, ledger(TOPIC, 1, sent.envelope));
      expect(text(first.plaintext)).toBe("once");
      const replay = await bob.engine.decryptApp(first.state, TOPIC, ledger(TOPIC, 1, sent.envelope));
      expect(replay.plaintext).toBeNull();
      expect(replay.sender).toBeNull();
      expect(replay.state).toBe(first.state);
    });

    it.fails("rejects a replayed delivery after restoring wrapped MLS state", async () => {
      // KNOWN-BUG: engine delivery dedupe is keyed on the engine context, not ClientState, so replaying after wrap/restore returns null instead of letting MLS reject the consumed generation
      const { alice, bob, opened, bobState } = await pair(api);
      const sent = await alice.engine.encryptBytes(opened.state, new TextEncoder().encode("once"));
      const first = await bob.engine.decryptApp(bobState, TOPIC, ledger(TOPIC, 1, sent.envelope));
      expect(text(first.plaintext)).toBe("once");

      const store = memoryKeyStore();
      await exportWrappedState(store, first.state);
      const restored = await importWrappedState(store);
      await expect(
        bob.engine.decryptApp(restored, TOPIC, ledger(TOPIC, 1, sent.envelope)),
      ).rejects.toThrow(/Desired gen in the past/);
    });

    it("round-trips serialized MLS state through wrap and unwrap", async () => {
      const { alice, bob, opened, bobState } = await pair(api);
      const sent = await alice.engine.encryptBytes(opened.state, new TextEncoder().encode("before-reload"));
      const decoded = await bob.engine.decryptApp(bobState, TOPIC, ledger(TOPIC, 1, sent.envelope));
      const store = memoryKeyStore();
      await exportWrappedState(store, decoded.state);
      const restored = await importWrappedState(store);
      expect(restored.groupContext.epoch).toBe(decoded.state.groupContext.epoch);
      expect(api.sameGroupId(restored, decoded.state)).toBe(true);
      const next = await alice.engine.encryptBytes(sent.state, new TextEncoder().encode("after-reload"));
      const got = await bob.engine.decryptApp(restored, TOPIC, ledger(TOPIC, 2, next.envelope));
      expect(text(got.plaintext)).toBe("after-reload");
    });

    it("rejects unbound credentials, revoked senders, and Welcomes at directory sequence 0", async () => {
      const aliceStored = await makeDevice("0.0.5301");
      const bobStored = await makeDevice("0.0.5302");
      const alice = await api.createEngine(aliceStored);
      const bob = await api.createEngine(bobStored);
      await expect(alice.openDirect(bobStored.material)).rejects.toThrow(
        /leaf is not an active device at this directory sequence/,
      );

      bind([alice, bob], [aliceStored, bobStored]);
      const opened = await alice.openDirect(bobStored.material);
      const welcome = decodeEnvelope(api.frameWelcomeForTopic(TOPIC, opened.welcomeBytes, opened.tree));
      await expect(bob.joinWelcome(welcome!.body, 0)).rejects.toThrow(
        /leaf is not an active device at this directory sequence/,
      );
      const bobState = await bob.joinWelcome(welcome!.body, bob.directory.head());
      const sent = await alice.encryptBytes(opened.state, new TextEncoder().encode("m1"));
      const bob1 = await bob.decryptApp(bobState, TOPIC, ledger(TOPIC, 1, sent.envelope));
      const bobSend = await bob.encryptBytes(bob1.state, new TextEncoder().encode("from-bob"));

      alice.directory.revoke({
        network: "mainnet",
        account: bobStored.material.account,
        deviceId: bobStored.material.deviceId,
      });
      const revokeSeq = alice.directory.head();
      alice.directory.note(revokeSeq, "1700000099.000000001");

      const beforeRevoke = await alice.decryptApp(sent.state, TOPIC, {
        topicId: TOPIC,
        firstSeq: 21,
        lastSeq: 21,
        consensusTimestamp: "1700000050.000000001",
        payload: bobSend.envelope,
      });
      expect(text(beforeRevoke.plaintext)).toBe("from-bob");

      await expect(
        alice.decryptApp(sent.state, TOPIC, {
          topicId: TOPIC,
          firstSeq: 20,
          lastSeq: 20,
          consensusTimestamp: "1700000100.000000001",
          payload: bobSend.envelope,
        }),
      ).rejects.toThrow(/sender device is revoked/);
    });

    it("enforces DM and group commit policy for adds and removes", async () => {
      const aliceStored = await makeDevice("0.0.5401");
      const bobStored = await makeDevice("0.0.5402");
      const carolStored = await makeDevice("0.0.5403");
      const daveStored = await makeDevice("0.0.5404");
      const alice = await api.createEngine(aliceStored);
      const bob = await api.createEngine(bobStored);
      const carol = await api.createEngine(carolStored);
      bind([alice, bob, carol], [aliceStored, bobStored, carolStored, daveStored]);

      const opened = await alice.openDirect(bobStored.material);
      const welcome = decodeEnvelope(api.frameWelcomeForTopic(TOPIC, opened.welcomeBytes, opened.tree));
      const bobState = await bob.joinWelcome(welcome!.body, bob.directory.head());
      const dmPolicy: CommitPolicy = { isDm: true, revoked: new Set() };

      const dmAdd = await alice.addMembers(opened.state, [carolStored.material]);
      await expect(
        bob.decryptApp(bobState, TOPIC, ledger(TOPIC, 2, dmAdd.commitEnvelope), dmPolicy),
      ).rejects.toSatisfy(api.isPolicyError);

      const dmRemove = await alice.removeAccounts(opened.state, ["0.0.5402"]);
      await expect(
        bob.decryptApp(bobState, TOPIC, ledger(TOPIC, 3, dmRemove.commitEnvelope), dmPolicy),
      ).rejects.toSatisfy(api.isPolicyError);
      const allowed = await bob.decryptApp(bobState, TOPIC, ledger(TOPIC, 4, dmRemove.commitEnvelope), {
        isDm: true,
        revoked: new Set([`0.0.5402/${bobStored.material.deviceId}`]),
      });
      expect(bob.listAccounts(allowed.state)).toEqual(["0.0.5401"]);

      const group = await alice.createGroup([bobStored.material, carolStored.material]);
      const gWelcome = decodeEnvelope(api.frameWelcomeForTopic(GROUP_TOPIC, group.welcomeBytes, group.tree));
      const bobG = await bob.joinWelcome(gWelcome!.body, bob.directory.head());
      const groupPolicy: CommitPolicy = { isDm: false, revoked: new Set() };

      const nonAdminAdd = await bob.addMembers(bobG, [daveStored.material]);
      await expect(
        alice.decryptApp(group.state, GROUP_TOPIC, ledger(GROUP_TOPIC, 1, nonAdminAdd.commitEnvelope), groupPolicy),
      ).rejects.toSatisfy(api.isPolicyError);

      const nonAdminRemove = await bob.removeAccounts(bobG, ["0.0.5403"]);
      await expect(
        alice.decryptApp(
          group.state,
          GROUP_TOPIC,
          ledger(GROUP_TOPIC, 2, nonAdminRemove.commitEnvelope),
          groupPolicy,
        ),
      ).rejects.toSatisfy(api.isPolicyError);

      const adminAdd = await alice.addMembers(group.state, [daveStored.material]);
      const bobAfterAdmin = await bob.decryptApp(
        bobG,
        GROUP_TOPIC,
        ledger(GROUP_TOPIC, 3, adminAdd.commitEnvelope),
        groupPolicy,
      );
      expect(bob.listAccounts(bobAfterAdmin.state).sort()).toEqual([
        "0.0.5401",
        "0.0.5402",
        "0.0.5403",
        "0.0.5404",
      ]);

      const adminRemove = await alice.removeAccounts(group.state, ["0.0.5403"]);
      const bobAfterRemove = await bob.decryptApp(
        bobG,
        GROUP_TOPIC,
        ledger(GROUP_TOPIC, 4, adminRemove.commitEnvelope),
        groupPolicy,
      );
      expect(bob.listAccounts(bobAfterRemove.state).sort()).toEqual(["0.0.5401", "0.0.5402"]);
    });

    it("covers Welcome, KeyPackage, envelope, and decrypt error paths", async () => {
      const { alice, bob, opened, bobState } = await pair(api);

      expect(() => api.decodeKeyPackageBytes(new Uint8Array([1, 2, 3]))).toThrow(/KeyPackage did not decode/);
      expect(() => api.decodeKeyPackageBytes(alice.engine.encodeOwnKeyPackage().subarray(0, 10))).toThrow(
        /Data length exceeds buffer/,
      );
      const trailingKp = new Uint8Array(alice.engine.encodeOwnKeyPackage().length + 1);
      trailingKp.set(alice.engine.encodeOwnKeyPackage());
      expect(() => api.decodeKeyPackageBytes(trailingKp)).toThrow(/trailing bytes/);

      const imported = await alice.engine.importPeer({
        account: bob.material.account,
        deviceId: bob.material.deviceId,
        deviceSigningKeyHex: signingKeyHex(bob),
        keyPackage: bob.engine.encodeOwnKeyPackage(),
      });
      expect(imported.identity).toBe(`hedera:mainnet:${bob.material.account}/dev:${bob.material.deviceId}`);

      await expect(bob.engine.joinWelcome(new Uint8Array([1, 2, 3]), 1)).rejects.toThrow(
        /Welcome body did not decode/,
      );
      const trailingWelcome = new Uint8Array(opened.welcomeBytes.length + 1);
      trailingWelcome.set(opened.welcomeBytes);
      await expect(
        bob.engine.joinWelcome(
          encodeWelcomeBody({ topicId: TOPIC, welcome: trailingWelcome, ratchetTree: opened.tree }),
          bob.engine.directory.head(),
        ),
      ).rejects.toThrow(/trailing bytes/);
      await expect(
        bob.engine.joinWelcome(
          encodeWelcomeBody({
            topicId: TOPIC,
            welcome: alice.engine.encodeOwnKeyPackage(),
            ratchetTree: opened.tree,
          }),
          bob.engine.directory.head(),
        ),
      ).rejects.toThrow(/bytes are not a Welcome/);

      const reference = encodeRatchetTreeReference({
        sha256: new Uint8Array(32),
        size: opened.tree.length,
        blobId: "AAAAAAAAAAAAAAAAAAAAAA",
      });
      await expect(
        bob.engine.joinWelcome(
          encodeWelcomeBody({ topicId: TOPIC, welcome: opened.welcomeBytes, ratchetTree: reference }),
          bob.engine.directory.head(),
        ),
      ).rejects.toThrow(/off-chain ratchet tree/);

      expect(() => api.frameWelcomeForTopic(TOPIC, new Uint8Array(7000), opened.tree)).toThrow(
        /too large to send inline/,
      );
      expect(api.accountsFromWelcomeBody(new Uint8Array([1, 2, 3]))).toEqual([]);
      expect(api.peekPrivateMessageEpoch(new Uint8Array([9, 9, 9]))).toBeNull();

      const garbage = await bob.engine.decryptApp(bobState, TOPIC, ledger(TOPIC, 9, new Uint8Array([1, 2, 3])));
      expect(garbage.plaintext).toBeNull();
      expect(garbage.sender).toBeNull();
      expect(garbage.state).toBe(bobState);

      const welcomeEnv = api.frameWelcomeForTopic(TOPIC, opened.welcomeBytes, opened.tree);
      const asApp = await bob.engine.decryptApp(bobState, TOPIC, ledger(TOPIC, 10, welcomeEnv));
      expect(asApp.plaintext).toBeNull();
      expect(asApp.sender).toBeNull();

      const sent = await alice.engine.encryptBytes(opened.state, new TextEncoder().encode("x"));
      await expect(bob.engine.decryptApp(bobState, "0.0.1", ledger(TOPIC, 1, sent.envelope))).rejects.toThrow(
        /topic id does not match/,
      );

      const other = await alice.engine.createGroup([bob.material]);
      expect(api.sameGroupId(opened.state, other.state)).toBe(false);

      const foreign = encodeEnvelope({
        ver: 1,
        kind: EnvelopeKind.KEY_BINDING,
        offchain: false,
        body: new Uint8Array([1]),
      });
      const ignored = await bob.engine.decryptApp(bobState, TOPIC, ledger(TOPIC, 11, foreign));
      expect(ignored.plaintext).toBeNull();
      expect(ignored.sender).toBeNull();
    });

    it("rejects importPeer when the KeyPackage does not match the claimed account and device", async () => {
      const { alice, bob } = await pair(api);
      await expect(
        alice.engine.importPeer({
          account: "0.0.5999",
          deviceId: "ffffffffffffffff",
          deviceSigningKeyHex: signingKeyHex(bob),
          keyPackage: bob.engine.encodeOwnKeyPackage(),
        }),
      ).rejects.toThrow(/does not match|mismatch|identity|device/i);
    });

    it("rejects importPeer when the KeyPackage credential identity does not match the claimed device", async () => {
      const { alice, bob } = await pair(api);
      await expect(
        alice.engine.importPeer({
          account: alice.material.account,
          deviceId: alice.material.deviceId,
          deviceSigningKeyHex: signingKeyHex(alice),
          keyPackage: bob.engine.encodeOwnKeyPackage(),
        }),
      ).rejects.toMatchObject({ name: "MlsKeyPackageBindingError" });
    });

    it("rejects importPeer when the KeyPackage signing key does not match the verified device key", async () => {
      const { alice, bob } = await pair(api);
      const spoofed = await keyPackageWithIdentity(bob.material.identity);
      await expect(
        alice.engine.importPeer({
          account: bob.material.account,
          deviceId: bob.material.deviceId,
          deviceSigningKeyHex: signingKeyHex(bob),
          keyPackage: spoofed,
        }),
      ).rejects.toMatchObject({ name: "MlsKeyPackageBindingError" });
    });

    it("accepts importPeer when the KeyPackage matches the claimed account, device, and verified signing key", async () => {
      const { alice, bob } = await pair(api);
      const imported = await alice.engine.importPeer({
        account: bob.material.account,
        deviceId: bob.material.deviceId,
        deviceSigningKeyHex: signingKeyHex(bob),
        keyPackage: bob.engine.encodeOwnKeyPackage(),
      });
      expect(imported.account).toBe(bob.material.account);
      expect(imported.deviceId).toBe(bob.material.deviceId);
      expect(imported.identity).toBe(bob.material.identity);
      expect(imported.publicPackage.leafNode.signaturePublicKey).toEqual(
        bob.material.publicPackage.leafNode.signaturePublicKey,
      );
    });

    it("rejects importPeer when the credential identity mismatches but the signing key matches", async () => {
      const { alice, bob } = await pair(api);
      const mismatched = await keyPackageSignedBy(bob, {
        credentialType: defaultCredentialTypes.basic,
        identity: new TextEncoder().encode(alice.material.identity),
      });
      await expect(
        alice.engine.importPeer({
          account: bob.material.account,
          deviceId: bob.material.deviceId,
          deviceSigningKeyHex: signingKeyHex(bob),
          keyPackage: mismatched,
        }),
      ).rejects.toMatchObject({
        name: "MlsKeyPackageBindingError",
        message: "KeyPackage credential identity does not match the claimed account/device",
      });
    });

    it("rejects importPeer when the credential type is not basic", async () => {
      const { alice, bob } = await pair(api);
      const x509 = await keyPackageSignedBy(bob, {
        credentialType: defaultCredentialTypes.x509,
        certificates: [new Uint8Array([0x30, 0x00])],
      });
      await expect(
        alice.engine.importPeer({
          account: bob.material.account,
          deviceId: bob.material.deviceId,
          deviceSigningKeyHex: signingKeyHex(bob),
          keyPackage: x509,
        }),
      ).rejects.toMatchObject({
        name: "MlsKeyPackageBindingError",
        message: "KeyPackage credential type is not a Gram device identity",
      });
    });

    it("rejects importPeer when the caller signing key does not match an otherwise valid KeyPackage", async () => {
      const { alice, bob } = await pair(api);
      await expect(
        alice.engine.importPeer({
          account: bob.material.account,
          deviceId: bob.material.deviceId,
          deviceSigningKeyHex: signingKeyHex(alice),
          keyPackage: bob.engine.encodeOwnKeyPackage(),
        }),
      ).rejects.toMatchObject({
        name: "MlsKeyPackageBindingError",
        message: "KeyPackage signing key does not match the verified device key",
      });
    });

    it("rejects importPeer when the claimed device was revoked even if credential and key match", async () => {
      const { alice, bob } = await pair(api);
      alice.engine.directory.revoke({
        network: "mainnet",
        account: bob.material.account,
        deviceId: bob.material.deviceId,
      });
      await expect(
        alice.engine.importPeer({
          account: bob.material.account,
          deviceId: bob.material.deviceId,
          deviceSigningKeyHex: signingKeyHex(bob),
          keyPackage: bob.engine.encodeOwnKeyPackage(),
        }),
      ).rejects.toMatchObject({
        name: "MlsKeyPackageBindingError",
        message: "KeyPackage is not bound to an active directory device",
      });
    });

    it("rejects importPeer when the claimed device is unbound even if credential and key match", async () => {
      const aliceStored = await makeDevice("0.0.5001");
      const bobStored = await makeDevice("0.0.5002");
      const alice = { ...aliceStored, engine: await api.createEngine(aliceStored) };
      const bob = { ...bobStored, engine: await api.createEngine(bobStored) };
      await expect(
        alice.engine.importPeer({
          account: bob.material.account,
          deviceId: bob.material.deviceId,
          deviceSigningKeyHex: signingKeyHex(bob),
          keyPackage: bob.engine.encodeOwnKeyPackage(),
        }),
      ).rejects.toMatchObject({
        name: "MlsKeyPackageBindingError",
        message: "KeyPackage is not bound to an active directory device",
      });
    });

    it("rejects importPeer when the KeyPackage signature is corrupted", async () => {
      const { alice, bob } = await pair(api);
      const corrupted = new Uint8Array(bob.engine.encodeOwnKeyPackage());
      const last = corrupted.length - 1;
      corrupted[last] = (corrupted[last] ?? 0) ^ 0xff;
      await expect(
        alice.engine.importPeer({
          account: bob.material.account,
          deviceId: bob.material.deviceId,
          deviceSigningKeyHex: signingKeyHex(bob),
          keyPackage: corrupted,
        }),
      ).rejects.toMatchObject({
        name: "MlsKeyPackageBindingError",
        message: "KeyPackage signature is invalid",
      });
    });

    it.fails("lets a member remove their own account from the group", async () => {
      // KNOWN-BUG: removeAccounts cannot commit a self-leave because MLS rejects removing the committer's own leaf via an inline proposal
      const { alice, bob, opened } = await pair(api);
      const left = await alice.engine.removeAccounts(opened.state, [alice.material.account]);
      expect(left.commitEnvelope.byteLength).toBeGreaterThan(0);
      expect(alice.engine.listAccounts(left.state)).toEqual([bob.material.account]);
    });
  });
}
