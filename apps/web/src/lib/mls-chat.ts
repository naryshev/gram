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
  createProposal,
  decode,
  defaultProposalTypes,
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
import {
  decodeKeyPackageBytes,
  keyPackagesForJoin,
  signingKeyHex,
  type StoredDevice,
} from "./device-keys.js";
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
  admins?: Set<string>;
}

export class MlsPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MlsPolicyError";
  }
}

export interface MlsEngine {
  ctx: SpikeContext;
  directory: LiveDirectory;
  device: DeviceMaterial;
  signingKeyHex(): string;
  encodeOwnKeyPackage(): Uint8Array;
  adoptStoredDevice(stored: StoredDevice): void;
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
  proposeSelfLeave(state: ClientState): Promise<{ state: ClientState; envelopes: Uint8Array[] }>;
  commitPendingSelfLeaves(
    state: ClientState,
  ): Promise<{ state: ClientState; commitEnvelope: Uint8Array } | null>;
  transferOwnership(
    state: ClientState,
    newOwner: string,
  ): Promise<{ state: ClientState; commitEnvelope: Uint8Array }>;
  pendingSelfLeaveAccounts(state: ClientState): string[];
  listAccounts(state: ClientState): string[];
  joinWelcome(welcomeBody: Uint8Array, asOf: number): Promise<ClientState>;
  encryptBytes(state: ClientState, plaintext: Uint8Array): Promise<{ state: ClientState; envelope: Uint8Array }>;
  decryptApp(
    state: ClientState,
    topicId: string,
    message: LedgerMessage,
    policy?: CommitPolicy,
  ): Promise<{ state: ClientState; plaintext: Uint8Array | null; sender: string | null }>;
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
  let current = stored;
  let device = stored.material;
  let privatePackage: PrivateKeyPackage = stored.privatePackage;

  return {
    ctx,
    directory,
    get device() {
      return device;
    },
    signingKeyHex() {
      return signingKeyHex(device);
    },
    encodeOwnKeyPackage() {
      return encodeKeyPackageBytes(device.publicPackage);
    },
    adoptStoredDevice(next) {
      current = next;
      device = next.material;
      privatePackage = next.privatePackage;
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
    async proposeSelfLeave(state) {
      const asOf = directory.head();
      const indices = leafIndicesForAccount(state, device.network, device.account);
      if (indices.length === 0) throw new Error("This device is not in the group.");
      const envelopes: Uint8Array[] = [];
      let next = state;
      for (const removed of indices) {
        const proposed = await createProposal({
          context: mlsContext(ctx, next, asOf),
          state: next,
          proposal: { proposalType: defaultProposalTypes.remove, remove: { removed } },
        });
        next = proposed.newState;
        envelopes.push(
          encodeEnvelope({
            ver: 1,
            kind: EnvelopeKind.MLS_COMMIT,
            offchain: false,
            body: encode(mlsMessageEncoder, proposed.message),
          }),
        );
      }
      return { state: next, envelopes };
    },
    pendingSelfLeaveAccounts(state) {
      return [...selfLeaveAccounts(state)];
    },
    async commitPendingSelfLeaves(state) {
      const pending = selfLeaveAccounts(state);
      if (pending.size === 0) return null;
      const owner = policyOwnerFromState(state);
      if (owner && pending.has(owner)) {
        throw new MlsPolicyError("Transfer ownership before leaving this group.");
      }
      const asOf = directory.head();
      const committed = await createCommit({
        context: mlsContext(ctx, state, asOf),
        state,
        extraProposals: [],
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
    async transferOwnership(state, newOwner) {
      const owner = policyOwnerFromState(state);
      if (owner !== device.account) throw new MlsPolicyError("Only the group owner can transfer ownership.");
      if (!accountsFromState(state).includes(newOwner) || newOwner === device.account) {
        throw new Error("Choose another current member as the new owner.");
      }
      const asOf = directory.head();
      const committed = await createCommit({
        context: mlsContext(ctx, state, asOf),
        state,
        extraProposals: [
          {
            proposalType: defaultProposalTypes.group_context_extensions,
            groupContextExtensions: {
              extensions: [policyExtension(device.network, newOwner)],
            },
          },
        ],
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
      let lastError: unknown;
      for (const pack of keyPackagesForJoin(current)) {
        try {
          return await joinGroup({
            context: {
              cipherSuite: ctx.cipherSuite,
              authService: authServiceFor(ctx, asOf, { network: device.network, allowRevoked: true }),
            },
            welcome: welcomeMessage.welcome,
            keyPackage: pack.publicPackage,
            privateKeys: pack.privatePackage,
            ratchetTree: tree,
          });
        } catch (cause) {
          lastError = cause;
        }
      }
      throw lastError instanceof Error ? lastError : new Error("Welcome did not match this device");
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
      const selfLeft = selfLeaveAccounts(before);
      const result = await process({ ctx, state, topicId, message });
      const next = "newState" in result && result.newState ? result.newState : state;
      const sender = senderAccount(before, result.senderLeafIndex);
      if (envelope.kind === EnvelopeKind.MLS_COMMIT && next !== before && !allowedProposal(next)) {
        throw new MlsPolicyError("Proposal is not a signed self-leave or owner policy update.");
      }
      if (envelope.kind === EnvelopeKind.MLS_COMMIT && policy && next !== before) {
        assertCommitPolicy(before, next, sender, policy, selfLeft);
      }
      if (result.kind !== "applicationMessage") return { state: next, plaintext: null, sender };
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

export { policyOwnerFromState };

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

function policyOwnerFromState(state: ClientState): string | null {
  for (const ext of state.groupContext.extensions) {
    if (ext.extensionType !== POLICY_EXTENSION_TYPE) continue;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(ext.extensionData)) as { owner?: unknown };
      if (typeof parsed.owner === "string") return parsed.owner;
    } catch {
      // Ignore malformed policy extension.
    }
  }
  return null;
}

function selfLeaveAccounts(state: ClientState): Set<string> {
  const found = new Set<string>();
  for (const item of Object.values(state.unappliedProposals)) {
    if (item.proposal.proposalType !== defaultProposalTypes.remove || !("remove" in item.proposal)) {
      continue;
    }
    if (item.senderLeafIndex === undefined) continue;
    const sender = senderAccount(state, item.senderLeafIndex);
    const removed = senderAccount(state, item.proposal.remove.removed);
    if (sender && removed && sender === removed) found.add(sender);
  }
  return found;
}

function allowedProposal(state: ClientState): boolean {
  for (const item of Object.values(state.unappliedProposals)) {
    if (item.senderLeafIndex === undefined) return false;
    const sender = senderAccount(state, item.senderLeafIndex);
    if (!sender) return false;
    if (item.proposal.proposalType === defaultProposalTypes.remove && "remove" in item.proposal) {
      const removed = senderAccount(state, item.proposal.remove.removed);
      if (removed !== sender) return false;
      continue;
    }
    if (item.proposal.proposalType === defaultProposalTypes.group_context_extensions) {
      if (policyOwnerFromState(state) !== sender) return false;
      continue;
    }
    return false;
  }
  return true;
}

function policyAdminsFromState(state: ClientState): Set<string> {
  const admins = new Set<string>();
  for (const ext of state.groupContext.extensions) {
    if (ext.extensionType !== POLICY_EXTENSION_TYPE) continue;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(ext.extensionData)) as {
        owner?: unknown;
        admins?: unknown;
      };
      if (typeof parsed.owner === "string") admins.add(parsed.owner);
      if (Array.isArray(parsed.admins)) {
        for (const admin of parsed.admins) {
          if (typeof admin === "string") admins.add(admin);
        }
      }
    } catch {
      // Ignore malformed policy extension.
    }
  }
  return admins;
}

function assertCommitPolicy(
  before: ClientState,
  next: ClientState,
  sender: string | null,
  policy: CommitPolicy,
  selfLeft: Set<string> = new Set(),
): void {
  const beforeDevices = devicesInState(before);
  const nextDevices = devicesInState(next);
  const beforeAccounts = new Set(accountsFromState(before));
  const owner = policyOwnerFromState(before);
  const nextOwner = policyOwnerFromState(next);
  const admins = new Set<string>([
    ...policyAdminsFromState(before),
    ...(policy.admins ?? []),
  ]);
  if (owner && nextOwner && owner !== nextOwner && sender !== owner) {
    throw new MlsPolicyError("Only the group owner can transfer ownership.");
  }

  // 1. Check added leaves: same-account device adds are allowed for any existing member;
  //    adding a new account is only allowed in a group by a group admin.
  for (const key of nextDevices) {
    if (beforeDevices.has(key)) continue;
    const account = key.split("/")[0] ?? "";
    if (!beforeAccounts.has(account)) {
      if (policy.isDm || !sender || !admins.has(sender)) {
        throw new MlsPolicyError(`Commit tried to add unauthorized account ${account}.`);
      }
    }
  }

  // 2. Check removed leaves: allowed if the leaf has a verified signed revocation,
  //    or the sender is removing their own account (self-leave), or a group admin is removing a member.
  for (const key of beforeDevices) {
    if (nextDevices.has(key)) continue;
    const account = key.split("/")[0] ?? "";
    const allowedByRevocation = policy.revoked.has(key);
    const allowedBySelfLeave =
      (sender !== null && sender === account) || selfLeft.has(account);
    const ownerOrAdmin = (owner !== null && account === owner) || admins.has(account);
    if (ownerOrAdmin && !allowedByRevocation && !allowedBySelfLeave) {
      throw new MlsPolicyError(`Commit tried to remove active device ${key} without a verified revocation.`);
    }
    if (owner && account === owner && allowedBySelfLeave && nextOwner === owner) {
      throw new MlsPolicyError("Transfer ownership before leaving this group.");
    }
    const allowedByGroupAdmin = !policy.isDm && sender !== null && admins.has(sender);
    if (!allowedByRevocation && !allowedBySelfLeave && !allowedByGroupAdmin) {
      throw new MlsPolicyError(`Commit tried to remove active device ${key} without a verified revocation.`);
    }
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
