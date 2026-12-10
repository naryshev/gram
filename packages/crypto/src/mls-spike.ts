/**
 * Day-1 ts-mls spike helpers. Talks to MLS directly and uses @gram/protocol
 * only to frame oversized handshake bytes. Does not change wire types.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import {
  BlobPurpose,
  EnvelopeKind,
  MAX_BLOB_MLS,
  MAX_ENVELOPE_BYTES,
  decodeEnvelope,
  decodeOffchainPointer,
  encodeBase64Url,
  encodeEnvelope,
  encodeOffchainPointer,
  type Bytes,
} from "@gram/protocol";
import {
  type AuthenticationService,
  type Capabilities,
  type ClientState,
  type Credential,
  type CiphersuiteImpl,
  type KeyPackage,
  type PrivateKeyPackage,
  type Proposal,
  type RatchetTree,
  createApplicationMessage,
  createCommit,
  createGroup,
  decode,
  defaultCapabilities,
  defaultCredentialTypes,
  defaultProposalTypes,
  encode,
  generateKeyPackage,
  getCiphersuiteImpl,
  joinGroup,
  makeCustomExtension,
  mlsMessageEncoder,
  nodeTypes,
  processKeyPackage,
  createGroupInfoWithExternalPubAndRatchetTree,
  defaultExtensionTypes,
  processMessage,
  protocolVersions,
  contentTypes,
  clientStateDecoder,
  clientStateEncoder,
  mlsMessageDecoder,
  wireformats,
} from "ts-mls";

/** RFC 9420 suite 1. §6.2. */
export const SUITE_NAME = "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519" as const;

/** Private-use GroupContext extension id from §6.2. */
export const POLICY_EXTENSION_TYPE = 0xff01;

const IDENTITY =
  /^hedera:(mainnet|testnet|previewnet):(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\/dev:[0-9a-f]{16}$/;

export interface SpikeContext {
  cipherSuite: CiphersuiteImpl;
  authService: AuthenticationService;
  allowedKeys: Set<string>;
}

export interface DeviceMaterial {
  account: string;
  deviceId: string;
  identity: string;
  publicPackage: KeyPackage;
  privatePackage: PrivateKeyPackage;
}

export function loadSuite(): Promise<CiphersuiteImpl> {
  return getCiphersuiteImpl(SUITE_NAME);
}

/** §4.6 stand-in: basic credential, gram identity, signature key on the allow-list. */
export function createSpikeContext(cipherSuite: CiphersuiteImpl): SpikeContext {
  const allowedKeys = new Set<string>();
  const authService: AuthenticationService = {
    batchSize: 128,
    async validateCredentialBatch(batches) {
      for (const batch of batches) {
        for (const item of batch) {
          const identityBytes = basicIdentity(item.credential);
          if (!identityBytes) {
            return { kind: "error", error: "credential type is not basic" };
          }
          const identity = new TextDecoder().decode(identityBytes);
          if (!IDENTITY.test(identity)) {
            return { kind: "error", error: "credential identity is not a gram device id" };
          }
          if (!allowedKeys.has(bytesToHex(item.signaturePublicKey))) {
            return { kind: "error", error: "leaf signature key has no active binding" };
          }
        }
      }
      return { kind: "ok" };
    },
  };
  return { cipherSuite, authService, allowedKeys };
}

export function registerDevice(ctx: SpikeContext, material: DeviceMaterial): void {
  ctx.allowedKeys.add(bytesToHex(material.publicPackage.leafNode.signaturePublicKey));
}

export function deviceIdentity(account: string, deviceId: string): string {
  return `hedera:testnet:${account}/dev:${deviceId}`;
}

export function deviceIdFor(accountIndex: number, deviceIndex: number): string {
  const raw = (BigInt(accountIndex) << 8n) | BigInt(deviceIndex);
  return raw.toString(16).padStart(16, "0").slice(-16);
}

export async function generateDevice(
  ctx: SpikeContext,
  account: string,
  deviceId: string,
): Promise<DeviceMaterial> {
  const identity = deviceIdentity(account, deviceId);
  const credential: Credential = {
    credentialType: defaultCredentialTypes.basic,
    identity: new TextEncoder().encode(identity),
  };
  const generated = await generateKeyPackage({
    credential,
    cipherSuite: ctx.cipherSuite,
    capabilities: capabilitiesWithPolicy(),
  });
  const material: DeviceMaterial = {
    account,
    deviceId,
    identity,
    publicPackage: generated.publicPackage,
    privatePackage: generated.privatePackage,
  };
  registerDevice(ctx, material);
  return material;
}

export function policyExtension(owner: string): ReturnType<typeof makeCustomExtension> {
  const payload = new TextEncoder().encode(
    JSON.stringify({
      v: 1,
      owner,
      admins: [owner],
      addPolicy: "admins",
      max: 500,
      maxDevicesPerAccount: 5,
    }),
  );
  return makeCustomExtension({ extensionType: POLICY_EXTENSION_TYPE, extensionData: payload });
}

export async function openGroup(
  ctx: SpikeContext,
  creator: DeviceMaterial,
  withPolicy: boolean,
): Promise<ClientState> {
  const groupId = crypto.getRandomValues(new Uint8Array(32));
  return createGroup({
    context: { cipherSuite: ctx.cipherSuite, authService: ctx.authService },
    groupId,
    keyPackage: creator.publicPackage,
    privateKeyPackage: creator.privatePackage,
    ...(withPolicy ? { extensions: [policyExtension(creator.account)] } : {}),
  });
}

export async function addProposals(
  ctx: SpikeContext,
  state: ClientState,
  packages: readonly KeyPackage[],
): Promise<Proposal[]> {
  const proposals: Proposal[] = [];
  for (const keyPackage of packages) {
    proposals.push(
      await processKeyPackage({
        context: { cipherSuite: ctx.cipherSuite, authService: ctx.authService },
        state,
        keyPackage,
      }),
    );
  }
  return proposals;
}

export function mlsContext(ctx: SpikeContext) {
  return { cipherSuite: ctx.cipherSuite, authService: ctx.authService };
}

export function encodeKeyPackage(keyPackage: KeyPackage): Bytes {
  return encode(mlsMessageEncoder, {
    wireformat: wireformats.mls_key_package,
    version: protocolVersions.mls10,
    keyPackage,
  });
}

export function encodeState(state: ClientState): Bytes {
  return encode(clientStateEncoder, state);
}

export function decodeState(bytes: Bytes): ClientState {
  const decoded = decode(clientStateDecoder, bytes) as ClientState | undefined;
  if (!decoded?.groupContext) throw new Error("client state did not decode");
  return decoded;
}

/** TLS bytes of the ratchet tree, taken from the GroupInfo extension ts-mls emits. */
export async function exportedRatchetTree(ctx: SpikeContext, state: ClientState): Promise<Bytes> {
  const info = await createGroupInfoWithExternalPubAndRatchetTree(state, [], ctx.cipherSuite);
  const extension = info.extensions.find(
    (item) => item.extensionType === defaultExtensionTypes.ratchet_tree,
  );
  if (
    !extension ||
    !("extensionData" in extension) ||
    !(extension.extensionData instanceof Uint8Array)
  ) {
    throw new Error("ts-mls did not attach a ratchet_tree extension");
  }
  return extension.extensionData;
}

export async function joinFromWelcome(params: {
  ctx: SpikeContext;
  welcomeMessage: NonNullable<Awaited<ReturnType<typeof createCommit>>["welcome"]>;
  joiner: DeviceMaterial;
  /** Omit to make ts-mls take the tree from the Welcome's ratchet_tree extension. */
  tree?: RatchetTree;
}): Promise<ClientState> {
  return joinGroup({
    context: mlsContext(params.ctx),
    welcome: params.welcomeMessage.welcome,
    keyPackage: params.joiner.publicPackage,
    privateKeys: params.joiner.privatePackage,
    ...(params.tree ? { ratchetTree: params.tree } : {}),
  });
}

export async function encryptApplication(
  ctx: SpikeContext,
  state: ClientState,
  plaintext: Bytes,
): Promise<{ state: ClientState; ciphertext: Bytes }> {
  const result = await createApplicationMessage({
    context: mlsContext(ctx),
    state,
    message: plaintext,
  });
  return { state: result.newState, ciphertext: encode(mlsMessageEncoder, result.message) };
}

export async function decryptApplication(
  ctx: SpikeContext,
  state: ClientState,
  ciphertext: Bytes,
): Promise<{ state: ClientState; plaintext: Bytes }> {
  const message = decode(mlsMessageDecoder, ciphertext);
  if (!message || message.wireformat === wireformats.mls_welcome) {
    throw new Error("application ciphertext is not a framed MLS message");
  }
  if (
    message.wireformat !== wireformats.mls_private_message &&
    message.wireformat !== wireformats.mls_public_message
  ) {
    throw new Error("application ciphertext is not a framed MLS message");
  }
  const result = await processMessage({
    context: mlsContext(ctx),
    state,
    message,
  });
  if (result.kind !== "applicationMessage") {
    throw new Error(`expected an application message, got ${result.kind}`);
  }
  return { state: result.newState, plaintext: result.message };
}

export function removeProposals(leafIndices: readonly number[]): Proposal[] {
  return leafIndices.map((removed) => ({
    proposalType: defaultProposalTypes.remove,
    remove: { removed },
  }));
}

/** Leaf indices whose basic identity contains `needle` (for example `0.0.12/`). */
export function leafIndicesMatching(state: ClientState, needle: string): number[] {
  const found: number[] = [];
  let leaf = 0;
  for (let nodeIndex = 0; nodeIndex < state.ratchetTree.length; nodeIndex += 2) {
    const node = state.ratchetTree[nodeIndex];
    if (node?.nodeType === nodeTypes.leaf) {
      const identityBytes = basicIdentity(node.leaf.credential);
      if (identityBytes && new TextDecoder().decode(identityBytes).includes(needle))
        found.push(leaf);
    }
    leaf += 1;
  }
  return found;
}

/**
 * Frame MLS handshake bytes in a §6.1 envelope. Bodies that do not fit in
 * 6144 bytes become an off-chain `mls` pointer. Returns null when the blob
 * would exceed the 8 MB cap (the caller treats that as a hard failure).
 */
export function frameMlsControl(
  kind: typeof EnvelopeKind.MLS_COMMIT | typeof EnvelopeKind.MLS_WELCOME,
  body: Bytes,
  blobId: string,
): Bytes | null {
  if (body.length > MAX_BLOB_MLS) return null;
  if (4 + body.length <= MAX_ENVELOPE_BYTES) {
    return encodeEnvelope({ ver: 1, kind, offchain: false, body });
  }
  const pointer = encodeOffchainPointer({ sha256: sha256(body), size: body.length, blobId });
  return encodeEnvelope({ ver: 1, kind, offchain: true, body: pointer });
}

/** Confirm a framed blob still names the same bytes. */
export function offchainPointerMatches(envelopeBytes: Bytes, body: Bytes): boolean {
  const envelope = decodeEnvelope(envelopeBytes);
  if (!envelope?.offchain) return false;
  const pointer = decodeOffchainPointer(envelope.body);
  if (!pointer || pointer.size !== body.length) return false;
  const digest = sha256(body);
  if (pointer.sha256.length !== digest.length) return false;
  for (let i = 0; i < digest.length; i++) {
    if (pointer.sha256[i] !== digest[i]) return false;
  }
  return true;
}

export const MLS_BLOB_PURPOSE = BlobPurpose.mls;

/** 22-char unpadded base64url id (16 zero bytes) for spike blob pointers. */
export const SPIKE_BLOB_ID = encodeBase64Url(new Uint8Array(16));

/**
 * The envelope kind byte is not inside the MLS authenticated content.
 * Reject a body whose wire format / content type does not match `kind`.
 */
export function envelopeKindMatchesMls(kind: EnvelopeKind, body: Bytes): boolean {
  const message = decode(mlsMessageDecoder, body);
  if (!message) return false;
  if (kind === EnvelopeKind.MLS_WELCOME) return message.wireformat === wireformats.mls_welcome;
  if (kind === EnvelopeKind.MLS_APP) {
    return (
      message.wireformat === wireformats.mls_private_message &&
      message.privateMessage.contentType === contentTypes.application
    );
  }
  if (kind === EnvelopeKind.MLS_COMMIT) {
    if (message.wireformat === wireformats.mls_private_message) {
      return message.privateMessage.contentType === contentTypes.commit;
    }
    if (message.wireformat === wireformats.mls_public_message) {
      return message.publicMessage.content.contentType === contentTypes.commit;
    }
  }
  return false;
}

function capabilitiesWithPolicy(): Capabilities {
  const base = defaultCapabilities();
  return { ...base, extensions: [...base.extensions, POLICY_EXTENSION_TYPE] };
}

function basicIdentity(credential: Credential): Uint8Array | undefined {
  if (credential.credentialType === defaultCredentialTypes.basic && "identity" in credential) {
    return credential.identity;
  }
  return undefined;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte === undefined) throw new Error("short key");
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}
