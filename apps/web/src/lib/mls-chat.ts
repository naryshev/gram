import {
  EnvelopeKind,
  classifyRatchetTree,
  decodeEnvelope,
  decodeWelcomeBody,
  encodeEnvelope,
  type LedgerMessage,
} from "@gram/protocol";
import {
  addProposals,
  createSpikeContext,
  encryptApplication,
  exportedRatchetTree,
  frameWelcome,
  generateDevice,
  joinFromWelcome,
  loadSuite,
  mlsContext,
  openGroup,
  parseGramIdentity,
  process,
  registerDevice,
  SPIKE_BLOB_ID,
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
import { keyPackageFromB64url, keyPackageToB64url, type DirectoryAnnounce } from "./announce.js";

export interface OpenDirectResult {
  state: ClientState;
  commitEnvelope: Uint8Array;
  welcomeBytes: Uint8Array;
  tree: Uint8Array;
}

export interface MlsEngine {
  ctx: SpikeContext;
  device: DeviceMaterial;
  encodeOwnKeyPackage(): string;
  importPeer(announce: DirectoryAnnounce): DeviceMaterial;
  openDirect(peer: DeviceMaterial): Promise<OpenDirectResult>;
  joinWelcome(welcomeBody: Uint8Array): Promise<ClientState>;
  encryptText(state: ClientState, text: string): Promise<{ state: ClientState; envelope: Uint8Array }>;
  decryptApp(
    state: ClientState,
    topicId: string,
    message: LedgerMessage,
  ): Promise<{ state: ClientState; text: string | null }>;
}

function encodeKeyPackageBytes(keyPackage: KeyPackage): Uint8Array {
  return encode(mlsMessageEncoder, {
    wireformat: wireformats.mls_key_package,
    version: protocolVersions.mls10,
    keyPackage,
  });
}

function decodeKeyPackageBytes(bytes: Uint8Array): KeyPackage {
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

export async function createMlsEngine(accountId: string): Promise<MlsEngine> {
  const suite = await loadSuite();
  const ctx = createSpikeContext(suite);
  const device = await generateDevice(ctx, "mainnet", accountId);

  return {
    ctx,
    device,
    encodeOwnKeyPackage() {
      return keyPackageToB64url(encodeKeyPackageBytes(device.publicPackage));
    },
    importPeer(announce) {
      const raw = keyPackageFromB64url(announce.keyPackage);
      if (!raw) throw new Error("Peer KeyPackage is not unpadded base64url");
      const publicPackage = decodeKeyPackageBytes(raw);
      const material: DeviceMaterial = {
        network: "mainnet",
        account: announce.account,
        deviceId: announce.deviceId,
        identity: `hedera:mainnet:${announce.account}/dev:${announce.deviceId}`,
        publicPackage,
      };
      registerDevice(ctx, material);
      return material;
    },
    async openDirect(peer) {
      let state = await openGroup(ctx, device, true);
      const proposals = await addProposals(ctx, state, [peer.publicPackage], ctx.directory.head());
      const committed = await createCommit({
        context: mlsContext(ctx, state, ctx.directory.head()),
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
    async joinWelcome(welcomeBody) {
      const welcome = decodeWelcomeBody(welcomeBody);
      if (!welcome) throw new Error("Welcome body did not decode");
      const field = classifyRatchetTree(welcome.ratchetTree);
      if (!field || field.form !== "tls") {
        throw new Error("Welcome ratchet tree must be inline TLS for this Beta");
      }
      const tree = decode(ratchetTreeDecoder, welcome.ratchetTree);
      if (!tree) throw new Error("Ratchet tree did not decode");
      return joinFromWelcome({
        ctx,
        welcomeMessage: decodeWelcomeMessage(welcome.welcome) as never,
        joiner: device,
        asOf: ctx.directory.head(),
        tree,
      });
    },
    async encryptText(state, text) {
      const sent = await encryptApplication(
        ctx,
        state,
        new TextEncoder().encode(text),
        ctx.directory.head(),
      );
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
      if (!envelope) return { state, text: null };
      if (envelope.kind === EnvelopeKind.MLS_COMMIT) {
        const result = await process({ ctx, state, topicId, message });
        const next = "newState" in result && result.newState ? result.newState : state;
        return { state: next, text: null };
      }
      if (envelope.kind !== EnvelopeKind.MLS_APP) return { state, text: null };
      const result = await process({ ctx, state, topicId, message });
      const next = "newState" in result && result.newState ? result.newState : state;
      if (result.kind !== "applicationMessage") return { state: next, text: null };
      return { state: next, text: new TextDecoder().decode(result.message) };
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
  const framed = frameWelcome({
    topicId,
    welcome: welcomeBytes,
    tree,
    blobId: SPIKE_BLOB_ID,
  });
  if (!framed) throw new Error("Welcome did not fit the envelope limits");
  return framed;
}
