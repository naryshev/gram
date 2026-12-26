import {
  deriveDeviceId,
  type AccountId,
  type Bytes,
  type DirectoryResolver,
  type Network,
  type VerifiedDevice,
} from "@gram/protocol";

interface DirectoryEvent {
  seq: number;
  /** `"seconds.nanos"`. `asOfAt` uses this, not a mutable cursor. */
  consensusTimestamp: string;
  kind: "bind" | "revoke";
  network: Network;
  account: AccountId;
  deviceId: string;
  keyHex: string;
  signaturePublicKey: Bytes;
}

/**
 * In-memory directory. `activeDevices(account, asOf)` is the only read path
 * binding checks use. A key or a device id is not silently moved onto a
 * different identity.
 */
export class MemoryDirectory implements DirectoryResolver {
  private events: DirectoryEvent[] = [];
  private nextSeq = 1;
  private clock = 1_700_000_000n;

  head(): number {
    return this.nextSeq - 1;
  }

  /** Latest directory sequence whose consensus time is ≤ `consensusTimestamp`. */
  asOfAt(consensusTimestamp: string): number {
    let seq = 0;
    for (const event of this.events) {
      if (compareTimestamp(event.consensusTimestamp, consensusTimestamp) <= 0) seq = event.seq;
    }
    return seq;
  }

  timestampOf(seq: number): string {
    const event = this.events.find((item) => item.seq === seq);
    if (!event) throw new Error("no directory event at that sequence");
    return event.consensusTimestamp;
  }

  bind(input: {
    network: Network;
    account: AccountId;
    deviceId: string;
    signaturePublicKey: Bytes;
  }): number {
    const keyHex = hex(input.signaturePublicKey);
    const derived = deriveDeviceId(input.signaturePublicKey);
    if (derived !== input.deviceId) {
      throw new Error("device-id is not deriveDeviceId(signature key)");
    }
    const deviceLatest = this.latest(
      (event) =>
        event.network === input.network &&
        event.account === input.account &&
        event.deviceId === input.deviceId,
      Number.POSITIVE_INFINITY,
    );
    if (deviceLatest?.kind === "bind" && deviceLatest.keyHex !== keyHex) {
      throw new Error("device is already bound to a different key");
    }
    const keyLatest = this.latest((event) => event.keyHex === keyHex, Number.POSITIVE_INFINITY);
    if (keyLatest) {
      const same =
        keyLatest.network === input.network &&
        keyLatest.account === input.account &&
        keyLatest.deviceId === input.deviceId;
      if (!same || keyLatest.kind === "revoke") {
        throw new Error("key is already bound");
      }
      return keyLatest.seq;
    }
    if (deviceLatest?.kind === "bind" && deviceLatest.keyHex === keyHex) {
      return deviceLatest.seq;
    }
    const seq = this.nextSeq++;
    this.events.push({
      seq,
      consensusTimestamp: this.stamp(),
      kind: "bind",
      network: input.network,
      account: input.account,
      deviceId: input.deviceId,
      keyHex,
      signaturePublicKey: copy(input.signaturePublicKey),
    });
    return seq;
  }

  revoke(input: { network: Network; account: AccountId; deviceId: string }): number {
    const latest = this.latest(
      (event) =>
        event.network === input.network &&
        event.account === input.account &&
        event.deviceId === input.deviceId,
      Number.POSITIVE_INFINITY,
    );
    if (latest?.kind !== "bind") throw new Error("no active device to revoke");
    const seq = this.nextSeq++;
    this.events.push({ ...latest, seq, consensusTimestamp: this.stamp(), kind: "revoke" });
    return seq;
  }

  /** True when the key was bound to this identity at `asOf`, even if that event is a revoke. */
  boundAt(
    input: { network: Network; account: AccountId; deviceId: string; signaturePublicKey: Bytes },
    asOf: number,
  ): boolean {
    const latest = this.latest((event) => event.keyHex === hex(input.signaturePublicKey), asOf);
    return (
      latest !== undefined &&
      latest.network === input.network &&
      latest.account === input.account &&
      latest.deviceId === input.deviceId
    );
  }

  private stamp(): string {
    const seconds = this.clock++;
    return `${seconds}.000000000`;
  }

  async activeDevices(account: AccountId, asOf: number): Promise<VerifiedDevice[]> {
    const byDevice = new Map<string, DirectoryEvent>();
    for (const event of this.events) {
      if (event.seq > asOf || event.account !== account) continue;
      byDevice.set(`${event.network}/${event.deviceId}`, event);
    }
    const active: VerifiedDevice[] = [];
    for (const event of byDevice.values()) {
      if (event.kind !== "bind") continue;
      active.push({
        network: event.network,
        account: event.account,
        deviceId: event.deviceId,
        signaturePublicKey: copy(event.signaturePublicKey),
      });
    }
    return active;
  }

  private latest(
    match: (event: DirectoryEvent) => boolean,
    asOf: number,
  ): DirectoryEvent | undefined {
    let found: DirectoryEvent | undefined;
    for (const event of this.events) {
      if (event.seq <= asOf && match(event)) found = event;
    }
    return found;
  }
}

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

function copy(bytes: Bytes): Uint8Array {
  return new Uint8Array(bytes);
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
