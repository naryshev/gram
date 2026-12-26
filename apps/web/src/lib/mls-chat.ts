import {
  EnvelopeKind,
  MAX_ENVELOPE_BYTES,
  classifyRatchetTree,
  decodeEnvelope,
  decodeWelcomeBody,
  encodeEnvelope,
  encodeWelcomeBody,
  type LedgerMessage,
} from "@gram/protocol";
import {
  addProposals,
  createSpikeContext,
  encryptApplication,
  exportedRatchetTree,
  generateDevice,
  joinFromWelcome,
  loadSuite,
  mlsContext,
  openGroup,
  parseGramIdentity,
  process,
  registerDevice,
  type DeviceMaterial,
  type SpikeContext,
} from "@gram/crypto";
import {
  createCommit,
  decode,
  encode,
  mlsMessageDecoder,
  mlsMessageEncoder,
  protocolVersions,
  wireformats,
  type ClientState,
  type KeyPackage,
  type MlsMessage,
  nodeTypes,
} from "ts-mls";
import { ratchetTreeDecoder } from "ts-mls-ratchet";
import { LiveDirectory } from "./live-directory.js";

export interface OpenDirectResult {
  state: ClientState;
  commitEnvelope: Uint8Array;
  welcomeBytes: Uint8Array;
  tree: Uint8Array;
}

export interface MlsEngine {
  ctx: SpikeContext;
  directory: LiveDirectory;
  device: DeviceMaterial;
  signingKeyHex(): string;
  encodeOwnKeyPackage(): Uint8Array;
  importPeer(input: {
    account: string;
    deviceId: string;
    keyPackage: Uint8Array;
  }): DeviceMaterial;
  openDirect(peer: DeviceMaterial): Promise<OpenDirectResult>;
  joinWelcome(welcomeBody: Uint8Array, asOf: number): Promise<ClientState>;
  encryptBytes(state: ClientState, plaintext: Uint8Array): Promise<{ state: ClientState; envelope: Uint8Array }>;
  decryptApp(
    state: ClientState,
    topicId: string,
    message: LedgerMessage,
  ): Promise<{ state: ClientState; plaintext: Uint8Array | null; sender: string | null }>;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

function encodeKeyPackageBytes(keyPackage: KeyPackage): Uint8Array {
  return encode(mlsMessageEncoder, {
    wireformat: wireformats.mls_key_package,
    version: protocolVersions.mls10,
    keyPackage,
  });
}

export function decodeKeyPackageBytes(bytes: Uint8Array): KeyPackage {
  const decoded = mlsMessageDecoder(bytes, 0);
  if (!decoded) throw new Error("KeyPackage did not decode");
  const [message, consumed] = decoded;
  if (consumed !== bytes.length) throw new Error("KeyPackage has trailing bytes");
  if (message.wireformat !== wireformats.mls_key_package) {
    throw new Error("bytes are not a KeyPackage");
  }
  return message.keyPackage;
}

function decodeWelcomeMessage(bytes: Uint8Array): MlsMessage {
  const decoded = mlsMessageDecoder(bytes, 0);
  if (!decoded) throw new Error("Welcome MLS message did not decode");
  const [message, consumed] = decoded;
  if (consumed !== bytes.length) throw new Error("Welcome has trailing bytes");
  if (message.wireformat !== wireformats.mls_welcome) throw new Error("bytes are not a Welcome");
  return message;
}

function senderAccount(state: ClientState, leafIndex: number | undefined): string | null {
  if (leafIndex === undefined) return null;
  const node = state.ratchetTree[leafIndex * 2];
  if (!node || node.nodeType !== nodeTypes.leaf) return null;
  const identity = node.leaf.credential;
  if (identity.credentialType !== 1 || !("identity" in identity)) return null;
  return parseGramIdentity(new TextDecoder().decode(identity.identity))?.account ?? null;
}

export async function createMlsEngine(accountId: string): Promise<MlsEngine> {
  const suite = await loadSuite();
  const directory = new LiveDirectory();
  const ctx = createSpikeContext(suite);
  ctx.directory = directory;
  const device = await generateDevice(ctx, "mainnet", accountId);
  directory.note(directory.head(), "0.000000000");

  return {
    ctx,
    directory,
    device,
    signingKeyHex() {
      return bytesToHex(device.publicPackage.leafNode.signaturePublicKey);
    },
    encodeOwnKeyPackage() {
      return encodeKeyPackageBytes(device.publicPackage);
    },
    importPeer(input) {
      const publicPackage = decodeKeyPackageBytes(input.keyPackage);
      const material: DeviceMaterial = {
        network: "mainnet",
        account: input.account,
        deviceId: input.deviceId,
        identity: `hedera:mainnet:${input.account}/dev:${input.deviceId}`,
        publicPackage,
      };
      registerDevice(ctx, material);
      return material;
    },
    async openDirect(peer) {
      const asOf = directory.head();
      let state = await openGroup(ctx, device, true);
      const proposals = await addProposals(ctx, state, [peer.publicPackage], asOf);
      const committed = await createCommit({
        context: mlsContext(ctx, state, asOf),
        state,
        extraProposals: proposals,
        ratchetTreeExtension: false,
      });
      state = committed.newState;
      if (!committed.welcome) throw new Error("MLS commit did not produce a Welcome");
      return {
        state,
        commitEnvelope: encodeEnvelope({
          ver: 1,
          kind: EnvelopeKind.MLS_COMMIT,
          offchain: false,
          body: encode(mlsMessageEncoder, committed.commit),
        }),
        welcomeBytes: encode(mlsMessageEncoder, committed.welcome),
        tree: await exportedRatchetTree(ctx, state),
      };
    },
    async joinWelcome(welcomeBody, asOf) {
      const welcome = decodeWelcomeBody(welcomeBody);
      if (!welcome) throw new Error("Welcome body did not decode");
      const field = classifyRatchetTree(welcome.ratchetTree);
      if (!field || field.form !== "tls") {
        throw new Error("This Welcome needs an off-chain ratchet tree, and no blob store is configured.");
      }
      const tree = decode(ratchetTreeDecoder, welcome.ratchetTree);
      if (!tree) throw new Error("Ratchet tree did not decode");
      return joinFromWelcome({
        ctx,
        welcomeMessage: decodeWelcomeMessage(welcome.welcome) as never,
        joiner: device,
        asOf,
        tree,
      });
    },
    async encryptBytes(state, plaintext) {
      const sent = await encryptApplication(ctx, state, plaintext, directory.head());
      return {
        state: sent.state,
        envelope: encodeEnvelope({
          ver: 1,
          kind: EnvelopeKind.MLS_APP,
          offchain: false,
          body: sent.ciphertext,
        }),
      };
    },
    async decryptApp(state, topicId, message) {
      const envelope = decodeEnvelope(message.payload);
      if (!envelope) return { state, plaintext: null, sender: null };
      if (envelope.kind !== EnvelopeKind.MLS_COMMIT && envelope.kind !== EnvelopeKind.MLS_APP) {
        return { state, plaintext: null, sender: null };
      }
      const before = state;
      const result = await process({ ctx, state, topicId, message });
      const next = "newState" in result && result.newState ? result.newState : state;
      const sender = senderAccount(before, result.senderLeafIndex);
      if (result.kind !== "applicationMessage") return { state: next, plaintext: null, sender };
      return { state: next, plaintext: result.message, sender };
    },
  };
}

export function peerAccountFromState(state: ClientState, ownAccount: string): string | null {
  for (let i = 0; i < state.ratchetTree.length; i += 2) {
    const node = state.ratchetTree[i];
    if (!node || node.nodeType !== nodeTypes.leaf) continue;
    const identity = node.leaf.credential;
    if (identity.credentialType !== 1 || !("identity" in identity)) continue;
    const parsed = parseGramIdentity(new TextDecoder().decode(identity.identity));
    if (parsed && parsed.account !== ownAccount) return parsed.account;
  }
  return null;
}

export function frameWelcomeForTopic(topicId: string, welcomeBytes: Uint8Array, tree: Uint8Array) {
  const body = encodeWelcomeBody({ topicId, welcome: welcomeBytes, ratchetTree: tree });
  if (4 + body.length > MAX_ENVELOPE_BYTES) {
    throw new Error("This Welcome is too large to send inline, and no blob store is configured.");
  }
  return encodeEnvelope({
    ver: 1,
    kind: EnvelopeKind.MLS_WELCOME,
    offchain: false,
    body,
  });
}
