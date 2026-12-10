/**
 * §8.6 scale benchmark. Usage:
 *   node --experimental-strip-types bench/group-scale.bench.ts --accounts 500 --devices 1
 *   node --experimental-strip-types bench/group-scale.bench.ts --accounts 500 --devices 5 --incremental
 */
import { writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { runScale, type HostInfo, type MemorySnapshot } from "./scale-run.js";

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cpu = cpus()[0];
  const host: HostInfo = {
    runtime: `Node ${process.version}`,
    platform: process.platform,
    arch: process.arch,
    cpuModel: cpu?.model ?? "unknown",
    cpuCount: cpus().length,
    memoryBytes: totalmem(),
  };
  const report = await runScale({
    accounts: args.accounts,
    devicesPerAccount: args.devices,
    incremental: args.incremental,
    host,
    memorySnapshot: (): MemorySnapshot => {
      const memory = process.memoryUsage();
      return {
        rss: memory.rss,
        heapUsed: memory.heapUsed,
        heapTotal: memory.heapTotal,
        external: memory.external,
        arrayBuffers: memory.arrayBuffers,
      };
    },
  });
  const json = JSON.stringify(report, null, 2);
  if (args.out) writeFileSync(args.out, json);
  process.stdout.write(`${json}\n`);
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
  if (!Number.isInteger(accounts) || accounts < 2) {
    throw new Error("--accounts must be an integer >= 2");
  }
  if (!Number.isInteger(devices) || devices < 1) {
    throw new Error("--devices must be an integer >= 1");
  }
  return { accounts, devices, incremental, ...(out ? { out } : {}) };
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
