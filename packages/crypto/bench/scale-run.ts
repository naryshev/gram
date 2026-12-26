/**
 * §8.6 scale measurement. No Node built-ins, so the same function runs in Chrome.
 */
import { MAX_BLOB_MLS, MAX_ENVELOPE_BYTES, EnvelopeKind, encodeEnvelope } from "@gram/protocol";
import { createCommit, encode, mlsMessageEncoder, processMessage, wireformats } from "ts-mls";
import {
  addProposals,
  createSpikeContext,
  decodeState,
  process,
  encodeKeyPackage,
  encodeState,
  encryptApplication,
  exportedRatchetTree,
  SPIKE_BLOB_ID,
  buildWelcomeBody,
  frameMlsControl,
  frameWelcome,
  generateDevice,
  joinFromWelcome,
  leafIndicesForAccount,
  loadSuite,
  mlsContext,
  offchainPointerMatches,
  openGroup,
  zeroDetachedKey,
  removeProposals,
  type DeviceMaterial,
  type SpikeContext,
} from "../src/mls-spike.js";

export interface HostInfo {
  runtime: string;
  platform: string;
  arch: string;
  cpuModel: string;
  cpuCount: number;
  memoryBytes: number | null;
}

export interface MemorySnapshot {
  rss: number;
  heapUsed: number;
  heapTotal: number;
  external: number;
  arrayBuffers: number;
}

export interface ScaleReport {
  environment: HostInfo;
  accounts: number;
  devicesPerAccount: number;
  leaves: number;
  keyPackageBytes: number;
  keygenMs: number;
  groupCreateMs: number;
  proposalMs: number;
  commitMs: number;
  adminAddAllMs: number;
  commitBytes: number;
  commitWireformat: string;
  welcomeBytes: number;
  treeBytes: number;
  treeFirstByte: number;
  processCommitMs: number;
  joinMs: number;
  encryptMs: number[];
  decryptMs: number[];
  appCiphertextBytes: number;
  stateBytes: number;
  updateCommitMs: number;
  updateCommitBytes: number;
  removeMs: number;
  removeCommitBytes: number;
  removedLeaves: number;
  rssBefore: number | null;
  rssAfter: number | null;
  heapAfter: number | null;
  memoryAfterGc: MemorySnapshot | null;
  heapBeforeCommit: number | null;
  heapAfterCommit: number | null;
  commitOffchain: boolean;
  welcomeOffchain: boolean;
  offchainRoundTrip: boolean;
  overBlobCap: boolean;
  incremental?: {
    baseAccounts: number;
    addedAccounts: number;
    proposalMs: number;
    commitMs: number;
    processMs: number;
    commitBytes: number;
    welcomeBytes: number;
  };
}

export async function runScale(options: {
  accounts: number;
  devicesPerAccount: number;
  incremental: boolean;
  host: HostInfo;
  memorySnapshot?: () => MemorySnapshot | null;
}): Promise<ScaleReport> {
  const { accounts, devicesPerAccount, incremental, host } = options;
  const memorySnapshot = options.memorySnapshot ?? (() => null);
  const before = memorySnapshot();
  const suite = await loadSuite();
  const ctx = createSpikeContext(suite);
  const leaves = accounts * devicesPerAccount;
  const devices: DeviceMaterial[] = [];
  const keygenStart = performance.now();
  for (let account = 1; account <= accounts; account++) {
    for (let device = 0; device < devicesPerAccount; device += 1) {
      void device;
      const material = await generateDevice(ctx, "testnet", `0.0.${account}`);
      devices.push(material);
    }
  }
  const keygenMs = performance.now() - keygenStart;
  const creator = devices[0];
  if (!creator) throw new Error("no creator");
  const joiners = devices.slice(1);
  const sampleJoiner = joiners[0];
  if (!sampleJoiner) throw new Error("need at least two leaves");

  const keyPackageBytes = encodeKeyPackage(sampleJoiner.publicPackage).length;
  for (const device of joiners) {
    if (device !== sampleJoiner) zeroDetachedKey(device.publicPackage);
  }

  const created = await time(() => openGroup(ctx, creator, false));
  let state = created.value;
  const snapshot = encodeState(state);
  const proposed = await time(() =>
    addProposals(
      ctx,
      state,
      joiners.map((device) => device.publicPackage),
      ctx.directory.head(),
    ),
  );
  const heapBeforeCommit = memorySnapshot()?.heapUsed ?? null;
  const committed = await time(() =>
    createCommit({
      context: mlsContext(ctx, state, ctx.directory.head()),
      state,
      extraProposals: proposed.value,
      ratchetTreeExtension: false,
    }),
  );
  const heapAfterCommit = memorySnapshot()?.heapUsed ?? null;
  state = committed.value.newState;
  const welcome = committed.value.welcome;
  if (!welcome) throw new Error("add-all commit produced no welcome");
  const commitBytes = encode(mlsMessageEncoder, committed.value.commit).length;
  const welcomeBytes = encode(mlsMessageEncoder, welcome).length;
  const treeBytesEncoded = await exportedRatchetTree(ctx, state);
  const prior = decodeState(snapshot);
  const processed = await time(() =>
    processMessage({
      context: mlsContext(ctx, prior, ctx.directory.head()),
      state: prior,
      message: committed.value.commit,
    }),
  );
  if (processed.value.kind !== "newState") {
    throw new Error("existing member did not accept the commit");
  }

  const joined = await time(() =>
    joinFromWelcome({
      ctx,
      welcomeMessage: welcome,
      joiner: sampleJoiner,
      asOf: ctx.directory.head(),
      tree: state.ratchetTree,
    }),
  );

  const encryptMs: number[] = [];
  const decryptMs: number[] = [];
  let appCiphertextBytes = 0;
  let sender = state;
  let receiver = joined.value;
  const plaintext = new TextEncoder().encode(
    '{"v":1,"t":"text","id":"018f0000-0000-7000-8000-000000000001","body":"hello","re":null}',
  );
  for (let i = 0; i < 5; i++) {
    const sent = await time(() => encryptApplication(ctx, sender, plaintext, ctx.directory.head()));
    sender = sent.value.state;
    appCiphertextBytes = sent.value.ciphertext.length;
    encryptMs.push(sent.ms);
    const seq = i + 1;
    const read = await time(() =>
      process({
        ctx,
        state: receiver,
        topicId: "0.0.1",
        message: {
          topicId: "0.0.1",
          firstSeq: seq,
          lastSeq: seq,
          consensusTimestamp: ctx.directory.timestampOf(ctx.directory.head()),
          payload: encodeEnvelope({
            ver: 1,
            kind: EnvelopeKind.MLS_APP,
            offchain: false,
            body: sent.value.ciphertext,
          }),
        },
      }),
    );
    if (read.value.kind !== "applicationMessage")
      throw new Error("expected an application message");
    receiver = read.value.newState;
    decryptMs.push(read.ms);
    if (new TextDecoder().decode(read.value.message) !== new TextDecoder().decode(plaintext)) {
      throw new Error("decrypt mismatch");
    }
  }

  const stateBytes = encodeState(sender).length;
  const updated = await time(() =>
    createCommit({
      context: mlsContext(ctx, sender, ctx.directory.head()),
      state: sender,
    }),
  );
  const updateCommitBytes = encode(mlsMessageEncoder, updated.value.commit).length;

  const victim = leafIndicesForAccount(updated.value.newState, "testnet", "0.0.2");
  const removed = await time(() =>
    createCommit({
      context: mlsContext(ctx, updated.value.newState, ctx.directory.head()),
      state: updated.value.newState,
      extraProposals: removeProposals(victim),
    }),
  );

  const commitBody = encode(mlsMessageEncoder, committed.value.commit);
  const welcomeBody = buildWelcomeBody({
    topicId: "0.0.1",
    welcome: encode(mlsMessageEncoder, welcome),
    tree: treeBytesEncoded,
    blobId: SPIKE_BLOB_ID,
  });
  const commitFramed = frameMlsControl(EnvelopeKind.MLS_COMMIT, commitBody, SPIKE_BLOB_ID);
  const welcomeFramed = welcomeBody
    ? frameWelcome({
        topicId: "0.0.1",
        welcome: encode(mlsMessageEncoder, welcome),
        tree: treeBytesEncoded,
        blobId: SPIKE_BLOB_ID,
      })
    : null;
  const offchainRoundTrip =
    (commitBytes <= MAX_ENVELOPE_BYTES ||
      (commitFramed !== null && offchainPointerMatches(commitFramed, commitBody))) &&
    welcomeBody !== null &&
    (4 + welcomeBody.length <= MAX_ENVELOPE_BYTES ||
      (welcomeFramed !== null && offchainPointerMatches(welcomeFramed, welcomeBody)));

  let incrementalReport: ScaleReport["incremental"];
  if (incremental && accounts >= 200) {
    incrementalReport = await runIncremental(ctx, accounts, devicesPerAccount);
  }

  const gc = (globalThis as { gc?: () => void }).gc;
  if (gc) gc();
  const memory = memorySnapshot();
  return {
    environment: host,
    accounts,
    devicesPerAccount,
    leaves,
    keyPackageBytes,
    keygenMs,
    groupCreateMs: created.ms,
    proposalMs: proposed.ms,
    commitMs: committed.ms,
    adminAddAllMs: proposed.ms + committed.ms,
    commitBytes,
    commitWireformat: wireformatName(committed.value.commit.wireformat),
    welcomeBytes,
    treeBytes: treeBytesEncoded.length,
    treeFirstByte: treeBytesEncoded[0] ?? -1,
    processCommitMs: processed.ms,
    joinMs: joined.ms,
    encryptMs,
    decryptMs,
    appCiphertextBytes,
    stateBytes,
    updateCommitMs: updated.ms,
    updateCommitBytes,
    removeMs: removed.ms,
    removeCommitBytes: encode(mlsMessageEncoder, removed.value.commit).length,
    removedLeaves: victim.length,
    rssBefore: before?.rss ?? null,
    rssAfter: memory?.rss ?? null,
    heapAfter: memory?.heapUsed ?? null,
    memoryAfterGc: memory,
    heapBeforeCommit,
    heapAfterCommit,
    commitOffchain: commitBytes > MAX_ENVELOPE_BYTES,
    welcomeOffchain: welcomeBytes > MAX_ENVELOPE_BYTES,
    offchainRoundTrip,
    overBlobCap:
      commitBytes > MAX_BLOB_MLS ||
      welcomeBytes > MAX_BLOB_MLS ||
      treeBytesEncoded.length > MAX_BLOB_MLS,
    ...(incrementalReport ? { incremental: incrementalReport } : {}),
  };
}

async function runIncremental(
  ctx: SpikeContext,
  accounts: number,
  devicesPerAccount: number,
): Promise<NonNullable<ScaleReport["incremental"]>> {
  const baseAccounts = accounts - 100;
  const base: DeviceMaterial[] = [];
  for (let account = 1; account <= baseAccounts; account++) {
    for (let device = 0; device < devicesPerAccount; device += 1) {
      void device;
      base.push(await generateDevice(ctx, "testnet", `0.0.${10_000 + account}`));
    }
  }
  const extra: DeviceMaterial[] = [];
  for (let account = 1; account <= 100; account++) {
    for (let device = 0; device < devicesPerAccount; device += 1) {
      void device;
      extra.push(await generateDevice(ctx, "testnet", `0.0.${20_000 + account}`));
    }
  }
  const creator = base[0];
  const watcher = base[1];
  if (!creator || !watcher) throw new Error("incremental group needs two founders");
  let state = await openGroup(ctx, creator, false);
  const founder = await addProposals(ctx, state, [watcher.publicPackage], ctx.directory.head());
  const founded = await createCommit({
    context: mlsContext(ctx, state, ctx.directory.head()),
    state,
    extraProposals: founder,
    ratchetTreeExtension: false,
  });
  state = founded.newState;
  const welcome = founded.welcome;
  if (!welcome) throw new Error("founder welcome missing");
  let watcherState = await joinFromWelcome({
    ctx,
    welcomeMessage: welcome,
    joiner: watcher,
    asOf: ctx.directory.head(),
    tree: state.ratchetTree,
  });
  const rest = base.slice(2).map((device) => device.publicPackage);
  if (rest.length > 0) {
    const restProposals = await addProposals(ctx, state, rest, ctx.directory.head());
    const restCommit = await createCommit({
      context: mlsContext(ctx, state, ctx.directory.head()),
      state,
      extraProposals: restProposals,
      ratchetTreeExtension: false,
    });
    state = restCommit.newState;
    const applied = await processMessage({
      context: mlsContext(ctx, watcherState, ctx.directory.head()),
      state: watcherState,
      message: restCommit.commit,
    });
    if (applied.kind !== "newState") throw new Error("watcher missed the base fill");
    watcherState = applied.newState;
  }
  const proposed = await time(() =>
    addProposals(
      ctx,
      state,
      extra.map((device) => device.publicPackage),
      ctx.directory.head(),
    ),
  );
  const committed = await time(() =>
    createCommit({
      context: mlsContext(ctx, state, ctx.directory.head()),
      state,
      extraProposals: proposed.value,
      ratchetTreeExtension: false,
    }),
  );
  const processed = await time(() =>
    processMessage({
      context: mlsContext(ctx, watcherState, ctx.directory.head()),
      state: watcherState,
      message: committed.value.commit,
    }),
  );
  if (processed.value.kind !== "newState") throw new Error("watcher missed the incremental commit");
  const welcomeBytes = committed.value.welcome
    ? encode(mlsMessageEncoder, committed.value.welcome).length
    : 0;
  return {
    baseAccounts,
    addedAccounts: 100,
    proposalMs: proposed.ms,
    commitMs: committed.ms,
    processMs: processed.ms,
    commitBytes: encode(mlsMessageEncoder, committed.value.commit).length,
    welcomeBytes,
  };
}

function wireformatName(value: number): string {
  if (value === wireformats.mls_private_message) return "mls_private_message";
  if (value === wireformats.mls_public_message) return "mls_public_message";
  return String(value);
}

async function time<T>(fn: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const start = performance.now();
  const value = await fn();
  return { ms: performance.now() - start, value };
}
