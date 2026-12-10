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

  head(): number {
    return this.nextSeq - 1;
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
    if (
      keyLatest?.kind === "bind" &&
      (keyLatest.network !== input.network ||
        keyLatest.account !== input.account ||
        keyLatest.deviceId !== input.deviceId)
    ) {
      throw new Error("signature key is already bound to a different device");
    }
    if (deviceLatest?.kind === "bind" && deviceLatest.keyHex === keyHex) {
      return deviceLatest.seq;
    }
    const seq = this.nextSeq++;
    this.events.push({
      seq,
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
    this.events.push({ ...latest, seq, kind: "revoke" });
    return seq;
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
