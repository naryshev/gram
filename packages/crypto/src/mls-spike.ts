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
  classifyRatchetTree,
  decodeEnvelope,
  decodeOffchainPointer,
  decodeWelcomeBody,
  deriveDeviceId,
  encodeBase64Url,
  encodeEnvelope,
  encodeOffchainPointer,
  encodeRatchetTreeReference,
  encodeWelcomeBody,
  type Bytes,
  type EnvelopeKind as EnvelopeKindValue,
  type Network,
} from "@gram/protocol";
import {
  type AuthenticationService,
  type Capabilities,
  type ClientState,
  type Credential,
  type CiphersuiteImpl,
  type CredentialBatchItem,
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
  generateKeyPackageWithKey,
  generateSignatureKeyPair,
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
import { MemoryDirectory } from "./directory.js";

/** RFC 9420 suite 1. §6.2. */
export const SUITE_NAME = "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519" as const;

/** Private-use GroupContext extension id from §6.2. */
export const POLICY_EXTENSION_TYPE = 0xff01;

/**
 * Signed int64 with no leading zeros. `9223372036854775807` is the last accepted
 * value; a 19-digit overflow and anything longer fail this pattern.
 */
const INT64_COMPONENT =
  "0|[1-9]\\d{0,17}|[1-8]\\d{18}|9[01]\\d{17}|92[01]\\d{16}|922[0-2]\\d{15}|9223[0-2]\\d{14}|92233[0-6]\\d{13}|922337[01]\\d{12}|92233720[0-2]\\d{10}|922337203[0-5]\\d{9}|9223372036[0-7]\\d{8}|92233720368[0-4]\\d{7}|922337203685[0-3]\\d{6}|9223372036854[0-6]\\d{5}|92233720368547[0-6]\\d{4}|922337203685477[0-4]\\d{3}|9223372036854775[0-7]\\d{2}|922337203685477580[0-7]";

const IDENTITY = new RegExp(
  `^hedera:(mainnet|testnet|previewnet):(${INT64_COMPONENT})\\.(${INT64_COMPONENT})\\.(${INT64_COMPONENT})/dev:([0-9a-f]{16})$`,
);

export interface SpikeContext {
  cipherSuite: CiphersuiteImpl;
  authService: AuthenticationService;
  directory: MemoryDirectory;
  /** Directory sequence every binding check uses. */
  asOf: number;
}

export interface DeviceMaterial {
  network: Network;
  account: string;
  deviceId: string;
  identity: string;
  publicPackage: KeyPackage;
}

const privateKeys = new WeakMap<KeyPackage, PrivateKeyPackage>();

export function loadSuite(): Promise<CiphersuiteImpl> {
  return getCiphersuiteImpl(SUITE_NAME);
}

/** §4.6: basic credential, derived device-id, and the directory binding at `asOf`. */
export function createSpikeContext(cipherSuite: CiphersuiteImpl): SpikeContext {
  const directory = new MemoryDirectory();
  const ctx: SpikeContext = {
    cipherSuite,
    directory,
    asOf: 0,
    authService: {
      batchSize: 128,
      async validateCredentialBatch(batches) {
        for (const batch of batches) {
          for (const item of batch) {
            const failure = await credentialFailure(ctx, item);
            if (failure) return { kind: "error", error: failure };
          }
        }
        return { kind: "ok" };
      },
    },
  };
  return ctx;
}

export function parseGramIdentity(
  identity: string,
): { network: string; account: string; deviceId: string } | null {
  const match = IDENTITY.exec(identity);
  if (!match) return null;
  const network = match[1];
  const shard = match[2];
  const realm = match[3];
  const num = match[4];
  const deviceId = match[5];
  if (!network || !shard || !realm || !num || !deviceId) return null;
  return { network, account: `${shard}.${realm}.${num}`, deviceId };
}

export function registerDevice(ctx: SpikeContext, material: DeviceMaterial): void {
  const key = material.publicPackage.leafNode.signaturePublicKey;
  const derived = deriveDeviceId(key);
  if (derived !== material.deviceId) {
    throw new Error("device-id is not deriveDeviceId(signature key)");
  }
  const parsed = parseGramIdentity(material.identity);
  if (
    !parsed ||
    parsed.network !== material.network ||
    parsed.account !== material.account ||
    parsed.deviceId !== material.deviceId
  ) {
    throw new Error("device material identity does not match its network, account, and device-id");
  }
  const seq = ctx.directory.bind({
    network: material.network,
    account: material.account,
    deviceId: material.deviceId,
    signaturePublicKey: key,
  });
  ctx.asOf = Math.max(ctx.asOf, seq);
}

export function revokeDevice(
  ctx: SpikeContext,
  ref: { network: Network; account: string; deviceId: string },
): void {
  const seq = ctx.directory.revoke(ref);
  ctx.asOf = Math.max(ctx.asOf, seq);
}

export function deviceIdentity(network: Network, account: string, deviceId: string): string {
  return `hedera:${network}:${account}/dev:${deviceId}`;
}

export async function generateDevice(
  ctx: SpikeContext,
  network: Network,
  account: string,
): Promise<DeviceMaterial> {
  const signatureKeyPair = await generateSignatureKeyPair(ctx.cipherSuite);
  const deviceId = deriveDeviceId(signatureKeyPair.publicKey);
  const identity = deviceIdentity(network, account, deviceId);
  const credential: Credential = {
    credentialType: defaultCredentialTypes.basic,
    identity: new TextEncoder().encode(identity),
  };
  const generated = await generateKeyPackageWithKey({
    credential,
    cipherSuite: ctx.cipherSuite,
    capabilities: capabilitiesWithPolicy(),
    signatureKeyPair,
  });
  privateKeys.set(generated.publicPackage, generated.privatePackage);
  const material: DeviceMaterial = {
    network,
    account,
    deviceId,
    identity,
    publicPackage: generated.publicPackage,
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
    privateKeyPackage: privateKeyFor(creator.publicPackage),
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
    privateKeys: privateKeyFor(params.joiner.publicPackage),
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
  const message = acceptMlsPayload(EnvelopeKind.MLS_APP, ciphertext);
  if (message === "welcome") throw new Error("application ciphertext is not a private message");
  const result = await processMessage({
    context: mlsContext(ctx),
    state,
    message,
  });
  if (result.kind !== "applicationMessage") {
    throw new Error(`expected an application message, got ${result.kind}`);
  }
  await assertLeafActive(ctx, result.newState, result.senderLeafIndex);
  return { state: result.newState, plaintext: result.message };
}

export function removeProposals(leafIndices: readonly number[]): Proposal[] {
  return leafIndices.map((removed) => ({
    proposalType: defaultProposalTypes.remove,
    remove: { removed },
  }));
}

/** Leaf indices whose identity is exactly this network, account, and device-id. */
export function leafIndicesMatching(
  state: ClientState,
  ref: { network: Network; account: string; deviceId: string },
): number[] {
  const want = deviceIdentity(ref.network, ref.account, ref.deviceId);
  return leavesOf(state).flatMap((leaf) => (leaf.identity === want ? [leaf.index] : []));
}

/** Every leaf of one account on one network. Not a substring match. */
export function leafIndicesForAccount(
  state: ClientState,
  network: Network,
  account: string,
): number[] {
  return leavesOf(state).flatMap((leaf) => {
    const parsed = parseGramIdentity(leaf.identity);
    return parsed && parsed.network === network && parsed.account === account ? [leaf.index] : [];
  });
}

/**
 * Frame MLS handshake bytes in a §6.1 envelope. Bodies that do not fit in
 * 6144 bytes become an off-chain `mls` pointer. Returns null when the blob
 * would exceed the 8 MB cap (the caller treats that as a hard failure).
 */
export function frameMlsControl(
  kind: typeof EnvelopeKind.MLS_COMMIT,
  body: Bytes,
  blobId: string,
): Bytes | null {
  return frameBody(kind, body, blobId);
}

/**
 * Welcome body is `encodeWelcomeBody`. The ratchet tree is inline only while
 * that body fits in 6,144 bytes. Past that, the field is the 59-byte reference
 * and the TLS tree is omitted.
 */
export function buildWelcomeBody(params: {
  topicId: string;
  welcome: Bytes;
  tree: Bytes;
  blobId: string;
}): Bytes | null {
  const inline = encodeWelcomeBody({
    topicId: params.topicId,
    welcome: params.welcome,
    ratchetTree: params.tree,
  });
  if (inline.length <= MAX_ENVELOPE_BYTES) return inline;
  if (params.tree.length > MAX_BLOB_MLS) return null;
  const reference = encodeRatchetTreeReference({
    sha256: sha256(params.tree),
    size: params.tree.length,
    blobId: params.blobId,
  });
  if (classifyRatchetTree(reference)?.form !== "reference") return null;
  return encodeWelcomeBody({
    topicId: params.topicId,
    welcome: params.welcome,
    ratchetTree: reference,
  });
}

export function frameWelcome(params: {
  topicId: string;
  welcome: Bytes;
  tree: Bytes;
  blobId: string;
}): Bytes | null {
  const body = buildWelcomeBody(params);
  if (!body) return null;
  return frameBody(EnvelopeKind.MLS_WELCOME, body, params.blobId);
}

function frameBody(kind: EnvelopeKindValue, body: Bytes, blobId: string): Bytes | null {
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
 * Sole MLS decode. Welcome bodies are opened with `decodeWelcomeBody` before
 * the kind check. Decode is strict: trailing bytes fail. Public messages and
 * proposal content are rejected. An oversize ratchet-tree reference is rejected.
 */
export function acceptMlsPayload(
  kind: EnvelopeKindValue,
  body: Bytes,
): Parameters<typeof processMessage>[0]["message"] | "welcome" {
  const mlsBytes = kind === EnvelopeKind.MLS_WELCOME ? welcomeMlsBytes(body) : body;
  const decoded = mlsMessageDecoder(mlsBytes, 0);
  if (!decoded) throw new Error("MLS message did not decode");
  const [message, consumed] = decoded;
  if (consumed !== mlsBytes.length) throw new Error("MLS message has trailing bytes");
  if (message.wireformat === wireformats.mls_public_message) {
    throw new Error("public MLS messages are rejected");
  }
  if (kind === EnvelopeKind.MLS_WELCOME) {
    if (message.wireformat !== wireformats.mls_welcome) throw new Error("kind is not a Welcome");
    return "welcome";
  }
  if (message.wireformat !== wireformats.mls_private_message) {
    throw new Error("only private MLS messages are accepted");
  }
  const contentType = message.privateMessage.contentType;
  if (contentType === contentTypes.proposal) throw new Error("proposal messages are rejected");
  if (kind === EnvelopeKind.MLS_APP && contentType !== contentTypes.application) {
    throw new Error("kind does not match MLS content");
  }
  if (kind === EnvelopeKind.MLS_COMMIT && contentType !== contentTypes.commit) {
    throw new Error("kind does not match MLS content");
  }
  return message;
}

export function envelopeKindMatchesMls(kind: EnvelopeKindValue, body: Bytes): boolean {
  try {
    acceptMlsPayload(kind, body);
    return true;
  } catch {
    return false;
  }
}

/** CryptoEngine.process path: kind check, private-only, strict decode, then MLS. */
export async function processEnvelope(params: {
  ctx: SpikeContext;
  state: ClientState;
  envelope: Bytes;
}): Promise<Awaited<ReturnType<typeof processMessage>>> {
  const decoded = decodeEnvelope(params.envelope);
  if (!decoded) throw new Error("envelope did not decode");
  if (decoded.offchain) throw new Error("resolve the off-chain blob before the kind check");
  const message = acceptMlsPayload(decoded.kind, decoded.body);
  if (message === "welcome") throw new Error("a Welcome is joined with joinFromWelcome");
  const result = await processMessage({
    context: mlsContext(params.ctx),
    state: params.state,
    message,
  });
  if (result.kind === "applicationMessage") {
    await assertLeafActive(params.ctx, result.newState, result.senderLeafIndex);
  }
  return result;
}

export async function processInbound(params: {
  ctx: SpikeContext;
  state: ClientState;
  message: Parameters<typeof processMessage>[0]["message"];
}): Promise<Awaited<ReturnType<typeof processMessage>>> {
  const encoded = encode(mlsMessageEncoder, params.message);
  const message = acceptMlsPayload(kindOfMessage(params.message), encoded);
  if (message === "welcome") throw new Error("a Welcome is joined with joinFromWelcome");
  return processMessage({
    context: mlsContext(params.ctx),
    state: params.state,
    message,
  });
}

function welcomeMlsBytes(body: Bytes): Bytes {
  const welcome = decodeWelcomeBody(body);
  if (!welcome) throw new Error("welcome body did not decode");
  const field = classifyRatchetTree(welcome.ratchetTree);
  if (!field || field.form === "invalid") throw new Error("ratchet tree reference rejected");
  return welcome.welcome;
}

function kindOfMessage(
  message: Parameters<typeof processMessage>[0]["message"],
): EnvelopeKindValue {
  if (message.wireformat === wireformats.mls_public_message) {
    return message.publicMessage.content.contentType === contentTypes.application
      ? EnvelopeKind.MLS_APP
      : EnvelopeKind.MLS_COMMIT;
  }
  return message.privateMessage.contentType === contentTypes.application
    ? EnvelopeKind.MLS_APP
    : EnvelopeKind.MLS_COMMIT;
}

async function credentialFailure(
  ctx: SpikeContext,
  item: CredentialBatchItem,
): Promise<string | null> {
  const identityBytes = basicIdentity(item.credential);
  if (!identityBytes) return "credential type is not basic";
  const parsed = parseGramIdentity(new TextDecoder().decode(identityBytes));
  if (!parsed) return "credential identity is not a gram device id";
  let derived: string;
  try {
    derived = deriveDeviceId(item.signaturePublicKey);
  } catch {
    return "signature key is not a 32-byte device key";
  }
  if (derived !== parsed.deviceId) return "device-id is not deriveDeviceId(signature key)";
  if (item.oldCredential) {
    const oldBytes = basicIdentity(item.oldCredential.credential);
    const oldParsed = oldBytes ? parseGramIdentity(new TextDecoder().decode(oldBytes)) : null;
    if (
      !oldParsed ||
      oldParsed.network !== parsed.network ||
      oldParsed.account !== parsed.account ||
      oldParsed.deviceId !== parsed.deviceId
    ) {
      return "leaf update changed the gram identity";
    }
  }
  const active = await ctx.directory.activeDevices(parsed.account, ctx.asOf);
  const keyHex = bytesToHex(item.signaturePublicKey);
  const match = active.find(
    (device) =>
      device.network === parsed.network &&
      device.deviceId === parsed.deviceId &&
      bytesToHex(device.signaturePublicKey) === keyHex,
  );
  if (!match) return "leaf is not an active device at this directory sequence";
  return null;
}

function leavesOf(state: ClientState): { index: number; identity: string }[] {
  const found: { index: number; identity: string }[] = [];
  let leaf = 0;
  for (let nodeIndex = 0; nodeIndex < state.ratchetTree.length; nodeIndex += 2) {
    const node = state.ratchetTree[nodeIndex];
    if (node?.nodeType === nodeTypes.leaf) {
      const identityBytes = basicIdentity(node.leaf.credential);
      if (identityBytes)
        found.push({ index: leaf, identity: new TextDecoder().decode(identityBytes) });
    }
    leaf += 1;
  }
  return found;
}

export function releasePrivateKey(keyPackage: KeyPackage): void {
  const keys = privateKeys.get(keyPackage);
  if (!keys) return;
  keys.initPrivateKey.fill(0);
  keys.hpkePrivateKey.fill(0);
  keys.signaturePrivateKey.fill(0);
  privateKeys.delete(keyPackage);
}

function privateKeyFor(keyPackage: KeyPackage): PrivateKeyPackage {
  const keys = privateKeys.get(keyPackage);
  if (!keys) throw new Error("private key package is not loaded");
  return keys;
}

async function assertLeafActive(
  ctx: SpikeContext,
  state: ClientState,
  leafIndex: number,
): Promise<void> {
  const leaf = leavesOf(state).find((item) => item.index === leafIndex);
  if (!leaf) throw new Error("sender leaf is missing");
  const parsed = parseGramIdentity(leaf.identity);
  if (!parsed) throw new Error("sender identity is not a gram device");
  const active = await ctx.directory.activeDevices(parsed.account, ctx.asOf);
  const still = active.some(
    (device) => device.network === parsed.network && device.deviceId === parsed.deviceId,
  );
  if (!still) throw new Error("sender device is revoked");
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
