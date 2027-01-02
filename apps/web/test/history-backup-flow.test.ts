import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { deriveDeviceId, encodeBase64Url } from "@gram/protocol";
import { buildHistoryBackupUnlockText, isHistoryBackupUnlockText } from "@gram/crypto";
import { beforeEach, describe, expect, it } from "vitest";
import {
  HistoryBackupClientError,
  cancelHistoryBackupConfirm,
  confirmHistoryBackupEnable,
  enableHistoryBackup,
  handoffHistoryBackupKey,
  requireVerifiedBinding,
  resetHistoryBackupConfirmForTests,
  verifyWrapKeyBinding,
  type DeviceWrapSigner,
} from "../src/lib/history-backup/client.js";
import {
  backupUnlockText,
  consumeBackupGesture,
  createWalletGesture,
  onSignedIn,
  resetHistoryBackupSignedInForTests,
  subscribeHistoryBackupSignedIn,
  type BackupSigner,
} from "../src/lib/history-backup/signer.js";
import { decodeBase64Url } from "@gram/protocol";
import type { ApiClient } from "@gram/api-client";
import type { VerifiedBinding } from "../src/lib/directory.js";

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function deviceSigner(): DeviceWrapSigner & { publicKey: Uint8Array; secret: Uint8Array } {
  const secret = ed25519.utils.randomSecretKey();
  const publicKey = ed25519.getPublicKey(secret);
  return {
    secret,
    publicKey,
    deviceId: deriveDeviceId(publicKey),
    deviceSigningKeyHex: hex(publicKey),
    async sign(bytes) {
      return ed25519.sign(bytes, secret);
    },
  };
}

function fakeSigner(signature = new Uint8Array(64).fill(7)): BackupSigner & { calls: number; texts: string[] } {
  const signer = {
    calls: 0,
    texts: [] as string[],
    async signHistoryBackupMessage(accountId: string, gesture: ReturnType<typeof createWalletGesture>, text: string) {
      consumeBackupGesture(gesture, accountId);
      signer.calls += 1;
      signer.texts.push(text);
      if (!isHistoryBackupUnlockText(text, { account: accountId, network: "mainnet" })) {
        throw new Error("adapter refused text");
      }
      return new Uint8Array(signature);
    },
  };
  return signer;
}

function memoryApi(): ApiClient & {
  wrappers: Uint8Array[];
  wrapKeys: Map<string, { wrapPk: string; wrapSig: string; keyId: string }>;
  chunks: Map<string, string>;
} {
  const wrappers: Uint8Array[] = [];
  const wrapKeys = new Map<string, { wrapPk: string; wrapSig: string; keyId: string }>();
  const chunks = new Map<string, string>();
  const api = {
    wrappers,
    wrapKeys,
    chunks,
    async historyBackupGet() {
      return {
        enabled: true,
        totalBytes: 0,
        chunkCount: chunks.size,
        lastBackupAt: chunks.size > 0 ? "2027-01-02T00:00:00.000Z" : null,
        updatedAt: "2027-01-02T00:00:00.000Z",
      };
    },
    async historyBackupPut() {
      return api.historyBackupGet();
    },
    async historyBackupPutChunk(body: { ciphertext: string; sha256: string; keyId: string }) {
      chunks.set(body.sha256, body.ciphertext);
      return { chunkId: body.sha256, seq: chunks.size, size: 1, createdAt: "2027-01-02T00:00:00.000Z" };
    },
    async historyBackupListChunks() {
      return { chunks: [...chunks.keys()].map((chunkId, index) => ({ chunkId, keyId: "11".repeat(16), seq: index + 1, size: 1, createdAt: "2027-01-02T00:00:00.000Z" })) };
    },
    async historyBackupPutWrapper(body: { ciphertext: string }) {
      const bytes = decodeBase64Url(body.ciphertext);
      if (!bytes) throw new Error("wrapper ciphertext did not decode");
      wrappers.push(bytes);
      return { wrapperId: encodeBase64Url(sha256(bytes)), seq: wrappers.length, size: bytes.byteLength, createdAt: "2027-01-02T00:00:00.000Z" };
    },
    async historyBackupListWrappers() {
      return {
        wrappers: wrappers.map((bytes, index) => ({
          wrapperId: encodeBase64Url(sha256(bytes)),
          seq: index + 1,
          size: bytes.byteLength,
          createdAt: "2027-01-02T00:00:00.000Z",
        })),
      };
    },
    async historyBackupGetWrapper(wrapperId: string) {
      const found = wrappers.find((bytes) => encodeBase64Url(sha256(bytes)) === wrapperId);
      if (!found) throw new Error("missing wrapper");
      return {
        wrapperId,
        seq: 1,
        size: found.byteLength,
        createdAt: "2027-01-02T00:00:00.000Z",
        ciphertext: encodeBase64Url(found),
      };
    },
    async historyBackupPutWrapKey(body: { wrapPk: string; wrapSig: string; keyId: string }) {
      wrapKeys.set("local", body);
    },
    async historyBackupListWrapKeys() {
      return {
        devices: [...wrapKeys.entries()].map(([deviceId, row]) => ({
          deviceId: deviceId === "local" ? "pending" : deviceId,
          wrapPk: row.wrapPk,
          wrapSig: row.wrapSig,
          keyId: row.keyId,
        })),
      };
    },
  };
  return api as unknown as ApiClient & typeof api;
}

describe("history backup flow guards", () => {
  beforeEach(() => {
    resetHistoryBackupConfirmForTests();
    localStorage.clear();
    Object.defineProperty(navigator, "userActivation", {
      configurable: true,
      value: { isActive: true },
    });
  });

  it("rejects device transfer without a verified binding", () => {
    expect(() => requireVerifiedBinding([], "0.0.1", "139e3940e64b5491")).toThrow(HistoryBackupClientError);
  });

  it("rejects a server-substituted wrap key and a wrap key signed by another device", async () => {
    const recipient = deviceSigner();
    const attacker = deviceSigner();
    const binding: VerifiedBinding = {
      account: "0.0.1",
      deviceId: recipient.deviceId,
      deviceSigningKeyHex: recipient.deviceSigningKeyHex,
      inboxTopic: "0.0.2",
      sequence: 1,
      consensusTimestamp: "1.000000000",
    };
    const wrapPk = encodeBase64Url(new Uint8Array(32).fill(3));
    const keyId = "11".repeat(16);
    const text = new TextEncoder().encode(
      `gram/history-backup/v1/wrap-key\naccount: 0.0.1\ndevice-id: ${recipient.deviceId}\nwrap-pk: ${wrapPk}\nkey-id: ${keyId}`,
    );
    const goodSig = encodeBase64Url(ed25519.sign(text, recipient.secret));
    expect(() =>
      verifyWrapKeyBinding({ binding, accountId: "0.0.1", wrapPk, wrapSig: goodSig, keyId }),
    ).not.toThrow();
    const otherPk = encodeBase64Url(new Uint8Array(32).fill(9));
    expect(() =>
      verifyWrapKeyBinding({ binding, accountId: "0.0.1", wrapPk: otherPk, wrapSig: goodSig, keyId }),
    ).toThrow(HistoryBackupClientError);
    const attackerText = new TextEncoder().encode(
      `gram/history-backup/v1/wrap-key\naccount: 0.0.1\ndevice-id: ${recipient.deviceId}\nwrap-pk: ${wrapPk}\nkey-id: ${keyId}`,
    );
    const badSig = encodeBase64Url(ed25519.sign(attackerText, attacker.secret));
    expect(() =>
      verifyWrapKeyBinding({ binding, accountId: "0.0.1", wrapPk, wrapSig: badSig, keyId }),
    ).toThrow(HistoryBackupClientError);

    const api = memoryApi();
    api.historyBackupListWrapKeys = async () => ({
      devices: [{ deviceId: recipient.deviceId, wrapPk: otherPk, wrapSig: goodSig, keyId }],
    });
    await expect(
      handoffHistoryBackupKey({
        api,
        accountId: "0.0.1",
        recipientDeviceId: recipient.deviceId,
        bindings: [binding],
      }),
    ).rejects.toBeInstanceOf(HistoryBackupClientError);
    expect(api.wrappers).toHaveLength(0);
  });

  it("seals only after a correctly signed wrap key", async () => {
    const sender = deviceSigner();
    const recipient = deviceSigner();
    const api = memoryApi();
    const signer = fakeSigner();
    const accountId = "0.0.42";
    await enableHistoryBackup({
      api,
      signer,
      gesture: createWalletGesture("0.0.42"),
      accountId,
      device: sender,
    });
    const wrapPk = encodeBase64Url(new Uint8Array(32).fill(4));
    const keyId = [...api.wrapKeys.values()][0]?.keyId ?? "";
    const statement = new TextEncoder().encode(
      `gram/history-backup/v1/wrap-key\naccount: ${accountId}\ndevice-id: ${recipient.deviceId}\nwrap-pk: ${wrapPk}\nkey-id: ${keyId}`,
    );
    api.historyBackupListWrapKeys = async () => ({
      devices: [
        {
          deviceId: recipient.deviceId,
          wrapPk,
          wrapSig: encodeBase64Url(ed25519.sign(statement, recipient.secret)),
          keyId,
        },
      ],
    });
    const before = api.wrappers.length;
    await handoffHistoryBackupKey({
      api,
      accountId,
      recipientDeviceId: recipient.deviceId,
      bindings: [
        {
          account: accountId,
          deviceId: recipient.deviceId,
          deviceSigningKeyHex: recipient.deviceSigningKeyHex,
          inboxTopic: "0.0.2",
          sequence: 1,
          consensusTimestamp: "1.000000000",
        },
      ],
    });
    expect(api.wrappers.length).toBe(before + 1);
  });

  it("keeps the backup and offers a recovery code when the second tap is cancelled", async () => {
    const api = memoryApi();
    const device = deviceSigner();
    const signer = fakeSigner();
    const enabled = await enableHistoryBackup({
      api,
      signer,
      gesture: createWalletGesture("0.0.77"),
      accountId: "0.0.77",
      device,
    });
    expect(enabled.needsConfirm).toBe(true);
    expect(api.wrappers.some((wrapper) => wrapper[0] === 1)).toBe(false);
    const cancelled = await cancelHistoryBackupConfirm({ api, accountId: "0.0.77" });
    expect(cancelled.recoveryCode.length).toBeGreaterThan(10);
    expect(api.wrappers.some((wrapper) => wrapper[0] === 1)).toBe(false);
    expect(api.wrappers.some((wrapper) => wrapper[0] === 2)).toBe(true);
    expect(api.wrappers.some((wrapper) => wrapper[0] === 3)).toBe(true);
  });

  it("creates a signature wrapper only after the second matching tap", async () => {
    const api = memoryApi();
    const signer = fakeSigner();
    await enableHistoryBackup({
      api,
      signer,
      gesture: createWalletGesture("0.0.78"),
      accountId: "0.0.78",
      device: deviceSigner(),
    });
    const confirmed = await confirmHistoryBackupEnable({
      api,
      signer,
      gesture: createWalletGesture("0.0.78"),
      accountId: "0.0.78",
    });
    expect(confirmed.deterministic).toBe(true);
    expect(api.wrappers.some((wrapper) => wrapper[0] === 1)).toBe(true);
    expect(signer.calls).toBe(2);
    expect(signer.texts[0]).toBe(buildHistoryBackupUnlockText({ account: "0.0.78", network: "mainnet" }));
  });

  it("does not mint a second backup key when a backup already exists", async () => {
    const api = memoryApi();
    const first = deviceSigner();
    await enableHistoryBackup({
      api,
      signer: fakeSigner(),
      gesture: createWalletGesture("0.0.79"),
      accountId: "0.0.79",
      device: first,
    });
    const wrappersAfterFirst = api.wrappers.length;
    await enableHistoryBackup({
      api,
      signer: fakeSigner(),
      gesture: createWalletGesture("0.0.79"),
      accountId: "0.0.79",
      device: first,
    });
    expect(api.wrappers.length).toBeGreaterThanOrEqual(wrappersAfterFirst);
    const otherDeviceApi = memoryApi();
    otherDeviceApi.historyBackupGet = async () => ({
      enabled: true,
      totalBytes: 12,
      chunkCount: 1,
      lastBackupAt: "2027-01-02T00:00:00.000Z",
      updatedAt: "2027-01-02T00:00:00.000Z",
    });
    await expect(
      enableHistoryBackup({
        api: otherDeviceApi,
        signer: fakeSigner(),
        gesture: createWalletGesture("0.0.80"),
        accountId: "0.0.80",
        device: deviceSigner(),
      }),
    ).rejects.toMatchObject({ code: "backup-exists" });
  });

  it("does not store the wrap secret in localStorage", async () => {
    const api = memoryApi();
    await enableHistoryBackup({
      api,
      signer: fakeSigner(),
      gesture: createWalletGesture("0.0.81"),
      accountId: "0.0.81",
      device: deviceSigner(),
    });
    expect(localStorage.getItem("gram-history-backup-wrap-secret:0.0.81")).toBeNull();
  });

  it("uses one gesture per signature and builds the owned backup text", async () => {
    const gesture = createWalletGesture("0.0.1");
    const signer = fakeSigner();
    const text = backupUnlockText("0.0.1");
    await signer.signHistoryBackupMessage("0.0.1", gesture, text);
    await expect(signer.signHistoryBackupMessage("0.0.1", gesture, text)).rejects.toThrow(/gesture|used/);
  });

  it("rejects an expired gesture and asks the user to tap again", async () => {
    const gesture = createWalletGesture("0.0.1");
    const signer = fakeSigner();
    const realNow = Date.now;
    Date.now = () => realNow() + 5001;
    try {
      await expect(
        signer.signHistoryBackupMessage("0.0.1", gesture, backupUnlockText("0.0.1")),
      ).rejects.toThrow(/tap again/);
    } finally {
      Date.now = realNow;
    }
  });

  it("refuses to create a gesture when the tap is no longer active", () => {
    Object.defineProperty(navigator, "userActivation", {
      configurable: true,
      value: { isActive: false },
    });
    expect(() => createWalletGesture("0.0.1")).toThrow(/tap again/);
  });

  it("notifies onSignedIn without calling a signer", () => {
    resetHistoryBackupSignedInForTests();
    let calls = 0;
    const signer = fakeSigner();
    const original = signer.signHistoryBackupMessage.bind(signer);
    signer.signHistoryBackupMessage = async (...args) => {
      calls += 1;
      return original(...args);
    };
    const seen: string[] = [];
    const stop = subscribeHistoryBackupSignedIn((event) => seen.push(event.deviceId));
    onSignedIn({ accountId: "0.0.1", network: "mainnet", deviceId: "139e3940e64b5491", isNewDevice: true });
    stop();
    expect(seen).toEqual(["139e3940e64b5491"]);
    expect(calls).toBe(0);
  });
});
