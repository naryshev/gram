import { describe, expect, it } from "vitest";
import type { DeviceRef, LedgerMessage } from "../src/index.js";

describe("ledger and device types", () => {
  it("exposes firstSeq and lastSeq on LedgerMessage and does not invent messageId", () => {
    const message: LedgerMessage = {
      topicId: "0.0.67890",
      firstSeq: 2,
      lastSeq: 4,
      consensusTimestamp: "1700000000.000000001",
      payload: new Uint8Array([1, 2, 3]),
      payerAccountId: "0.0.1",
    };
    expect(message.firstSeq).toBe(2);
    expect(message.lastSeq).toBe(4);
    expect("messageId" in message).toBe(false);
    const device: DeviceRef = { account: "0.0.1", deviceId: "139e3940e64b5491" };
    expect(device.deviceId).toHaveLength(16);
  });
});
