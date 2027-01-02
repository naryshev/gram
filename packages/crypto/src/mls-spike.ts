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
  type LedgerMessage,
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
  type CreateCommitParams,
  type CreateCommitResult,
  type Proposal,
  type RatchetTree,
  createApplicationMessage,
  createCommit as tsCreateCommit,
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
import { ratchetTreeDecoder } from "ts-mls/dist/src/ratchetTree.js";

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
  directory: MemoryDirectory;
}

export interface DeviceMaterial {
  network: Network;
  account: string;
  deviceId: string;
  identity: string;
  publicPackage: KeyPackage;
}

const privateKeys = new WeakMap<KeyPackage, PrivateKeyPackage>();
/** Key packages whose private keys are aliased into a live ClientState. */
const attachedPackages = new WeakSet<KeyPackage>();
/** `(topicId, lastSeq)` pairs already applied on this context. */
const processedDeliveries = new WeakMap<SpikeContext, Set<string>>();

export interface DeviceSecret {
  publicPackage: KeyPackage;
  privatePackage: PrivateKeyPackage;
}

export function loadSuite(): Promise<CiphersuiteImpl> {
  return getCiphersuiteImpl(SUITE_NAME);
}

/** §4.6: basic credential, derived device-id, and the directory binding at `asOf`. */
export function createSpikeContext(cipherSuite: CiphersuiteImpl): SpikeContext {
  return { cipherSuite, directory: new MemoryDirectory() };
}

/** Binding check at one directory sequence. `asOf` is an argument, not context state. */
export function authServiceFor(
  ctx: SpikeContext,
  asOf: number,
  options?: { network?: Network; allowRevoked?: boolean },
): AuthenticationService {
  return {
    batchSize: 128,
    async validateCredentialBatch(batches) {
      for (const batch of batches) {
        for (const item of batch) {
          const failure = await credentialFailure(ctx, item, asOf, options);
          if (failure) return { kind: "error", error: failure };
        }
      }
      return { kind: "ok" };
    },
  };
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
  ctx.directory.bind({
    network: material.network,
    account: material.account,
    deviceId: material.deviceId,
    signaturePublicKey: key,
  });
}

export function revokeDevice(
  ctx: SpikeContext,
  ref: { network: Network; account: string; deviceId: string },
): void {
  ctx.directory.revoke(ref);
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

export function policyExtension(
  _network: Network,
  owner: string,
): ReturnType<typeof makeCustomExtension> {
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

/**
 * MLS commit builder. Welcome trees travel only in `WelcomeBody`; the MLS
 * `ratchet_tree` extension is rejected.
 */
export async function createCommit(params: CreateCommitParams): Promise<CreateCommitResult> {
  if (params.ratchetTreeExtension === true) {
    throw new Error("ratchetTreeExtension is not a Welcome tree carriage");
  }
  return tsCreateCommit({ ...params, ratchetTreeExtension: false });
}

/** Private keys for a device that has not been zeroed. Used to persist and restore. */
export function takeDeviceSecret(material: DeviceMaterial): DeviceSecret {
  return {
    publicPackage: material.publicPackage,
    privatePackage: copyPrivatePackage(privateKeyFor(material.publicPackage)),
  };
}

/**
 * Reload persisted device keys into this context. Network, account, and
 * device-id come from the key package credential, not from a caller field.
 * Private-key buffers are copied so the caller can zero the input afterwards.
 */
export async function restoreDevice(
  ctx: SpikeContext,
  input: { account: string; publicPackage: KeyPackage; privatePackage: PrivateKeyPackage },
): Promise<DeviceMaterial> {
  const identityBytes = basicIdentity(input.publicPackage.leafNode.credential);
  if (!identityBytes) throw new Error("credential type is not basic");
  const identity = new TextDecoder().decode(identityBytes);
  const parsed = parseGramIdentity(identity);
  if (!parsed) throw new Error("credential identity is not a gram device id");
  if (parsed.account !== input.account) {
    throw new Error("restored account does not match the key package");
  }
  const derived = deriveDeviceId(input.publicPackage.leafNode.signaturePublicKey);
  if (derived !== parsed.deviceId) {
    throw new Error("device-id is not deriveDeviceId(signature key)");
  }
  if (
    parsed.network !== "mainnet" &&
    parsed.network !== "testnet" &&
    parsed.network !== "previewnet"
  ) {
    throw new Error("own leaf network is not a gram network");
  }
  const privatePackage = copyPrivatePackage(input.privatePackage);
  assertPrivateKeyBytes(privatePackage.initPrivateKey, [32], "init key");
  assertPrivateKeyBytes(privatePackage.hpkePrivateKey, [32], "hpke key");
  // Suite 1 Ed25519 sign keys are 32-byte seeds, 48-byte PKCS8, or 64-byte expanded keys.
  assertPrivateKeyBytes(privatePackage.signaturePrivateKey, [32, 48, 64], "signature key");
  await assertSignatureKeyMatches(
    ctx,
    privatePackage.signaturePrivateKey,
    input.publicPackage.leafNode.signaturePublicKey,
  );
  privateKeys.set(input.publicPackage, privatePackage);
  const material: DeviceMaterial = {
    network: parsed.network,
    account: parsed.account,
    deviceId: parsed.deviceId,
    identity,
    publicPackage: input.publicPackage,
  };
  registerDevice(ctx, material);
  return material;
}

/** Decode a TLS ratchet tree. Trailing bytes are rejected. */
export function decodeRatchetTree(bytes: Bytes): RatchetTree {
  if (bytes.length === 0 || bytes.length > MAX_BLOB_MLS) {
    throw new Error("ratchet tree is empty or exceeds the 8 MB MLS cap");
  }
  const decoded = ratchetTreeDecoder(bytes, 0);
  if (!decoded) throw new Error("ratchet tree did not decode");
  const [tree, consumed] = decoded;
  if (consumed !== bytes.length) throw new Error("ratchet tree has trailing bytes");
  return tree;
}

/**
 * Returned ClientState holds private keys. Never log, copy, or persist it unwrapped.
 */
export async function openGroup(
  ctx: SpikeContext,
  creator: DeviceMaterial,
  withPolicy: boolean,
): Promise<ClientState> {
  const groupId = crypto.getRandomValues(new Uint8Array(32));
  const state = await createGroup({
    context: {
      cipherSuite: ctx.cipherSuite,
      authService: authServiceFor(ctx, ctx.directory.head(), { network: creator.network }),
    },
    groupId,
    keyPackage: creator.publicPackage,
    privateKeyPackage: privateKeyFor(creator.publicPackage),
    ...(withPolicy ? { extensions: [policyExtension(creator.network, creator.account)] } : {}),
  });
  attachedPackages.add(creator.publicPackage);
  return state;
}

export async function addProposals(
  ctx: SpikeContext,
  state: ClientState,
  packages: readonly KeyPackage[],
  asOf: number,
): Promise<Proposal[]> {
  const proposals: Proposal[] = [];
  for (const keyPackage of packages) {
    proposals.push(
      await processKeyPackage({
        context: mlsContext(ctx, state, asOf),
        state,
        keyPackage,
      }),
    );
  }
  return proposals;
}

/** MLS context for one directory sequence. The group's network is our own leaf's network. */
export function mlsContext(ctx: SpikeContext, state: ClientState, asOf: number) {
  return {
    cipherSuite: ctx.cipherSuite,
    authService: authServiceFor(ctx, asOf, { network: groupNetwork(state) }),
  };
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

/**
 * Returned ClientState holds private keys. Never log, copy, or persist it unwrapped.
 * Every leaf is checked, including revoked-but-not-removed leaves, and each must
 * be on the joiner's network.
 */
export async function joinFromWelcome(params: {
  ctx: SpikeContext;
  welcomeMessage: NonNullable<Awaited<ReturnType<typeof createCommit>>["welcome"]>;
  joiner: DeviceMaterial;
  /** Directory sequence of this Welcome. Revoked-but-not-removed leaves are allowed. */
  asOf: number;
  /** The Welcome body's tree. The MLS Welcome itself does not carry `ratchet_tree`. */
  tree: RatchetTree;
}): Promise<ClientState> {
  const network = networkFromPackage(params.joiner.publicPackage);
  const state = await joinGroup({
    context: {
      cipherSuite: params.ctx.cipherSuite,
      authService: authServiceFor(params.ctx, params.asOf, {
        network,
        allowRevoked: true,
      }),
    },
    welcome: params.welcomeMessage.welcome,
    keyPackage: params.joiner.publicPackage,
    privateKeys: privateKeyFor(params.joiner.publicPackage),
    ratchetTree: params.tree,
  });
  attachedPackages.add(params.joiner.publicPackage);
  return state;
}

/**
 * Join from a §6.1 WelcomeBody. Inline TLS trees are decoded here so callers
 * do not import ts-mls ratchet-tree internals. A 59-byte reference needs the
 * fetched tree bytes, which are checked against the reference hash and size.
 */
export async function joinFromWelcomeBody(params: {
  ctx: SpikeContext;
  welcomeBody: Bytes;
  joiner: DeviceMaterial;
  asOf: number;
  treeBytes?: Bytes;
}): Promise<ClientState> {
  const body = decodeWelcomeBody(params.welcomeBody);
  if (!body) throw new Error("welcome body did not decode");
  const field = classifyRatchetTree(body.ratchetTree);
  if (!field || field.form === "invalid") throw new Error("ratchet tree reference rejected");
  let treeBytes = body.ratchetTree;
  if (field.form === "reference") {
    if (!params.treeBytes) throw new Error("off-chain ratchet tree is required");
    if (params.treeBytes.length !== field.size) throw new Error("ratchet tree size mismatch");
    const digest = sha256(params.treeBytes);
    if (digest.length !== field.sha256.length) throw new Error("ratchet tree hash mismatch");
    for (let i = 0; i < digest.length; i++) {
      if (digest[i] !== field.sha256[i]) throw new Error("ratchet tree hash mismatch");
    }
    treeBytes = params.treeBytes;
  }
  const decoded = mlsMessageDecoder(body.welcome, 0);
  if (!decoded) throw new Error("Welcome MLS message did not decode");
  const [message, consumed] = decoded;
  if (consumed !== body.welcome.length) throw new Error("Welcome has trailing bytes");
  if (message.wireformat !== wireformats.mls_welcome) throw new Error("bytes are not a Welcome");
  return joinFromWelcome({
    ctx: params.ctx,
    welcomeMessage: message,
    joiner: params.joiner,
    asOf: params.asOf,
    tree: decodeRatchetTree(treeBytes),
  });
}

export async function encryptApplication(
  ctx: SpikeContext,
  state: ClientState,
  plaintext: Bytes,
  asOf: number,
): Promise<{ state: ClientState; ciphertext: Bytes }> {
  const result = await createApplicationMessage({
    context: mlsContext(ctx, state, asOf),
    state,
    message: plaintext,
  });
  return { state: result.newState, ciphertext: encode(mlsMessageEncoder, result.message) };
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
  const topic = new TextEncoder().encode(params.topicId);
  const overhead = 1 + topic.length + 4 + params.welcome.length;
  const inlineLen = overhead + params.tree.length;
  const needsReference = 4 + inlineLen > MAX_ENVELOPE_BYTES || inlineLen > MAX_BLOB_MLS;
  if (!needsReference) {
    return encodeWelcomeBody({
      topicId: params.topicId,
      welcome: params.welcome,
      ratchetTree: params.tree,
    });
  }
  if (params.tree.length < 1 || params.tree.length > MAX_BLOB_MLS) return null;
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
 * the kind check. Decode is strict: trailing bytes fail. Public messages are
 * rejected. Private proposals are accepted on `MLS_COMMIT`. An oversize
 * ratchet-tree reference is rejected.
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
  if (kind === EnvelopeKind.MLS_APP && contentType !== contentTypes.application) {
    throw new Error("kind does not match MLS content");
  }
  if (
    kind === EnvelopeKind.MLS_COMMIT &&
    contentType !== contentTypes.commit &&
    contentType !== contentTypes.proposal
  ) {
    throw new Error("kind does not match MLS content");
  }
  if (kind !== EnvelopeKind.MLS_COMMIT && contentType === contentTypes.proposal) {
    throw new Error("proposal messages are rejected");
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

/**
 * The only inbound entry. `asOf` is the latest directory sequence whose
 * consensus time is ≤ this message's last-chunk consensus time.
 * The sender is checked on the pre-commit tree.
 *
 * An off-chain envelope must be fetched and verified before it is passed here.
 * The payload is the resolved body with `offchain: false`.
 */
export async function process(params: {
  ctx: SpikeContext;
  state: ClientState;
  topicId: string;
  message: LedgerMessage;
}): Promise<Awaited<ReturnType<typeof processMessage>>> {
  if (params.message.topicId !== params.topicId) throw new Error("topic id does not match");
  const delivery = `${bytesToHex(params.state.groupContext.groupId)}:${params.state.privatePath.leafIndex}:${params.topicId}:${params.message.lastSeq}`;
  const seen = deliveriesFor(params.ctx);
  if (seen.has(delivery)) {
    return {
      kind: "newState",
      newState: params.state,
      actionTaken: "accept",
      consumed: [],
      aad: new Uint8Array(),
      senderLeafIndex: undefined,
    };
  }
  const asOf = params.ctx.directory.asOfAt(params.message.consensusTimestamp);
  const decoded = decodeEnvelope(params.message.payload);
  if (!decoded) throw new Error("envelope did not decode");
  if (decoded.offchain) throw new Error("resolve the off-chain blob before the kind check");
  const message = acceptMlsPayload(decoded.kind, decoded.body);
  if (message === "welcome") throw new Error("a Welcome is joined with joinFromWelcome");
  const result = await processMessage({
    context: mlsContext(params.ctx, params.state, asOf),
    state: params.state,
    message,
  });
  if (result.senderLeafIndex !== undefined) {
    await assertLeafActive(params.ctx, params.state, result.senderLeafIndex, asOf);
  }
  seen.add(delivery);
  return result;
}

function deliveriesFor(ctx: SpikeContext): Set<string> {
  const existing = processedDeliveries.get(ctx);
  if (existing) return existing;
  const created = new Set<string>();
  processedDeliveries.set(ctx, created);
  return created;
}

function welcomeMlsBytes(body: Bytes): Bytes {
  const welcome = decodeWelcomeBody(body);
  if (!welcome) throw new Error("welcome body did not decode");
  const field = classifyRatchetTree(welcome.ratchetTree);
  if (!field || field.form === "invalid") throw new Error("ratchet tree reference rejected");
  return welcome.welcome;
}

async function credentialFailure(
  ctx: SpikeContext,
  item: CredentialBatchItem,
  asOf: number,
  options?: { network?: Network; allowRevoked?: boolean },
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
  if (options?.network && parsed.network !== options.network) {
    return "device network does not match the group";
  }
  const active = await ctx.directory.activeDevices(parsed.account, asOf);
  const keyHex = bytesToHex(item.signaturePublicKey);
  const match = active.find(
    (device) =>
      device.network === parsed.network &&
      device.deviceId === parsed.deviceId &&
      bytesToHex(device.signaturePublicKey) === keyHex,
  );
  if (match) return null;
  if (
    options?.allowRevoked &&
    ctx.directory.boundAt(
      {
        network: parsed.network as Network,
        account: parsed.account,
        deviceId: parsed.deviceId,
        signaturePublicKey: item.signaturePublicKey,
      },
      asOf,
    )
  ) {
    return null;
  }
  return "leaf is not an active device at this directory sequence";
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

/**
 * Zero a key package that was never joined. `openGroup` and `joinFromWelcome`
 * alias these arrays into the live ClientState, so a joined package throws
 * instead of wiping the group's signing key.
 */
export function zeroDetachedKey(keyPackage: KeyPackage): void {
  if (attachedPackages.has(keyPackage)) {
    throw new Error("key package is attached to a live group");
  }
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
  asOf: number,
): Promise<void> {
  const leaf = leavesOf(state).find((item) => item.index === leafIndex);
  if (!leaf) throw new Error("sender leaf is missing");
  const parsed = parseGramIdentity(leaf.identity);
  if (!parsed) throw new Error("sender identity is not a gram device");
  const active = await ctx.directory.activeDevices(parsed.account, asOf);
  const still = active.some(
    (device) => device.network === parsed.network && device.deviceId === parsed.deviceId,
  );
  if (!still) throw new Error("sender device is revoked");
}

/** Network of our own leaf. It travels inside the state, not in a process-global map. */
function groupNetwork(state: ClientState): Network {
  const own = leavesOf(state).find((leaf) => leaf.index === state.privatePath.leafIndex);
  if (!own) throw new Error("own leaf is missing");
  return networkFromIdentity(own.identity);
}

/** Joiner network comes from their key package credential, not DeviceMaterial.network. */
function networkFromPackage(keyPackage: KeyPackage): Network {
  const identityBytes = basicIdentity(keyPackage.leafNode.credential);
  if (!identityBytes) throw new Error("credential type is not basic");
  return networkFromIdentity(new TextDecoder().decode(identityBytes));
}

function networkFromIdentity(identity: string): Network {
  const parsed = parseGramIdentity(identity);
  if (!parsed) throw new Error("own leaf identity is not a gram device");
  if (
    parsed.network !== "mainnet" &&
    parsed.network !== "testnet" &&
    parsed.network !== "previewnet"
  ) {
    throw new Error("own leaf network is not a gram network");
  }
  return parsed.network;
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

function copyPrivatePackage(privatePackage: PrivateKeyPackage): PrivateKeyPackage {
  return {
    initPrivateKey: copyKeyBytes(privatePackage.initPrivateKey, "init key"),
    hpkePrivateKey: copyKeyBytes(privatePackage.hpkePrivateKey, "hpke key"),
    signaturePrivateKey: copyKeyBytes(privatePackage.signaturePrivateKey, "signature key"),
  };
}

function copyKeyBytes(bytes: Uint8Array, label: string): Uint8Array {
  if (!(bytes instanceof Uint8Array)) throw new Error(`private ${label} has an invalid length`);
  return new Uint8Array(bytes);
}

function assertPrivateKeyBytes(bytes: Uint8Array, lengths: readonly number[], label: string): void {
  if (!(bytes instanceof Uint8Array) || !lengths.includes(bytes.length)) {
    throw new Error(`private ${label} has an invalid length`);
  }
  if (bytes.every((byte) => byte === 0)) {
    throw new Error(`private ${label} is empty or zeroed`);
  }
}

async function assertSignatureKeyMatches(
  ctx: SpikeContext,
  signaturePrivateKey: Uint8Array,
  signaturePublicKey: Uint8Array,
): Promise<void> {
  const message = new TextEncoder().encode("gram/restore-device/v1");
  try {
    const signature = await ctx.cipherSuite.signature.sign(signaturePrivateKey, message);
    const ok = await ctx.cipherSuite.signature.verify(signaturePublicKey, message, signature);
    if (!ok) throw new Error("signature private key does not match the key package");
  } catch (error) {
    if (error instanceof Error && /does not match/.test(error.message)) throw error;
    throw new Error("signature private key does not match the key package");
  }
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
