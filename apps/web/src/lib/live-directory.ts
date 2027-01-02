import { MemoryDirectory } from "@gram/crypto";
import type { AccountId, Bytes, Network, VerifiedDevice } from "@gram/protocol";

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

interface LiveEvent {
  seq: number;
  consensusTimestamp?: string;
  kind: "bind" | "revoke";
  network: Network;
  account: AccountId;
  deviceId: string;
  signaturePublicKey: Bytes;
}

/**
 * MemoryDirectory stamps events with a synthetic clock. MLS `process()` asks
 * `asOfAt` with the real HCS consensus timestamp, so this subclass records the
 * ledger timestamp of each applied directory sequence and evaluates activity
 * in consensus-time order rather than local ingestion order.
 */
export class LiveDirectory extends MemoryDirectory {
  private readonly stamps: Array<{ seq: number; consensusTimestamp: string }> = [];
  private readonly log: LiveEvent[] = [];

  override bind(input: {
    network: Network;
    account: AccountId;
    deviceId: string;
    signaturePublicKey: Bytes;
  }): number {
    const seq = super.bind(input);
    if (!this.log.some((event) => event.seq === seq)) {
      this.log.push({
        seq,
        kind: "bind",
        network: input.network,
        account: input.account,
        deviceId: input.deviceId,
        signaturePublicKey: new Uint8Array(input.signaturePublicKey),
      });
    }
    return seq;
  }

  override revoke(input: { network: Network; account: AccountId; deviceId: string }): number {
    let previous: LiveEvent | undefined;
    for (const event of this.log) {
      if (
        event.network === input.network &&
        event.account === input.account &&
        event.deviceId === input.deviceId &&
        event.kind === "bind"
      ) {
        previous = event;
      }
    }
    const seq = super.revoke(input);
    this.log.push({
      seq,
      kind: "revoke",
      network: input.network,
      account: input.account,
      deviceId: input.deviceId,
      signaturePublicKey: previous
        ? new Uint8Array(previous.signaturePublicKey)
        : new Uint8Array(),
    });
    return seq;
  }

  note(seq: number, consensusTimestamp: string): void {
    this.stamps.push({ seq, consensusTimestamp });
    const pending = this.log.find((event) => event.seq === seq && !event.consensusTimestamp);
    if (pending) pending.consensusTimestamp = consensusTimestamp;
  }

  override head(): number {
    return this.ordered().length;
  }

  override asOfAt(consensusTimestamp: string): number {
    let count = 0;
    for (const event of this.ordered()) {
      if (compareTimestamp(event.consensusTimestamp ?? "", consensusTimestamp) <= 0) count += 1;
    }
    return count;
  }

  override boundAt(
    input: { network: Network; account: AccountId; deviceId: string; signaturePublicKey: Bytes },
    asOf: number,
  ): boolean {
    const latest = this.latestKey(input.signaturePublicKey, asOf);
    return (
      latest !== undefined &&
      latest.network === input.network &&
      latest.account === input.account &&
      latest.deviceId === input.deviceId
    );
  }

  override async activeDevices(account: AccountId, asOf: number): Promise<VerifiedDevice[]> {
    const byDevice = new Map<string, LiveEvent>();
    for (const event of this.ordered().slice(0, asOf)) {
      if (event.account !== account) continue;
      byDevice.set(`${event.network}/${event.deviceId}`, event);
    }
    const active: VerifiedDevice[] = [];
    for (const event of byDevice.values()) {
      if (event.kind !== "bind") continue;
      active.push({
        network: event.network,
        account: event.account,
        deviceId: event.deviceId,
        signaturePublicKey: new Uint8Array(event.signaturePublicKey),
      });
    }
    return active;
  }

  private ordered(): LiveEvent[] {
    return this.log
      .filter((event) => event.consensusTimestamp)
      .sort((left, right) => {
        const byTime = compareTimestamp(left.consensusTimestamp ?? "", right.consensusTimestamp ?? "");
        return byTime !== 0 ? byTime : left.seq - right.seq;
      });
  }

  private latestKey(signaturePublicKey: Bytes, asOf: number): LiveEvent | undefined {
    const keyHex = hex(signaturePublicKey);
    let found: LiveEvent | undefined;
    for (const event of this.ordered().slice(0, asOf)) {
      if (hex(event.signaturePublicKey) === keyHex) found = event;
    }
    return found;
  }
}

function hex(bytes: Bytes): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte === undefined) throw new Error("short key");
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}
