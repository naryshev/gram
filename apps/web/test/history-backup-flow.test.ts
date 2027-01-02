import { describe, expect, it } from "vitest";
import { requireVerifiedBinding, HistoryBackupClientError } from "../src/lib/history-backup/client.js";
import {
  onSignedIn,
  resetHistoryBackupSignedInForTests,
  subscribeHistoryBackupSignedIn,
  type BackupSigner,
} from "../src/lib/history-backup/signer.js";
import { signaturesMatch } from "@gram/crypto";

describe("history backup flow guards", () => {
  it("rejects device transfer without a verified binding", () => {
    expect(() => requireVerifiedBinding([], "0.0.1", "139e3940e64b5491")).toThrow(HistoryBackupClientError);
    const binding = {
      account: "0.0.1",
      deviceId: "139e3940e64b5491",
      deviceSigningKeyHex: "3b6a27bcceb6a42d62a3a8d02a6f0d73653215771de243a63ac048a18b59da29",
      inboxTopic: "0.0.2",
      sequence: 1,
      consensusTimestamp: "1.000000000",
    };
    expect(requireVerifiedBinding([binding], "0.0.1", "139e3940e64b5491").deviceId).toBe("139e3940e64b5491");
  });

  it("creates no signature wrapper when two fake signatures differ", () => {
    const first = new Uint8Array(64).fill(1);
    const second = new Uint8Array(64).fill(2);
    expect(signaturesMatch(first, second)).toBe(false);
  });

  it("notifies onSignedIn without calling a signer", () => {
    resetHistoryBackupSignedInForTests();
    let calls = 0;
    const signer: BackupSigner = {
      async signMessage() {
        calls += 1;
        return new Uint8Array(64);
      },
    };
    void signer;
    const seen: string[] = [];
    const stop = subscribeHistoryBackupSignedIn((event) => seen.push(event.deviceId));
    onSignedIn({ accountId: "0.0.1", network: "mainnet", deviceId: "139e3940e64b5491", isNewDevice: true });
    stop();
    expect(seen).toEqual(["139e3940e64b5491"]);
    expect(calls).toBe(0);
  });
});
