/** Print MLS Welcome lengths with ratchetTreeExtension off. */
import { encode, mlsMessageEncoder, createCommit } from "ts-mls";
import {
  addProposals,
  createSpikeContext,
  exportedRatchetTree,
  generateDevice,
  loadSuite,
  mlsContext,
  openGroup,
} from "../src/index.js";

async function measure(leaves: number): Promise<void> {
  const suite = await loadSuite();
  const ctx = createSpikeContext(suite);
  const devices = [];
  for (let i = 1; i <= leaves; i++) devices.push(await generateDevice(ctx, "testnet", `0.0.${i}`));
  const creator = devices[0];
  if (!creator) throw new Error("no creator");
  let state = await openGroup(ctx, creator, false);
  const joiners = devices.slice(1);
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
  const welcome = committed.welcome ? encode(mlsMessageEncoder, committed.welcome).length : 0;
  const tree = (await exportedRatchetTree(ctx, state)).length;
  const commit = encode(mlsMessageEncoder, committed.commit).length;
  process.stdout.write(`leaves=${leaves} commit=${commit} welcome=${welcome} tree=${tree}\n`);
}

const leaves = Number(process.argv[2] ?? "2");
measure(leaves).catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
