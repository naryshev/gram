/**
 * Capture ts-mls ratchet trees for the Q10 golden vectors.
 *   node dist-bench/bench/dump-trees.js
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCommit } from "ts-mls";
import {
  addProposals,
  createSpikeContext,
  exportedRatchetTree,
  generateDevice,
  loadSuite,
  mlsContext,
  openGroup,
} from "../src/index.js";

const outDir = join(dirname(fileURLToPath(import.meta.url)), "../../vectors/ratchet-trees");

async function treeFor(leaves: number): Promise<{ bytes: Uint8Array; firstByte: number }> {
  const suite = await loadSuite();
  const ctx = createSpikeContext(suite);
  const devices = [];
  for (let i = 1; i <= leaves; i++) {
    devices.push(await generateDevice(ctx, "testnet", `0.0.${i}`));
  }
  const creator = devices[0];
  if (!creator) throw new Error("no creator");
  let state = await openGroup(ctx, creator, false);
  const joiners = devices.slice(1);
  if (joiners.length > 0) {
    const proposals = await addProposals(
      ctx,
      state,
      joiners.map((device) => device.publicPackage),
      ctx.directory.head(),
    );
    const committed = await createCommit({
      context: mlsContext(ctx, state, ctx.directory.head()),
      state,
      extraProposals: proposals,
      ratchetTreeExtension: false,
    });
    state = committed.newState;
  }
  const bytes = await exportedRatchetTree(ctx, state);
  return { bytes, firstByte: bytes[0] ?? -1 };
}

async function main(): Promise<void> {
  mkdirSync(outDir, { recursive: true });
  const manifest: {
    leaves: number;
    file: string;
    bytes: number;
    firstByte: number;
    sha256: string;
  }[] = [];
  for (const leaves of [2, 8, 500, 2500]) {
    process.stdout.write(`tree ${leaves}\n`);
    const captured = await treeFor(leaves);
    const file = `leaves-${leaves}.bin`;
    writeFileSync(join(outDir, file), captured.bytes);
    manifest.push({
      leaves,
      file,
      bytes: captured.bytes.length,
      firstByte: captured.firstByte,
      sha256: createHash("sha256").update(captured.bytes).digest("hex"),
    });
    process.stdout.write(
      `  ${captured.bytes.length} bytes first=0x${captured.firstByte.toString(16)}\n`,
    );
  }
  writeFileSync(join(outDir, "manifest.json"), JSON.stringify({ trees: manifest }, null, 2));
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
