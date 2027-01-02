import { MemoryDirectory } from "@gram/crypto";

function compareTimestamp(left: string, right: string): number {
  const [ls, ln = "0"] = left.split(".");
  const [rs, rn = "0"] = right.split(".");
  const seconds = BigInt(ls ?? "0") - BigInt(rs ?? "0");
  if (seconds !== 0n) return seconds < 0n ? -1 : 1;
  const nanos = ln.padStart(9, "0");
  const other = rn.padStart(9, "0");
  if (nanos < other) return -1;
  if (nanos > other) return 1;
  return 0;
}

/**
 * MemoryDirectory stamps events with a synthetic clock. MLS `process()` asks
 * `asOfAt` with the real HCS consensus timestamp, so this subclass records the
 * ledger timestamp of each applied directory sequence.
 */
export class LiveDirectory extends MemoryDirectory {
  private readonly stamps: Array<{ seq: number; consensusTimestamp: string }> = [];
  private readonly missedAccounts = new Set<string>();

  note(seq: number, consensusTimestamp: string): void {
    this.stamps.push({ seq, consensusTimestamp });
  }

  override asOfAt(consensusTimestamp: string): number {
    let seq = 0;
    for (const event of this.stamps) {
      if (compareTimestamp(event.consensusTimestamp, consensusTimestamp) <= 0) seq = Math.max(seq, event.seq);
    }
    return seq;
  }

  override async activeDevices(account: string, asOf: number) {
    const active = await super.activeDevices(account, asOf);
    if (active.length === 0) {
      this.missedAccounts.add(account);
    }
    return active;
  }

  drainMissedAccounts(): string[] {
    const out = [...this.missedAccounts];
    this.missedAccounts.clear();
    return out;
  }
}
