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
  authServiceFor,
  createSpikeContext,
  encryptApplication,
  exportedRatchetTree,
  leafIndicesForAccount,
  mlsContext,
  POLICY_EXTENSION_TYPE,
  parseGramIdentity,
  policyExtension,
  process,
  removeProposals,
  type DeviceMaterial,
  type SpikeContext,
} from "@gram/crypto";
import {
  createCommit,
  createGroup,
  decode,
  encode,
  joinGroup,
  mlsMessageDecoder,
  mlsMessageEncoder,
  protocolVersions,
  wireformats,
  type ClientState,
  type KeyPackage,
  type MlsMessage,
  type PrivateKeyPackage,
  nodeTypes,
} from "ts-mls";
import { ratchetTreeDecoder } from "ts-mls-ratchet";
import { decodeKeyPackageBytes, signingKeyHex, type StoredDevice } from "./device-keys.js";
import { LiveDirectory } from "./live-directory.js";

export interface OpenDirectResult {
  state: ClientState;
  commitEnvelope: Uint8Array;
  welcomeBytes: Uint8Array;
  tree: Uint8Array;
}

export interface SyncMembersResult {
  state: ClientState;
  commitEnvelope: Uint8Array;
  welcomeBytes?: Uint8Array;
  tree?: Uint8Array;
}

export interface CommitPolicy {
  isDm: boolean;
  revoked: Set<string>;
}

export type MlsPolicyErrorCode =
  | "UNAUTHORIZED_ADD"
  | "MISSING_REVOCATION"
  | "POLICY_EXTENSION_VIOLATION";

export class MlsPolicyError extends Error {
  readonly code: MlsPolicyErrorCode;
  readonly missingDevices: string[];

  constructor(
    message: string,
    code: MlsPolicyErrorCode = "UNAUTHORIZED_ADD",
    missingDevices: string[] = [],
  ) {
    super(message);
    this.name = "MlsPolicyError";
    this.code = code;
    this.missingDevices = missingDevices;
  }
}

export interface MlsMembershipChange {
  addedAccounts: string[];
  removedAccounts: string[];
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
  createGroup(peers: DeviceMaterial[]): Promise<OpenDirectResult>;
  addMembers(state: ClientState, peers: DeviceMaterial[], removeIndices?: number[]): Promise<OpenDirectResult>;
  syncMembers(state: ClientState, peers: DeviceMaterial[], removeIndices: number[]): Promise<SyncMembersResult>;
  removeAccounts(
    state: ClientState,
    accounts: string[],
  ): Promise<{ state: ClientState; commitEnvelope: Uint8Array }>;
  listAccounts(state: ClientState): string[];
  joinWelcome(welcomeBody: Uint8Array, asOf: number): Promise<ClientState>;
  encryptBytes(state: ClientState, plaintext: Uint8Array): Promise<{ state: ClientState; envelope: Uint8Array }>;
  decryptApp(
    state: ClientState,
    topicId: string,
    message: LedgerMessage,
    policy?: CommitPolicy,
  ): Promise<{
    state: ClientState;
    plaintext: Uint8Array | null;
    sender: string | null;
    membershipChange?: MlsMembershipChange;
  }>;
}

function encodeKeyPackageBytes(keyPackage: KeyPackage): Uint8Array {
  return encode(mlsMessageEncoder, {
    wireformat: wireformats.mls_key_package,
    version: protocolVersions.mls10,
    keyPackage,
  });
}

export { decodeKeyPackageBytes } from "./device-keys.js";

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

export async function createMlsEngine(stored: StoredDevice): Promise<MlsEngine> {
  const directory = new LiveDirectory();
  const ctx = createSpikeContext(stored.suite);
  ctx.directory = directory;
  const device = stored.material;
  const privatePackage: PrivateKeyPackage = stored.privatePackage;

  return {
    ctx,
    directory,
    device,
    signingKeyHex() {
      return signingKeyHex(device);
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
      return material;
    },
    async openDirect(peer) {
      const asOf = directory.head();
      let state = await createGroup({
        context: {
          cipherSuite: ctx.cipherSuite,
          authService: authServiceFor(ctx, asOf, { network: device.network }),
        },
        groupId: crypto.getRandomValues(new Uint8Array(32)),
        keyPackage: device.publicPackage,
        privateKeyPackage: privatePackage,
        extensions: [policyExtension(device.network, device.account)],
      });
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
    async createGroup(peers) {
      const asOf = directory.head();
      let state = await createGroup({
        context: {
          cipherSuite: ctx.cipherSuite,
          authService: authServiceFor(ctx, asOf, { network: device.network }),
        },
        groupId: crypto.getRandomValues(new Uint8Array(32)),
        keyPackage: device.publicPackage,
        privateKeyPackage: privatePackage,
        extensions: [policyExtension(device.network, device.account)],
      });
      if (peers.length === 0) {
        return {
          state,
          commitEnvelope: new Uint8Array(),
          welcomeBytes: new Uint8Array(),
          tree: await exportedRatchetTree(ctx, state),
        };
      }
      const proposals = await addProposals(
        ctx,
        state,
        peers.map((peer) => peer.publicPackage),
        asOf,
      );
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
    async addMembers(state, peers, removeIndices = []) {
      if (peers.length === 0) throw new Error("Choose at least one member to add.");
      const asOf = directory.head();
      const proposals = [
        ...(removeIndices.length > 0 ? removeProposals(removeIndices) : []),
        ...(await addProposals(
          ctx,
          state,
          peers.map((peer) => peer.publicPackage),
          asOf,
        )),
      ];
      const committed = await createCommit({
        context: mlsContext(ctx, state, asOf),
        state,
        extraProposals: proposals,
        ratchetTreeExtension: false,
      });
      if (!committed.welcome) throw new Error("MLS commit did not produce a Welcome");
      return {
        state: committed.newState,
        commitEnvelope: encodeEnvelope({
          ver: 1,
          kind: EnvelopeKind.MLS_COMMIT,
          offchain: false,
          body: encode(mlsMessageEncoder, committed.commit),
        }),
        welcomeBytes: encode(mlsMessageEncoder, committed.welcome),
        tree: await exportedRatchetTree(ctx, committed.newState),
      };
    },
    async syncMembers(state, peers, removeIndices) {
      if (peers.length === 0 && removeIndices.length === 0) {
        throw new Error("Choose at least one device to add or remove.");
      }
      const asOf = directory.head();
      const proposals = [
        ...(removeIndices.length > 0 ? removeProposals(removeIndices) : []),
        ...(peers.length > 0
          ? await addProposals(
              ctx,
              state,
              peers.map((peer) => peer.publicPackage),
              asOf,
            )
          : []),
      ];
      const committed = await createCommit({
        context: mlsContext(ctx, state, asOf),
        state,
        extraProposals: proposals,
        ratchetTreeExtension: false,
      });
      if (peers.length > 0 && !committed.welcome) {
        throw new Error("MLS commit did not produce a Welcome");
      }
      return {
        state: committed.newState,
        commitEnvelope: encodeEnvelope({
          ver: 1,
          kind: EnvelopeKind.MLS_COMMIT,
          offchain: false,
          body: encode(mlsMessageEncoder, committed.commit),
        }),
        ...(committed.welcome
          ? {
              welcomeBytes: encode(mlsMessageEncoder, committed.welcome),
              tree: await exportedRatchetTree(ctx, committed.newState),
            }
          : {}),
      };
    },
    async removeAccounts(state, accounts) {
      const asOf = directory.head();
      const indices = accounts.flatMap((account) => leafIndicesForAccount(state, device.network, account));
      if (indices.length === 0) throw new Error("That account is not in this group.");
      const committed = await createCommit({
        context: mlsContext(ctx, state, asOf),
        state,
        extraProposals: removeProposals(indices),
        ratchetTreeExtension: false,
      });
      return {
        state: committed.newState,
        commitEnvelope: encodeEnvelope({
          ver: 1,
          kind: EnvelopeKind.MLS_COMMIT,
          offchain: false,
          body: encode(mlsMessageEncoder, committed.commit),
        }),
      };
    },
    listAccounts(state) {
      const accounts = new Set<string>();
      for (let i = 0; i < state.ratchetTree.length; i += 2) {
        const node = state.ratchetTree[i];
        if (!node || node.nodeType !== nodeTypes.leaf) continue;
        const identity = node.leaf.credential;
        if (identity.credentialType !== 1 || !("identity" in identity)) continue;
        const parsed = parseGramIdentity(new TextDecoder().decode(identity.identity));
        if (parsed) accounts.add(parsed.account);
      }
      return [...accounts];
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
      const welcomeMessage = decodeWelcomeMessage(welcome.welcome);
      if (welcomeMessage.wireformat !== wireformats.mls_welcome) {
        throw new Error("bytes are not a Welcome");
      }
      return joinGroup({
        context: {
          cipherSuite: ctx.cipherSuite,
          authService: authServiceFor(ctx, asOf, { network: device.network, allowRevoked: true }),
        },
        welcome: welcomeMessage.welcome,
        keyPackage: device.publicPackage,
        privateKeys: privatePackage,
        ratchetTree: tree,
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
    async decryptApp(state, topicId, message, policy) {
      const envelope = decodeEnvelope(message.payload);
      if (!envelope) return { state, plaintext: null, sender: null };
      if (envelope.kind !== EnvelopeKind.MLS_COMMIT && envelope.kind !== EnvelopeKind.MLS_APP) {
        return { state, plaintext: null, sender: null };
      }
      const before = state;
      const processCtx =
        envelope.kind === EnvelopeKind.MLS_COMMIT
          ? { cipherSuite: ctx.cipherSuite, directory: ctx.directory }
          : ctx;
      const result = await process({ ctx: processCtx, state, topicId, message });
      const next = "newState" in result && result.newState ? result.newState : state;
      const sender = senderAccount(before, result.senderLeafIndex);
      let membershipChange: MlsMembershipChange | undefined;
      if (envelope.kind === EnvelopeKind.MLS_COMMIT && next !== before) {
        if (policy) assertCommitPolicy(before, next, sender, policy);
        const beforeAccts = new Set(accountsFromState(before));
        const nextAccts = new Set(accountsFromState(next));
        const addedAccounts = [...nextAccts].filter((a) => !beforeAccts.has(a));
        const removedAccounts = [...beforeAccts].filter((a) => !nextAccts.has(a));
        if (addedAccounts.length > 0 || removedAccounts.length > 0) {
          membershipChange = { addedAccounts, removedAccounts };
        }
      }
      if (result.kind !== "applicationMessage") {
        return { state: next, plaintext: null, sender, ...(membershipChange ? { membershipChange } : {}) };
      }
      return { state: next, plaintext: result.message, sender };
    },
  };
}

export function accountsFromWelcomeBody(welcomeBody: Uint8Array): string[] {
  const welcome = decodeWelcomeBody(welcomeBody);
  if (!welcome) return [];
  const field = classifyRatchetTree(welcome.ratchetTree);
  if (!field || field.form !== "tls") return [];
  const tree = decode(ratchetTreeDecoder, welcome.ratchetTree);
  if (!tree) return [];
  const accounts = new Set<string>();
  for (let i = 0; i < tree.length; i += 2) {
    const node = tree[i];
    if (!node || node.nodeType !== nodeTypes.leaf) continue;
    const identity = node.leaf.credential;
    if (identity.credentialType !== 1 || !("identity" in identity)) continue;
    const parsed = parseGramIdentity(new TextDecoder().decode(identity.identity));
    if (parsed) accounts.add(parsed.account);
  }
  return [...accounts];
}

export function accountsFromState(state: ClientState): string[] {
  const accounts = new Set<string>();
  for (let i = 0; i < state.ratchetTree.length; i += 2) {
    const node = state.ratchetTree[i];
    if (!node || node.nodeType !== nodeTypes.leaf) continue;
    const identity = node.leaf.credential;
    if (identity.credentialType !== 1 || !("identity" in identity)) continue;
    const parsed = parseGramIdentity(new TextDecoder().decode(identity.identity));
    if (parsed) accounts.add(parsed.account);
  }
  return [...accounts];
}

/** Returns every `<account>/<deviceId>` leaf currently in `state.ratchetTree`. */
export function devicesInState(state: ClientState): Set<string> {
  const found = new Set<string>();
  for (let i = 0; i < state.ratchetTree.length; i += 2) {
    const node = state.ratchetTree[i];
    if (!node || node.nodeType !== nodeTypes.leaf) continue;
    const identity = node.leaf.credential;
    if (identity.credentialType !== 1 || !("identity" in identity)) continue;
    const parsed = parseGramIdentity(new TextDecoder().decode(identity.identity));
    if (parsed) found.add(`${parsed.account}/${parsed.deviceId}`);
  }
  return found;
}

/** Returns leaf indices in `state.ratchetTree` whose `<account>/<deviceId>` is in `targets` (excluding our own leaf). */
export function leafIndicesForDevices(state: ClientState, targets: Set<string>): number[] {
  const indices: number[] = [];
  for (let i = 0; i < state.ratchetTree.length; i += 2) {
    const leafIndex = i / 2;
    if (leafIndex === state.privatePath.leafIndex) continue;
    const node = state.ratchetTree[i];
    if (!node || node.nodeType !== nodeTypes.leaf) continue;
    const identity = node.leaf.credential;
    if (identity.credentialType !== 1 || !("identity" in identity)) continue;
    const parsed = parseGramIdentity(new TextDecoder().decode(identity.identity));
    if (parsed && targets.has(`${parsed.account}/${parsed.deviceId}`)) {
      indices.push(leafIndex);
    }
  }
  return indices;
}

interface ParsedPolicyExtension {
  count: number;
  raw: Uint8Array | null;
  validJson: boolean;
  version: number | null;
  network: string | null;
  owner: string | null;
  admins: Set<string>;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function parsePolicyExtension(state: ClientState): ParsedPolicyExtension {
  let count = 0;
  let raw: Uint8Array | null = null;
  let validJson = true;
  let version: number | null = null;
  let network: string | null = null;
  let owner: string | null = null;
  const admins = new Set<string>();
  for (const ext of state.groupContext.extensions) {
    if (ext.extensionType !== POLICY_EXTENSION_TYPE) continue;
    count += 1;
    if (count === 1) raw = ext.extensionData;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(ext.extensionData)) as {
        v?: unknown;
        network?: unknown;
        owner?: unknown;
        admins?: unknown;
      };
      if (typeof parsed.v === "number") version = parsed.v;
      if (typeof parsed.network === "string") network = parsed.network;
      if (typeof parsed.owner === "string") {
        if (owner === null) owner = parsed.owner;
        admins.add(parsed.owner);
      }
      if (Array.isArray(parsed.admins)) {
        for (const admin of parsed.admins) {
          if (typeof admin === "string") admins.add(admin);
        }
      }
    } catch {
      validJson = false;
    }
  }
  return { count, raw, validJson, version, network, owner, admins };
}

export function policyAdminsFromState(state: ClientState): Set<string> {
  return parsePolicyExtension(state).admins;
}

function assertPolicyExtensionUnchangedOrAuthorized(
  before: ClientState,
  next: ClientState,
  sender: string | null,
  isDm: boolean,
): void {
  const prev = parsePolicyExtension(before);
  const curr = parsePolicyExtension(next);

  // Reject injecting a policy extension onto a group that had none.
  if (prev.count === 0) {
    if (curr.count > 0) {
      throw new MlsPolicyError(
        "Commit tried to inject a policy extension.",
        "POLICY_EXTENSION_VIOLATION",
      );
    }
    return;
  }

  // Reject stripping or duplicating the policy extension.
  if (curr.count !== 1 || !curr.raw || !prev.raw) {
    throw new MlsPolicyError(
      "Commit tried to strip or duplicate the group policy extension.",
      "POLICY_EXTENSION_VIOLATION",
    );
  }

  if (bytesEqual(prev.raw, curr.raw)) return;

  // Any mutation of 0xff01 requires a non-DM group and a sender who is already an admin in BEFORE.
  if (isDm || !sender || !prev.admins.has(sender)) {
    throw new MlsPolicyError(
      "Non-admin commit tried to modify the group policy extension.",
      "POLICY_EXTENSION_VIOLATION",
    );
  }

  if (!curr.validJson || curr.version !== prev.version || curr.network !== prev.network) {
    throw new MlsPolicyError(
      "Commit tried to corrupt group policy extension version or network.",
      "POLICY_EXTENSION_VIOLATION",
    );
  }

  // Owner is strictly immutable and can never be dropped from admins.
  if (curr.owner !== prev.owner) {
    throw new MlsPolicyError(
      "Commit tried to change the immutable group owner.",
      "POLICY_EXTENSION_VIOLATION",
    );
  }
  if (prev.owner && !curr.admins.has(prev.owner)) {
    throw new MlsPolicyError(
      "Commit tried to drop the group owner from admins.",
      "POLICY_EXTENSION_VIOLATION",
    );
  }

  // Existing admins cannot be demoted by another member (protects owners/admins from kick-after-demote).
  for (const admin of prev.admins) {
    if (!curr.admins.has(admin) && admin !== sender) {
      throw new MlsPolicyError(
        `Commit tried to demote admin ${admin}.`,
        "POLICY_EXTENSION_VIOLATION",
      );
    }
  }

  // Admins may only include accounts that are members in the next state.
  const nextAccounts = new Set(accountsFromState(next));
  for (const admin of curr.admins) {
    if (!nextAccounts.has(admin)) {
      throw new MlsPolicyError(
        `Commit tried to include non-member ${admin} in group admins.`,
        "POLICY_EXTENSION_VIOLATION",
      );
    }
  }
}

function assertCommitPolicy(
  before: ClientState,
  next: ClientState,
  sender: string | null,
  policy: CommitPolicy,
): void {
  // 0. Validate 0xff01 policy extension before trusting any membership change.
  assertPolicyExtensionUnchangedOrAuthorized(before, next, sender, policy.isDm);

  const beforeDevices = devicesInState(before);
  const nextDevices = devicesInState(next);
  const beforeAccounts = new Set(accountsFromState(before));
  // Derive admins/owner SOLELY from shared MLS groupContext POLICY_EXTENSION (0xff01).
  const admins = policyAdminsFromState(before);

  // 1. Check added leaves: same-account device adds are allowed for any existing member;
  //    adding a new account is only allowed in a non-DM group by an MLS policy admin/owner.
  for (const key of nextDevices) {
    if (beforeDevices.has(key)) continue;
    const account = key.split("/")[0] ?? "";
    if (!beforeAccounts.has(account)) {
      if (policy.isDm || !sender || !admins.has(sender)) {
        throw new MlsPolicyError(
          `Commit tried to add unauthorized account ${account}.`,
          "UNAUTHORIZED_ADD",
        );
      }
    }
  }

  // 2. Check removed leaves:
  //    - Verified signed revocation of that device is always allowed.
  //    - Self-leave (sender === account) is always allowed.
  //    - Group admin/owner may remove a non-admin member in a non-DM group,
  //      NEVER an owner or admin leaf.
  const missingRevocations: string[] = [];
  for (const key of beforeDevices) {
    if (nextDevices.has(key)) continue;
    const account = key.split("/")[0] ?? "";
    const allowedByRevocation = policy.revoked.has(key);
    const allowedBySelfLeave = sender !== null && sender === account;
    const allowedByGroupAdmin =
      !policy.isDm && sender !== null && admins.has(sender) && !admins.has(account);
    if (!allowedByRevocation && !allowedBySelfLeave && !allowedByGroupAdmin) {
      missingRevocations.push(key);
    }
  }
  if (missingRevocations.length > 0) {
    throw new MlsPolicyError(
      `Commit tried to remove active device ${missingRevocations[0]} without a verified revocation.`,
      "MISSING_REVOCATION",
      missingRevocations,
    );
  }
}

/** Inspect groupId + epoch of an MLS PrivateMessage envelope without mutating state. */
export function peekPrivateMessageEpoch(
  payload: Uint8Array,
): { groupId: Uint8Array; epoch: bigint } | null {
  const envelope = decodeEnvelope(payload);
  if (!envelope || envelope.offchain) return null;
  if (envelope.kind !== EnvelopeKind.MLS_COMMIT && envelope.kind !== EnvelopeKind.MLS_APP) return null;
  try {
    const decoded = mlsMessageDecoder(envelope.body, 0);
    if (!decoded) return null;
    const [msg, consumed] = decoded;
    if (consumed !== envelope.body.length) return null;
    if (msg.wireformat !== wireformats.mls_private_message) return null;
    return {
      groupId: msg.privateMessage.groupId,
      epoch: msg.privateMessage.epoch,
    };
  } catch {
    return null;
  }
}

export function sameGroupId(a: ClientState, b: ClientState): boolean {
  const ga = a.groupContext.groupId;
  const gb = b.groupContext.groupId;
  if (ga.length !== gb.length) return false;
  for (let i = 0; i < ga.length; i += 1) {
    if (ga[i] !== gb[i]) return false;
  }
  return true;
}

export function peerAccountFromState(state: ClientState, ownAccount: string): string | null {
  const others = accountsFromState(state).filter((account) => account !== ownAccount);
  return others.length === 1 ? (others[0] ?? null) : others[0] ?? null;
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
