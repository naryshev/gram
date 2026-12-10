/**
 * §8.6 scale benchmark. Usage:
 *   node --experimental-strip-types bench/group-scale.bench.ts --accounts 500 --devices 1
 *   node --experimental-strip-types bench/group-scale.bench.ts --accounts 500 --devices 5 --incremental
 */
import { writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { MAX_BLOB_MLS, MAX_ENVELOPE_BYTES, EnvelopeKind } from "@gram/protocol";
import { createCommit, encode, mlsMessageEncoder, processMessage, wireformats } from "ts-mls";
import {
  addProposals,
  createSpikeContext,
  decodeState,
  decryptApplication,
  deviceIdFor,
  encodeKeyPackage,
  encodeState,
  encryptApplication,
  exportedRatchetTree,
  SPIKE_BLOB_ID,
  frameMlsControl,
  generateDevice,
  joinFromWelcome,
  leafIndicesMatching,
  loadSuite,
  mlsContext,
  offchainPointerMatches,
  openGroup,
  removeProposals,
  type DeviceMaterial,
  type SpikeContext,
} from "../src/index.js";

interface ScaleReport {
  environment: {
    node: string;
    platform: string;
    arch: string;
    cpuModel: string;
    cpuCount: number;
    memoryBytes: number;
  };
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
  rssBefore: number;
  rssAfter: number;
  heapAfter: number;
  memoryAfterGc: {
    rss: number;
    heapUsed: number;
    heapTotal: number;
    external: number;
    arrayBuffers: number;
  };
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

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const report = await runScale(args.accounts, args.devices, args.incremental);
  const json = JSON.stringify(report, null, 2);
  if (args.out) writeFileSync(args.out, json);
  process.stdout.write(`${json}\n`);
}

async function runScale(
  accounts: number,
  devicesPerAccount: number,
  incremental: boolean,
): Promise<ScaleReport> {
  const cpu = cpus()[0];
  const environment = {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpuModel: cpu?.model ?? "unknown",
    cpuCount: cpus().length,
    memoryBytes: totalmem(),
  };
  const rssBefore = process.memoryUsage().rss;
  const suite = await loadSuite();
  const ctx = createSpikeContext(suite);
  const leaves = accounts * devicesPerAccount;
  const devices: DeviceMaterial[] = [];
  const keygenStart = performance.now();
  for (let account = 1; account <= accounts; account++) {
    for (let device = 0; device < devicesPerAccount; device++) {
      const material = await generateDevice(ctx, `0.0.${account}`, deviceIdFor(account, device));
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
    if (device !== sampleJoiner) {
      device.privatePackage = emptyPrivate();
    }
  }

  const created = await time(() => openGroup(ctx, creator, false));
  let state = created.value;
  const snapshot = encodeState(state);
  const proposed = await time(() =>
    addProposals(
      ctx,
      state,
      joiners.map((device) => device.publicPackage),
    ),
  );
  const committed = await time(() =>
    createCommit({
      context: mlsContext(ctx),
      state,
      extraProposals: proposed.value,
      ratchetTreeExtension: true,
    }),
  );
  state = committed.value.newState;
  const welcome = committed.value.welcome;
  if (!welcome) throw new Error("add-all commit produced no welcome");
  const commitBytes = encode(mlsMessageEncoder, committed.value.commit).length;
  const welcomeBytes = encode(mlsMessageEncoder, welcome).length;
  const treeBytesEncoded = await exportedRatchetTree(ctx, state);
  const prior = decodeState(snapshot);
  const processed = await time(() =>
    processMessage({
      context: mlsContext(ctx),
      state: prior,
      message: committed.value.commit,
    }),
  );
  if (processed.value.kind !== "newState")
    throw new Error("existing member did not accept the commit");

  const joined = await time(() =>
    joinFromWelcome({ ctx, welcomeMessage: welcome, joiner: sampleJoiner }),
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
    const sent = await time(() => encryptApplication(ctx, sender, plaintext));
    sender = sent.value.state;
    appCiphertextBytes = sent.value.ciphertext.length;
    encryptMs.push(sent.ms);
    const read = await time(() => decryptApplication(ctx, receiver, sent.value.ciphertext));
    receiver = read.value.state;
    decryptMs.push(read.ms);
    if (new TextDecoder().decode(read.value.plaintext) !== new TextDecoder().decode(plaintext)) {
      throw new Error("decrypt mismatch");
    }
  }

  const stateBytes = encodeState(sender).length;
  const updated = await time(() =>
    createCommit({
      context: mlsContext(ctx),
      state: sender,
    }),
  );
  const updateCommitBytes = encode(mlsMessageEncoder, updated.value.commit).length;

  const victim = leafIndicesMatching(updated.value.newState, "0.0.2/");
  const removed = await time(() =>
    createCommit({
      context: mlsContext(ctx),
      state: updated.value.newState,
      extraProposals: removeProposals(victim),
    }),
  );

  const commitFramed = frameMlsControl(
    EnvelopeKind.MLS_COMMIT,
    encode(mlsMessageEncoder, committed.value.commit),
    SPIKE_BLOB_ID,
  );
  const welcomeFramed = frameMlsControl(
    EnvelopeKind.MLS_WELCOME,
    encode(mlsMessageEncoder, welcome),
    SPIKE_BLOB_ID,
  );
  const commitBody = encode(mlsMessageEncoder, committed.value.commit);
  const welcomeBody = encode(mlsMessageEncoder, welcome);
  const offchainRoundTrip =
    (commitBytes <= MAX_ENVELOPE_BYTES ||
      (commitFramed !== null && offchainPointerMatches(commitFramed, commitBody))) &&
    (welcomeBytes <= MAX_ENVELOPE_BYTES ||
      (welcomeFramed !== null && offchainPointerMatches(welcomeFramed, welcomeBody)));

  let incrementalReport: ScaleReport["incremental"];
  if (incremental && accounts >= 200) {
    incrementalReport = await runIncremental(ctx, accounts, devicesPerAccount);
  }

  const gc = (globalThis as { gc?: () => void }).gc;
  if (gc) gc();
  const memory = process.memoryUsage();
  const rssAfter = memory.rss;
  return {
    environment,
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
    rssBefore,
    rssAfter,
    heapAfter: memory.heapUsed,
    memoryAfterGc: {
      rss: memory.rss,
      heapUsed: memory.heapUsed,
      heapTotal: memory.heapTotal,
      external: memory.external,
      arrayBuffers: memory.arrayBuffers,
    },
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
    for (let device = 0; device < devicesPerAccount; device++) {
      base.push(
        await generateDevice(ctx, `0.0.${10_000 + account}`, deviceIdFor(10_000 + account, device)),
      );
    }
  }
  const extra: DeviceMaterial[] = [];
  for (let account = 1; account <= 100; account++) {
    for (let device = 0; device < devicesPerAccount; device++) {
      extra.push(
        await generateDevice(ctx, `0.0.${20_000 + account}`, deviceIdFor(20_000 + account, device)),
      );
    }
  }
  const creator = base[0];
  const watcher = base[1];
  if (!creator || !watcher) throw new Error("incremental group needs two founders");
  let state = await openGroup(ctx, creator, false);
  const founder = await addProposals(ctx, state, [watcher.publicPackage]);
  const founded = await createCommit({
    context: mlsContext(ctx),
    state,
    extraProposals: founder,
  });
  state = founded.newState;
  const welcome = founded.welcome;
  if (!welcome) throw new Error("founder welcome missing");
  let watcherState = await joinFromWelcome({
    ctx,
    welcomeMessage: welcome,
    joiner: watcher,
    tree: state.ratchetTree,
  });
  const rest = base.slice(2).map((device) => device.publicPackage);
  if (rest.length > 0) {
    const restProposals = await addProposals(ctx, state, rest);
    const restCommit = await createCommit({
      context: mlsContext(ctx),
      state,
      extraProposals: restProposals,
    });
    state = restCommit.newState;
    const applied = await processMessage({
      context: mlsContext(ctx),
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
    ),
  );
  const committed = await time(() =>
    createCommit({
      context: mlsContext(ctx),
      state,
      extraProposals: proposed.value,
    }),
  );
  const processed = await time(() =>
    processMessage({
      context: mlsContext(ctx),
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

function emptyPrivate(): DeviceMaterial["privatePackage"] {
  return {
    initPrivateKey: new Uint8Array(),
    hpkePrivateKey: new Uint8Array(),
    signaturePrivateKey: new Uint8Array(),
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

function parseArgs(argv: string[]): {
  accounts: number;
  devices: number;
  incremental: boolean;
  out?: string;
} {
  let accounts = 8;
  let devices = 1;
  let incremental = false;
  let out: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--accounts") accounts = Number(argv[++i]);
    else if (arg === "--devices") devices = Number(argv[++i]);
    else if (arg === "--incremental") incremental = true;
    else if (arg === "--out") out = argv[++i];
  }
  if (!Number.isInteger(accounts) || accounts < 2)
    throw new Error("--accounts must be an integer >= 2");
  if (!Number.isInteger(devices) || devices < 1)
    throw new Error("--devices must be an integer >= 1");
  return { accounts, devices, incremental, ...(out ? { out } : {}) };
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
