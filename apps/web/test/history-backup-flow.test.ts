import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { deriveDeviceId, encodeBase64Url } from "@gram/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  HistoryBackupClientError,
  cancelHistoryBackupConfirm,
  confirmHistoryBackupEnable,
  enableHistoryBackup,
  handoffHistoryBackupKey,
  requireVerifiedBinding,
  resetHistoryBackupConfirmForTests,
  readHistoryBackupFloorForTests,
  restoreHistoryBackupWithTap,
  setHistoryBackupClockForTests,
  setHistoryBackupBeforeAppendForTests,
  setHistoryBackupGcIntervalForTests,
  setHistoryBackupOrphanGraceForTests,
  setHistoryBackupStoreNamespaceForTests,
  trySilentHistoryBackupRestore,
  verifyWrapKeyBinding,
  type DeviceWrapSigner,
} from "../src/lib/history-backup/client.js";
import {
  onSignedIn,
  resetHistoryBackupSignedInForTests,
  subscribeHistoryBackupSignedIn,
} from "../src/lib/history-backup/signer.js";
import { createWalletGesture } from "../src/adapters/wallet-connect.js";

const adapterMock = vi.hoisted(() => ({
  signedGestures: new WeakMap<object, { accountId: string; purpose: string }>(),
  signCalls: [] as string[],
}));

vi.mock("../src/adapters/wallet-connect.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/adapters/wallet-connect.js")>();
  const { isHistoryBackupUnlockText } = await import("@gram/crypto");
  return {
    ...actual,
    createWalletGesture(accountId: string, purpose: "history-backup" | "login") {
      const gesture = actual.createWalletGesture(accountId, purpose);
      adapterMock.signedGestures.set(gesture, { accountId, purpose });
      return gesture;
    },
    async signHistoryBackupMessage(accountId: string, gesture: { createdAt: number }, text: string) {
      const record = adapterMock.signedGestures.get(gesture);
      adapterMock.signedGestures.delete(gesture);
      if (!record) throw new Error("Wallet signatures must start from a user tap. Background code must not call signMessage.");
      if (Date.now() - gesture.createdAt > 5000) {
        throw new Error("Wallet signatures must start from a user tap. Background code must not call signMessage.");
      }
      if (record.accountId !== accountId || record.purpose !== "history-backup") {
        throw new Error("Wallet signatures must start from a user tap. Background code must not call signMessage.");
      }
      if (!isHistoryBackupUnlockText(text, { account: accountId, network: "mainnet" })) {
        throw new actual.HistoryBackupSignError();
      }
      adapterMock.signCalls.push(text);
      return new Uint8Array(64).fill(7);
    },
  };
});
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


function memoryApi(): ApiClient & {
  wrappers: Uint8Array[];
  slots: Map<string, Uint8Array>;
  wrapKeys: Map<string, { wrapPk: string; wrapSig: string; keyId: string }>;
  chunks: Map<string, { ciphertext: string; keyId: string; createdAt: string }>;
  deviceId: string;
  now: () => number;
  generation: number;
  refs: Set<string>;
  legacyRefs: Set<string>;
} {
  const slots = new Map<string, Uint8Array>();
  const revisions = new Map<string, number>();
  const wrappers: Uint8Array[] = [];
  const wrapKeys = new Map<string, { wrapPk: string; wrapSig: string; keyId: string }>();
  const chunks = new Map<string, { ciphertext: string; keyId: string; createdAt: string }>();
  const api = {
    wrappers,
    slots,
    wrapKeys,
    chunks,
    deviceId: "local",
    generation: 1,
    now: () => Date.now(),
    async historyBackupGet() {
      return {
        enabled: true,
        totalBytes: 0,
        chunkCount: chunks.size,
        lastBackupAt: chunks.size > 0 ? "2027-01-02T00:00:00.000Z" : null,
        updatedAt: "2027-01-02T00:00:00.000Z",
        generation: api.generation,
      };
    },
    async historyBackupDelete() {
      chunks.clear();
      slots.clear();
      revisions.clear();
      api.refs.clear();
      api.legacyRefs.clear();
      wrappers.length = 0;
      api.generation += 1;
    },
    async historyBackupPut() {
      return api.historyBackupGet();
    },
    async historyBackupPutChunk(body: { ciphertext: string; sha256: string; keyId: string }) {
      const createdAt = new Date(api.now()).toISOString();
      chunks.set(body.sha256, { ciphertext: body.ciphertext, keyId: body.keyId, createdAt });
      return { chunkId: body.sha256, seq: chunks.size, size: 1, createdAt, keyId: body.keyId };
    },
    async historyBackupListChunks() {
      return {
        chunks: [...chunks.entries()].map(([chunkId, row]) => ({
          chunkId,
          keyId: row.keyId,
          seq: 99,
          size: 1,
          createdAt: row.createdAt,
        })),
      };
    },
    async historyBackupGetChunk(chunkId: string) {
      const found = chunks.get(chunkId);
      if (!found) throw new Error("missing chunk");
      return {
        chunkId,
        keyId: found.keyId,
        seq: 1,
        size: 1,
        createdAt: found.createdAt,
        ciphertext: found.ciphertext,
      };
    },
    refs: new Set<string>(),
    legacyRefs: new Set<string>(),
    async historyBackupDeleteChunk(chunkId: string) {
      if (api.refs.has(chunkId) || api.legacyRefs.has(chunkId)) {
        throw Object.assign(new Error("409 history backup chunk is referenced by the manifest"), { status: 409 });
      }
      const found = chunks.get(chunkId);
      if (!found) return;
      if (api.now() - Date.parse(found.createdAt) < 24 * 60 * 60 * 1000) {
        throw Object.assign(new Error("409 history backup chunk is inside the orphan grace window"), { status: 409 });
      }
      chunks.delete(chunkId);
    },
    async historyBackupPutWrapper(
      slot: string,
      body: { ciphertext: string; appendChunkIds: string[] },
      options?: { ifMatch?: string; ifNoneMatch?: string },
    ) {
      const bytes = decodeBase64Url(body.ciphertext);
      if (!bytes) throw new Error("wrapper ciphertext did not decode");
      if (!slots.has(slot) && slots.size >= 32) throw new Error("413 quota");
      if (slot.startsWith("manifest:")) {
        const current = revisions.get(slot);
        if (current === undefined && options?.ifNoneMatch !== "*") {
          throw Object.assign(new Error("412 manifest revision does not match"), { status: 412 });
        }
        if (current !== undefined && options?.ifMatch !== `"${current}"`) {
          throw Object.assign(new Error("412 manifest revision does not match"), { status: 412 });
        }
        for (const chunkId of body.appendChunkIds) {
          if (!chunks.has(chunkId)) {
            throw Object.assign(new Error("409 history backup chunk is not live"), { status: 409 });
          }
          api.refs.add(chunkId);
        }
        revisions.set(slot, (current ?? 0) + 1);
      }
      slots.set(slot, bytes);
      wrappers.splice(0, wrappers.length, ...slots.values());
      return {
        wrapperId: encodeBase64Url(sha256(bytes)),
        slot,
        seq: slots.size,
        size: bytes.byteLength,
        revision: revisions.get(slot) ?? 1,
        createdAt: "2027-01-02T00:00:00.000Z",
      };
    },
    async historyBackupDeleteWrapper(slot: string) {
      if (!slots.has(slot)) throw new Error("404 backup object not found");
      slots.delete(slot);
      wrappers.splice(0, wrappers.length, ...slots.values());
    },
    async historyBackupListWrappers() {
      return {
        wrappers: [...slots.entries()].map(([slot, bytes], index) => ({
          wrapperId: encodeBase64Url(sha256(bytes)),
          slot,
          seq: index + 1,
          size: bytes.byteLength,
          revision: revisions.get(slot) ?? 1,
          createdAt: "2027-01-02T00:00:00.000Z",
        })),
      };
    },
    async historyBackupGetWrapper(wrapperId: string) {
      const found = [...slots.entries()].find(([, bytes]) => encodeBase64Url(sha256(bytes)) === wrapperId);
      if (!found) throw new Error("404 backup object not found");
      return {
        wrapperId,
        slot: found[0],
        seq: 1,
        size: found[1].byteLength,
        revision: revisions.get(found[0]) ?? 1,
        createdAt: "2027-01-02T00:00:00.000Z",
        ciphertext: encodeBase64Url(found[1]),
      };
    },
    async historyBackupPutWrapKey(body: { wrapPk: string; wrapSig: string; keyId: string }) {
      wrapKeys.set(api.deviceId, body);
    },
    async historyBackupListWrapKeys() {
      return {
        devices: [...wrapKeys.entries()].map(([deviceId, row]) => ({
          deviceId,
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
    adapterMock.signCalls.length = 0;
    setHistoryBackupStoreNamespaceForTests("");
    setHistoryBackupClockForTests(() => Date.now());
    setHistoryBackupOrphanGraceForTests(24 * 60 * 60 * 1000);
    setHistoryBackupGcIntervalForTests(0);
    setHistoryBackupBeforeAppendForTests(null);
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
    const accountId = "0.0.42";
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture("0.0.42", "history-backup"),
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
    const enabled = await enableHistoryBackup({
      api,
      gesture: createWalletGesture("0.0.77", "history-backup"),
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
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture("0.0.78", "history-backup"),
      accountId: "0.0.78",
      device: deviceSigner(),
    });
    const confirmed = await confirmHistoryBackupEnable({
      api,
      gesture: createWalletGesture("0.0.78", "history-backup"),
      accountId: "0.0.78",
    });
    expect(confirmed.deterministic).toBe(true);
    expect(api.wrappers.some((wrapper) => wrapper[0] === 1)).toBe(true);
    expect(adapterMock.signCalls).toHaveLength(2);
    expect(adapterMock.signCalls[0]?.startsWith("gram: history-backup v1\n")).toBe(true);
    expect(adapterMock.signCalls[0]).toContain("generation: 1");
    expect(adapterMock.signCalls[0]).toContain("key-id: ");
  });

  it("does not mint a second backup key when a backup already exists", async () => {
    const api = memoryApi();
    const first = deviceSigner();
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture("0.0.79", "history-backup"),
      accountId: "0.0.79",
      device: first,
    });
    const wrappersAfterFirst = api.wrappers.length;
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture("0.0.79", "history-backup"),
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
      generation: 1,
    });
    await expect(
      enableHistoryBackup({
        api: otherDeviceApi,
          gesture: createWalletGesture("0.0.80", "history-backup"),
        accountId: "0.0.80",
        device: deviceSigner(),
      }),
    ).rejects.toMatchObject({ code: "backup-exists" });
  });

  it("restores history after re-enable and later messages on a fresh device", async () => {
    const api = memoryApi();
    const first = deviceSigner();
    const accountId = "0.0.90";
    api.deviceId = first.deviceId;
    setHistoryBackupStoreNamespaceForTests(first.deviceId);
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.91": [{ from: "0.0.91", text: "before", id: "m1" }],
      }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: first,
    });
    await confirmHistoryBackupEnable({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
    });
    const chunksAfterFirst = api.chunks.size;
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: first,
    });
    expect(api.chunks.size).toBe(chunksAfterFirst);
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.91": [
          { from: "0.0.91", text: "before", id: "m1" },
          { from: "0.0.91", text: "after", id: "m2" },
        ],
      }),
    );
    const reenabled = await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: first,
    });
    expect(reenabled.needsConfirm).toBe(false);
    expect(api.chunks.size).toBeGreaterThan(chunksAfterFirst);

    const fresh = deviceSigner();
    const recipientBinding: VerifiedBinding = {
      account: accountId,
      deviceId: fresh.deviceId,
      deviceSigningKeyHex: fresh.deviceSigningKeyHex,
      inboxTopic: "0.0.2",
      sequence: 1,
      consensusTimestamp: "1.000000000",
    };
    api.deviceId = fresh.deviceId;
    setHistoryBackupStoreNamespaceForTests(fresh.deviceId);
    const silent = await trySilentHistoryBackupRestore({ api, accountId, device: fresh });
    expect(silent).toBe(false);
    api.deviceId = first.deviceId;
    setHistoryBackupStoreNamespaceForTests(first.deviceId);
    await handoffHistoryBackupKey({
      api,
      accountId,
      recipientDeviceId: fresh.deviceId,
      bindings: [recipientBinding],
    });
    localStorage.removeItem("gram-bubbles:" + accountId);
    api.deviceId = fresh.deviceId;
    setHistoryBackupStoreNamespaceForTests(fresh.deviceId);
    const restored = await trySilentHistoryBackupRestore({ api, accountId, device: fresh });
    expect(restored).toBe(true);
    const history = JSON.parse(localStorage.getItem("gram-bubbles:" + accountId) ?? "{}") as Record<
      string,
      Array<{ text?: string }>
    >;
    expect(history["0.0.91"]?.map((row) => row.text)).toEqual(["before", "after"]);
  });

  it("skips a corrupt signature wrapper and restores from the next valid one", async () => {
    const api = memoryApi();
    const accountId = "0.0.92";
    const device = deviceSigner();
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({ "0.0.93": [{ from: "0.0.93", text: "kept", id: "m1" }] }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device,
    });
    await confirmHistoryBackupEnable({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
    });
    const existing = [...api.slots.entries()];
    api.slots.clear();
    api.slots.set("2:ffffffffffffffff", new Uint8Array(40).fill(1));
    for (const [slot, bytes] of existing) api.slots.set(slot, bytes);
    api.wrappers.splice(0, api.wrappers.length, ...api.slots.values());
    setHistoryBackupStoreNamespaceForTests("fresh-92");
    localStorage.removeItem("gram-bubbles:" + accountId);
    const restored = await restoreHistoryBackupWithTap({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceSigner(),
    });
    expect(restored["0.0.93"]?.[0]?.text).toBe("kept");
  });

  it("rejects a rolled-back backup generation", async () => {
    const api = memoryApi();
    const accountId = "0.0.94";
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceSigner(),
    });
    setHistoryBackupStoreNamespaceForTests("fresh-94");
    localStorage.setItem(
      "gram-history-backup-manifest-floor:" + accountId + ":fresh-94",
      JSON.stringify({ generation: 2, manifestSeq: 1, listLen: 0, chunkIds: [] }),
    );
    await expect(
      restoreHistoryBackupWithTap({
        api,
          gesture: createWalletGesture(accountId, "history-backup"),
        accountId,
        device: deviceSigner(),
      }),
    ).rejects.toThrow(/rolled back/);
  });

  it("uploads history again after a server-side delete and re-enable", async () => {
    const api = memoryApi();
    const accountId = "0.0.95";
    const device = deviceSigner();
    api.deviceId = device.deviceId;
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({ "0.0.96": [{ from: "0.0.96", text: "again", id: "m1" }] }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device,
    });
    expect(api.chunks.size).toBe(1);
    await api.historyBackupDelete();
    const again = await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device,
    });
    expect(again.needsConfirm).toBe(true);
    expect(api.chunks.size).toBe(1);
  });

  async function seedThreeChunks(accountId: string) {
    const api = memoryApi();
    const device = deviceSigner();
    api.deviceId = device.deviceId;
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.201": [{ from: "0.0.201", text: "one", id: "m1" }],
        "0.0.202": [{ from: "0.0.202", text: "two", id: "m2" }],
        "0.0.203": [{ from: "0.0.203", text: "three", id: "m3" }],
      }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device,
    });
    await confirmHistoryBackupEnable({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
    });
    setHistoryBackupStoreNamespaceForTests("fresh-" + accountId);
    localStorage.removeItem("gram-bubbles:" + accountId);
    return api;
  }

  it("rejects restore when chunk 3 is omitted, chunks are reordered, chunks are duplicated, or the manifest is missing", async () => {
    const omitted = await seedThreeChunks("0.0.301");
    const omittedEntries = [...omitted.chunks.entries()];
    omitted.chunks.delete(omittedEntries[2]![0]);
    await expect(
      restoreHistoryBackupWithTap({
        api: omitted,
          gesture: createWalletGesture("0.0.301", "history-backup"),
        accountId: "0.0.301",
        device: deviceSigner(),
      }),
    ).rejects.toThrow(/gap|reordered|missing|manifest/);

    const reordered = await seedThreeChunks("0.0.302");
    const order = [...reordered.chunks.entries()].reverse();
    reordered.chunks.clear();
    for (const [id, row] of order) reordered.chunks.set(id, row);
    const restoredOrder = await restoreHistoryBackupWithTap({
      api: reordered,
      gesture: createWalletGesture("0.0.302", "history-backup"),
      accountId: "0.0.302",
      device: deviceSigner(),
    });
    expect(restoredOrder["0.0.201"]?.[0]?.text).toBe("one");
    expect(restoredOrder["0.0.203"]?.[0]?.text).toBe("three");

    const swapped = await seedThreeChunks("0.0.303");
    const swappedEntries = [...swapped.chunks.entries()];
    const first = swappedEntries[0]!;
    const second = swappedEntries[1]!;
    swapped.chunks.set(first[0], second[1]);
    await expect(
      restoreHistoryBackupWithTap({
        api: swapped,
          gesture: createWalletGesture("0.0.303", "history-backup"),
        accountId: "0.0.303",
        device: deviceSigner(),
      }),
    ).rejects.toThrow(/does not match|authentication|missing|manifest/);

    const missing = await seedThreeChunks("0.0.304");
    for (const [slot, bytes] of [...missing.slots.entries()]) {
      if (bytes[0] === 4) missing.slots.delete(slot);
    }
    missing.wrappers.splice(0, missing.wrappers.length, ...missing.slots.values());
    await expect(
      restoreHistoryBackupWithTap({
        api: missing,
          gesture: createWalletGesture("0.0.304", "history-backup"),
        accountId: "0.0.304",
        device: deviceSigner(),
      }),
    ).rejects.toThrow(/manifest is missing/);
  });

  it("enables and disables forty times without hitting the wrapper cap", async () => {
    const api = memoryApi();
    const accountId = "0.0.410";
    const device = deviceSigner();
    api.deviceId = device.deviceId;
    for (let i = 0; i < 40; i++) {
      const enabled = await enableHistoryBackup({
        api,
          gesture: createWalletGesture(accountId, "history-backup"),
        accountId,
        device,
      });
      if (enabled.needsConfirm) await cancelHistoryBackupConfirm({ api, accountId });
    }
    expect(api.wrappers.length).toBeLessThanOrEqual(32);
  });

  it("re-enables after a full delete and restores on a fresh device", async () => {
    const api = memoryApi();
    const accountId = "0.0.420";
    const first = deviceSigner();
    api.deviceId = first.deviceId;
    setHistoryBackupStoreNamespaceForTests(first.deviceId);
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({ "0.0.421": [{ from: "0.0.421", text: "kept", id: "m1" }] }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: first,
    });
    await confirmHistoryBackupEnable({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
    });
    await api.historyBackupDelete();
    const reenabled = await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: first,
    });
    expect(reenabled.needsConfirm).toBe(true);
    await confirmHistoryBackupEnable({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
    });
    expect(api.chunks.size).toBeGreaterThan(0);
    expect([...api.slots.values()].some((wrapper) => wrapper[0] === 1)).toBe(true);

    const fresh = deviceSigner();
    api.deviceId = fresh.deviceId;
    setHistoryBackupStoreNamespaceForTests(fresh.deviceId);
    localStorage.removeItem("gram-bubbles:" + accountId);
    const restored = await restoreHistoryBackupWithTap({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: fresh,
    });
    expect(restored["0.0.421"]?.[0]?.text).toBe("kept");

    const recoveryApi = memoryApi();
    const recoveryAccount = "0.0.422";
    const recoveryDevice = deviceSigner();
    recoveryApi.deviceId = recoveryDevice.deviceId;
    setHistoryBackupStoreNamespaceForTests(recoveryDevice.deviceId);
    localStorage.setItem(
      "gram-bubbles:" + recoveryAccount,
      JSON.stringify({ "0.0.423": [{ from: "0.0.423", text: "code", id: "m2" }] }),
    );
    await enableHistoryBackup({
      api: recoveryApi,
      gesture: createWalletGesture(recoveryAccount, "history-backup"),
      accountId: recoveryAccount,
      device: recoveryDevice,
    });
    const cancelled = await cancelHistoryBackupConfirm({ api: recoveryApi, accountId: recoveryAccount });
    await recoveryApi.historyBackupDelete();
    const again = await enableHistoryBackup({
      api: recoveryApi,
      gesture: createWalletGesture(recoveryAccount, "history-backup"),
      accountId: recoveryAccount,
      device: recoveryDevice,
    });
    expect(again.needsConfirm).toBe(true);
    const recovered = await cancelHistoryBackupConfirm({ api: recoveryApi, accountId: recoveryAccount });
    expect(recoveryApi.chunks.size).toBeGreaterThan(0);
    const recoveryFresh = deviceSigner();
    recoveryApi.deviceId = recoveryFresh.deviceId;
    setHistoryBackupStoreNamespaceForTests(recoveryFresh.deviceId);
    localStorage.removeItem("gram-bubbles:" + recoveryAccount);
    const fromCode = await restoreHistoryBackupWithTap({
      api: recoveryApi,
      gesture: createWalletGesture(recoveryAccount, "history-backup"),
      accountId: recoveryAccount,
      device: recoveryFresh,
      recoveryCode: recovered.recoveryCode,
    });
    expect(fromCode["0.0.423"]?.[0]?.text).toBe("code");
    expect(cancelled.recoveryCode.length).toBeGreaterThan(10);
  });

  it("rejects an older same-generation manifest served with a chunk prefix", async () => {
    const api = memoryApi();
    const accountId = "0.0.430";
    const device = deviceSigner();
    api.deviceId = device.deviceId;
    setHistoryBackupStoreNamespaceForTests(device.deviceId);
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.431": [{ from: "0.0.431", text: "one", id: "m1" }],
        "0.0.432": [{ from: "0.0.432", text: "two", id: "m2" }],
      }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device,
    });
    await confirmHistoryBackupEnable({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
    });
    const olderManifest = api.slots.get("manifest:1");
    const olderChunks = new Map(api.chunks);
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.431": [{ from: "0.0.431", text: "one", id: "m1" }],
        "0.0.432": [{ from: "0.0.432", text: "two", id: "m2" }],
        "0.0.433": [{ from: "0.0.433", text: "three", id: "m3" }],
      }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device,
    });
    expect(olderManifest).toBeTruthy();
    api.chunks.clear();
    for (const [id, row] of olderChunks) api.chunks.set(id, row);
    if (olderManifest) api.slots.set("manifest:1", olderManifest);
    localStorage.removeItem("gram-bubbles:" + accountId);
    await expect(
      restoreHistoryBackupWithTap({
        api,
          gesture: createWalletGesture(accountId, "history-backup"),
        accountId,
        device,
      }),
    ).rejects.toThrow(/manifest rolled back/);
  });

  it("keeps restore working after another device re-enables from a stale manifest", async () => {
    const api = memoryApi();
    const accountId = "0.0.440";
    const deviceA = deviceSigner();
    const deviceB = deviceSigner();
    api.deviceId = deviceA.deviceId;
    setHistoryBackupStoreNamespaceForTests("device-a");
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({ "0.0.441": [{ from: "0.0.441", text: "one", id: "m1" }] }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceA,
    });
    await confirmHistoryBackupEnable({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
    });

    api.deviceId = deviceB.deviceId;
    setHistoryBackupStoreNamespaceForTests("device-b");
    localStorage.removeItem("gram-bubbles:" + accountId);
    const restoredB = await restoreHistoryBackupWithTap({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceB,
    });
    expect(restoredB["0.0.441"]?.[0]?.text).toBe("one");

    api.deviceId = deviceA.deviceId;
    setHistoryBackupStoreNamespaceForTests("device-a");
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.441": [{ from: "0.0.441", text: "one", id: "m1" }],
        "0.0.442": [{ from: "0.0.442", text: "two", id: "m2" }],
      }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceA,
    });
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.441": [{ from: "0.0.441", text: "one", id: "m1" }],
        "0.0.442": [{ from: "0.0.442", text: "two", id: "m2" }],
        "0.0.443": [{ from: "0.0.443", text: "three", id: "m3" }],
      }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceA,
    });

    api.deviceId = deviceB.deviceId;
    setHistoryBackupStoreNamespaceForTests("device-b");
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceB,
    });

    setHistoryBackupStoreNamespaceForTests("fresh-440");
    localStorage.removeItem("gram-bubbles:" + accountId);
    const fresh = await restoreHistoryBackupWithTap({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceSigner(),
    });
    expect(fresh["0.0.443"]?.[0]?.text).toBe("three");

    setHistoryBackupStoreNamespaceForTests("device-a");
    const again = await restoreHistoryBackupWithTap({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceA,
    });
    expect(again["0.0.442"]?.[0]?.text).toBe("two");
  });

  it("restores committed messages after an abandoned upload", async () => {
    const api = memoryApi();
    const accountId = "0.0.450";
    const deviceA = deviceSigner();
    const deviceB = deviceSigner();
    let now = 1_000_000;
    setHistoryBackupClockForTests(() => now);
    setHistoryBackupOrphanGraceForTests(1_000);
    api.deviceId = deviceA.deviceId;
    setHistoryBackupStoreNamespaceForTests("reserve-a");
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.451": [{ from: "0.0.451", text: "a1", id: "a1" }],
        "0.0.452": [{ from: "0.0.452", text: "a2", id: "a2" }],
      }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceA,
    });
    await confirmHistoryBackupEnable({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
    });

    const originalPut = api.historyBackupPutChunk.bind(api);
    api.historyBackupPutChunk = async () => {
      throw new Error("upload abandoned");
    };
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.451": [{ from: "0.0.451", text: "a1", id: "a1" }],
        "0.0.452": [{ from: "0.0.452", text: "a2", id: "a2" }],
        "0.0.453": [{ from: "0.0.453", text: "lost-a", id: "a3" }],
        "0.0.454": [{ from: "0.0.454", text: "lost-b", id: "a4" }],
      }),
    );
    await expect(
      enableHistoryBackup({
        api,
          gesture: createWalletGesture(accountId, "history-backup"),
        accountId,
        device: deviceA,
      }),
    ).rejects.toThrow(/abandoned/);
    api.historyBackupPutChunk = originalPut;

    api.deviceId = deviceB.deviceId;
    setHistoryBackupStoreNamespaceForTests("reserve-b");
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.455": [{ from: "0.0.455", text: "from-b", id: "b1" }],
      }),
    );
    await restoreHistoryBackupWithTap({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceB,
    });
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.451": [{ from: "0.0.451", text: "a1", id: "a1" }],
        "0.0.452": [{ from: "0.0.452", text: "a2", id: "a2" }],
        "0.0.455": [{ from: "0.0.455", text: "from-b", id: "b1" }],
      }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceB,
    });

    now += 2_000;
    setHistoryBackupStoreNamespaceForTests("reserve-fresh");
    localStorage.removeItem("gram-bubbles:" + accountId);
    const restored = await restoreHistoryBackupWithTap({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceSigner(),
    });
    expect(restored["0.0.451"]?.[0]?.text).toBe("a1");
    expect(restored["0.0.452"]?.[0]?.text).toBe("a2");
    expect(restored["0.0.455"]?.[0]?.text).toBe("from-b");
    expect(restored["0.0.453"]).toBeUndefined();

    api.deviceId = deviceA.deviceId;
    setHistoryBackupStoreNamespaceForTests("reserve-a");
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.451": [{ from: "0.0.451", text: "a1", id: "a1" }],
        "0.0.452": [{ from: "0.0.452", text: "a2", id: "a2" }],
        "0.0.453": [{ from: "0.0.453", text: "lost-a", id: "a3" }],
        "0.0.454": [{ from: "0.0.454", text: "lost-b", id: "a4" }],
        "0.0.455": [{ from: "0.0.455", text: "from-b", id: "b1" }],
      }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceA,
    });
    setHistoryBackupStoreNamespaceForTests("reserve-fresh-2");
    localStorage.removeItem("gram-bubbles:" + accountId);
    const again = await restoreHistoryBackupWithTap({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceSigner(),
    });
    expect(again["0.0.453"]?.[0]?.text).toBe("lost-a");
    expect(again["0.0.454"]?.[0]?.text).toBe("lost-b");
    expect(again["0.0.455"]?.[0]?.text).toBe("from-b");
  });

  it("does not store the wrap secret in localStorage", async () => {
    const api = memoryApi();
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture("0.0.81", "history-backup"),
      accountId: "0.0.81",
      device: deviceSigner(),
    });
    expect(localStorage.getItem("gram-history-backup-wrap-secret:0.0.81")).toBeNull();
  });

  it("consumes the gesture inside enableHistoryBackup and rejects reuse", async () => {
    const api = memoryApi();
    const gesture = createWalletGesture("0.0.91", "history-backup");
    await enableHistoryBackup({
      api,
      gesture,
      accountId: "0.0.91",
      device: deviceSigner(),
    });
    await expect(
      confirmHistoryBackupEnable({
        api,
        gesture,
        accountId: "0.0.91",
      }),
    ).rejects.toThrow(/gesture|used|tap again|user tap/);
  });

  it("rejects a gesture minted for another account or purpose through the client", async () => {
    const api = memoryApi();
    await expect(
      enableHistoryBackup({
        api,
          gesture: createWalletGesture("0.0.111", "history-backup"),
        accountId: "0.0.701",
        device: deviceSigner(),
      }),
    ).rejects.toThrow(/another account or purpose|user tap/);
    await expect(
      enableHistoryBackup({
        api,
          gesture: createWalletGesture("0.0.702", "login"),
        accountId: "0.0.702",
        device: deviceSigner(),
      }),
    ).rejects.toThrow(/another account or purpose|user tap/);
  });

  it("rejects an expired gesture through the client and reports expiry", async () => {
    const gesture = createWalletGesture("0.0.1", "history-backup");
    const realNow = Date.now;
    Date.now = () => realNow() + 5001;
    try {
      await expect(
        enableHistoryBackup({
          api: memoryApi(),
              gesture,
          accountId: "0.0.1",
          device: deviceSigner(),
        }),
      ).rejects.toThrow(/tap again|user tap/);
    } finally {
      Date.now = realNow;
    }
  });

  it("refuses to create a gesture when the tap is no longer active", () => {
    Object.defineProperty(navigator, "userActivation", {
      configurable: true,
      value: { isActive: false },
    });
    expect(() => createWalletGesture("0.0.1", "history-backup")).toThrow(/user tap|tap again/);
  });

  it("notifies onSignedIn without calling a signer", () => {
    resetHistoryBackupSignedInForTests();
    const callsBefore = adapterMock.signCalls.length;
    const seen: string[] = [];
    const stop = subscribeHistoryBackupSignedIn((event) => seen.push(event.deviceId));
    onSignedIn({ accountId: "0.0.1", network: "mainnet", deviceId: "139e3940e64b5491", isNewDevice: true });
    stop();
    expect(seen).toEqual(["139e3940e64b5491"]);
    expect(adapterMock.signCalls.length).toBe(callsBefore);
  });

  async function pauseAfterUpload(): Promise<{ resume: () => void; uploaded: Promise<void> }> {
    let resume: () => void = () => undefined;
    let uploaded: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const seen = new Promise<void>((resolve) => {
      uploaded = resolve;
    });
    let paused = false;
    setHistoryBackupBeforeAppendForTests(async () => {
      if (paused) return;
      paused = true;
      uploaded();
      await gate;
    });
    return { resume, uploaded: seen };
  }

  it("does not let another device GC a chunk that is still inside the 24 h grace window", async () => {
    const api = memoryApi();
    const accountId = "0.0.460";
    const deviceA = deviceSigner();
    const deviceB = deviceSigner();
    const now = Date.parse("2027-01-02T00:00:00.000Z");
    api.now = () => now;
    setHistoryBackupClockForTests(() => now);
    api.deviceId = deviceA.deviceId;
    setHistoryBackupStoreNamespaceForTests("mid-a");
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({ "0.0.461": [{ from: "0.0.461", text: "kept", id: "a1" }] }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceA,
    });
    await confirmHistoryBackupEnable({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
    });
    const before = new Set(api.chunks.keys());
    const pause = await pauseAfterUpload();
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.461": [{ from: "0.0.461", text: "kept", id: "a1" }],
        "0.0.462": [{ from: "0.0.462", text: "pending-a", id: "a2" }],
      }),
    );
    const uploading = enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceA,
    });
    await pause.uploaded;
    const pendingId = [...api.chunks.keys()].find((id) => !before.has(id));
    expect(pendingId).toBeTruthy();

    api.deviceId = deviceB.deviceId;
    setHistoryBackupStoreNamespaceForTests("mid-b");
    await restoreHistoryBackupWithTap({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceB,
    });
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.461": [{ from: "0.0.461", text: "kept", id: "a1" }],
        "0.0.463": [{ from: "0.0.463", text: "from-b", id: "b1" }],
      }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceB,
    });
    expect(api.chunks.has(pendingId!)).toBe(true);

    api.deviceId = deviceA.deviceId;
    setHistoryBackupStoreNamespaceForTests("mid-a");
    pause.resume();
    await uploading;
    setHistoryBackupBeforeAppendForTests(null);
    setHistoryBackupStoreNamespaceForTests("mid-fresh");
    localStorage.removeItem("gram-bubbles:" + accountId);
    const restored = await restoreHistoryBackupWithTap({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceSigner(),
    });
    expect(restored["0.0.462"]?.[0]?.text).toBe("pending-a");
    expect(restored["0.0.463"]?.[0]?.text).toBe("from-b");
  });

  it("mutation: GC must keep an unreferenced chunk younger than 24 h", async () => {
    const api = memoryApi();
    const accountId = "0.0.470";
    const deviceA = deviceSigner();
    const deviceB = deviceSigner();
    const now = Date.parse("2027-01-02T00:00:00.000Z");
    api.now = () => now;
    setHistoryBackupClockForTests(() => now);
    api.deviceId = deviceA.deviceId;
    setHistoryBackupStoreNamespaceForTests("mut-mid-a");
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({ "0.0.471": [{ from: "0.0.471", text: "kept", id: "a1" }] }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceA,
    });
    await confirmHistoryBackupEnable({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
    });
    const before = new Set(api.chunks.keys());
    const pause = await pauseAfterUpload();
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.471": [{ from: "0.0.471", text: "kept", id: "a1" }],
        "0.0.472": [{ from: "0.0.472", text: "young", id: "a2" }],
      }),
    );
    const uploading = enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceA,
    });
    await pause.uploaded;
    const pendingId = [...api.chunks.keys()].find((id) => !before.has(id));
    api.deviceId = deviceB.deviceId;
    setHistoryBackupStoreNamespaceForTests("mut-mid-b");
    await restoreHistoryBackupWithTap({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceB,
    });
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.471": [{ from: "0.0.471", text: "kept", id: "a1" }],
        "0.0.473": [{ from: "0.0.473", text: "from-b", id: "b1" }],
      }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceB,
    });
    expect(pendingId && api.chunks.has(pendingId)).toBe(true);
    api.deviceId = deviceA.deviceId;
    setHistoryBackupStoreNamespaceForTests("mut-mid-a");
    pause.resume();
    await uploading;
    setHistoryBackupBeforeAppendForTests(null);
  });

  it("re-uploads a chunk that another device GC'd after a gap longer than 24 h", async () => {
    const api = memoryApi();
    const accountId = "0.0.480";
    const deviceA = deviceSigner();
    const deviceB = deviceSigner();
    let now = Date.parse("2027-01-02T00:00:00.000Z");
    api.now = () => now;
    setHistoryBackupClockForTests(() => now);
    api.deviceId = deviceA.deviceId;
    setHistoryBackupStoreNamespaceForTests("gap-a");
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({ "0.0.481": [{ from: "0.0.481", text: "kept", id: "a1" }] }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceA,
    });
    await confirmHistoryBackupEnable({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
    });
    const before = new Set(api.chunks.keys());
    const pause = await pauseAfterUpload();
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.481": [{ from: "0.0.481", text: "kept", id: "a1" }],
        "0.0.482": [{ from: "0.0.482", text: "late-a", id: "a2" }],
      }),
    );
    const uploading = enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceA,
    });
    await pause.uploaded;
    const pendingId = [...api.chunks.keys()].find((id) => !before.has(id));
    expect(pendingId).toBeTruthy();
    now += 25 * 60 * 60 * 1000;

    api.deviceId = deviceB.deviceId;
    setHistoryBackupStoreNamespaceForTests("gap-b");
    await restoreHistoryBackupWithTap({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceB,
    });
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.481": [{ from: "0.0.481", text: "kept", id: "a1" }],
        "0.0.483": [{ from: "0.0.483", text: "from-b", id: "b1" }],
      }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceB,
    });
    expect(api.chunks.has(pendingId!)).toBe(false);

    api.deviceId = deviceA.deviceId;
    setHistoryBackupStoreNamespaceForTests("gap-a");
    pause.resume();
    await uploading;
    setHistoryBackupBeforeAppendForTests(null);
    expect([...api.chunks.keys()].some((id) => id !== pendingId)).toBe(true);
    setHistoryBackupStoreNamespaceForTests("gap-fresh");
    localStorage.removeItem("gram-bubbles:" + accountId);
    const restored = await restoreHistoryBackupWithTap({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceSigner(),
    });
    expect(restored["0.0.482"]?.[0]?.text).toBe("late-a");
    expect(restored["0.0.483"]?.[0]?.text).toBe("from-b");
  });

  it("mutation: append must re-upload a chunk that disappeared before CAS", async () => {
    const api = memoryApi();
    const accountId = "0.0.490";
    const deviceA = deviceSigner();
    const deviceB = deviceSigner();
    let now = Date.parse("2027-01-02T00:00:00.000Z");
    api.now = () => now;
    setHistoryBackupClockForTests(() => now);
    api.deviceId = deviceA.deviceId;
    setHistoryBackupStoreNamespaceForTests("mut-gap-a");
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({ "0.0.491": [{ from: "0.0.491", text: "kept", id: "a1" }] }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceA,
    });
    await confirmHistoryBackupEnable({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
    });
    const pause = await pauseAfterUpload();
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.491": [{ from: "0.0.491", text: "kept", id: "a1" }],
        "0.0.492": [{ from: "0.0.492", text: "late-a", id: "a2" }],
      }),
    );
    const uploading = enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceA,
    });
    await pause.uploaded;
    now += 25 * 60 * 60 * 1000;
    api.deviceId = deviceB.deviceId;
    setHistoryBackupStoreNamespaceForTests("mut-gap-b");
    await restoreHistoryBackupWithTap({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceB,
    });
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.491": [{ from: "0.0.491", text: "kept", id: "a1" }],
        "0.0.493": [{ from: "0.0.493", text: "from-b", id: "b1" }],
      }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceB,
    });
    api.deviceId = deviceA.deviceId;
    setHistoryBackupStoreNamespaceForTests("mut-gap-a");
    pause.resume();
    await uploading;
    setHistoryBackupBeforeAppendForTests(null);
    setHistoryBackupStoreNamespaceForTests("mut-gap-fresh");
    localStorage.removeItem("gram-bubbles:" + accountId);
    const restored = await restoreHistoryBackupWithTap({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceSigner(),
    });
    expect(restored["0.0.492"]?.[0]?.text).toBe("late-a");
  });

  it("keeps the floor unchanged after a lower generation and a later older manifest", async () => {
    const api = memoryApi();
    const accountId = "0.0.500";
    const device = deviceSigner();
    api.deviceId = device.deviceId;
    setHistoryBackupStoreNamespaceForTests(device.deviceId);
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.501": [{ from: "0.0.501", text: "one", id: "m1" }],
        "0.0.502": [{ from: "0.0.502", text: "two", id: "m2" }],
      }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device,
    });
    await confirmHistoryBackupEnable({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
    });
    const gen1Slots = new Map(api.slots);
    const gen1Chunks = new Map(api.chunks);
    await api.historyBackupDelete();
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device,
    });
    await confirmHistoryBackupEnable({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
    });
    const olderManifest = api.slots.get("manifest:2");
    const olderChunks = new Map(api.chunks);
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.501": [{ from: "0.0.501", text: "one", id: "m1" }],
        "0.0.502": [{ from: "0.0.502", text: "two", id: "m2" }],
        "0.0.503": [{ from: "0.0.503", text: "three", id: "m3" }],
      }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device,
    });
    const floor = readHistoryBackupFloorForTests(accountId);
    expect(floor?.generation).toBe(2);
    expect(floor?.listLen).toBe(3);
    const gen2Slots = new Map(api.slots);
    const gen2Chunks = new Map(api.chunks);

    api.generation = 1;
    api.slots.clear();
    for (const [slot, bytes] of gen1Slots) api.slots.set(slot, bytes);
    api.chunks.clear();
    for (const [id, row] of gen1Chunks) api.chunks.set(id, row);
    localStorage.removeItem("gram-bubbles:" + accountId);
    await expect(
      restoreHistoryBackupWithTap({
        api,
          gesture: createWalletGesture(accountId, "history-backup"),
        accountId,
        device,
      }),
    ).rejects.toThrow(/generation rolled back/);
    expect(readHistoryBackupFloorForTests(accountId)).toEqual(floor);

    api.generation = 2;
    api.slots.clear();
    for (const [slot, bytes] of gen2Slots) api.slots.set(slot, bytes);
    if (olderManifest) api.slots.set("manifest:2", olderManifest);
    api.chunks.clear();
    for (const [id, row] of olderChunks) api.chunks.set(id, row);
    await expect(
      restoreHistoryBackupWithTap({
        api,
          gesture: createWalletGesture(accountId, "history-backup"),
        accountId,
        device,
      }),
    ).rejects.toThrow(/manifest rolled back/);
    expect(readHistoryBackupFloorForTests(accountId)).toEqual(floor);
    expect(gen2Chunks.size).toBeGreaterThan(olderChunks.size);
  });

  it("mutation: a failed lower-generation restore must not clear the manifest floor", async () => {
    const api = memoryApi();
    const accountId = "0.0.510";
    const device = deviceSigner();
    api.deviceId = device.deviceId;
    setHistoryBackupStoreNamespaceForTests(device.deviceId);
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.511": [{ from: "0.0.511", text: "one", id: "m1" }],
        "0.0.512": [{ from: "0.0.512", text: "two", id: "m2" }],
      }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device,
    });
    await confirmHistoryBackupEnable({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
    });
    await api.historyBackupDelete();
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device,
    });
    await confirmHistoryBackupEnable({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
    });
    const olderManifest = api.slots.get("manifest:2");
    const olderChunks = new Map(api.chunks);
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.511": [{ from: "0.0.511", text: "one", id: "m1" }],
        "0.0.512": [{ from: "0.0.512", text: "two", id: "m2" }],
        "0.0.513": [{ from: "0.0.513", text: "three", id: "m3" }],
      }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device,
    });
    const floor = readHistoryBackupFloorForTests(accountId);
    api.generation = 1;
    localStorage.removeItem("gram-bubbles:" + accountId);
    await expect(
      restoreHistoryBackupWithTap({
        api,
          gesture: createWalletGesture(accountId, "history-backup"),
        accountId,
        device,
      }),
    ).rejects.toThrow(/generation rolled back|manifest|missing/);
    api.generation = 2;
    if (olderManifest) api.slots.set("manifest:2", olderManifest);
    api.chunks.clear();
    for (const [id, row] of olderChunks) api.chunks.set(id, row);
    await expect(
      restoreHistoryBackupWithTap({
        api,
          gesture: createWalletGesture(accountId, "history-backup"),
        accountId,
        device,
      }),
    ).rejects.toThrow(/manifest rolled back/);
    expect(readHistoryBackupFloorForTests(accountId)).toEqual(floor);
  });

  it("keeps a committed backup when orphan GC fails", async () => {
    const api = memoryApi();
    const accountId = "0.0.520";
    const device = deviceSigner();
    api.deviceId = device.deviceId;
    setHistoryBackupStoreNamespaceForTests(device.deviceId);
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({ "0.0.521": [{ from: "0.0.521", text: "kept", id: "m1" }] }),
    );
    const originalDelete = api.historyBackupDeleteChunk.bind(api);
    api.historyBackupDeleteChunk = async () => {
      throw Object.assign(new Error("429 rate limited"), { status: 429 });
    };
    const enabled = await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device,
    });
    expect(enabled.needsConfirm).toBe(true);
    api.historyBackupDeleteChunk = originalDelete;
    expect(api.chunks.size).toBe(1);
    await confirmHistoryBackupEnable({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
    });
    setHistoryBackupStoreNamespaceForTests("fresh-520");
    localStorage.removeItem("gram-bubbles:" + accountId);
    const restored = await restoreHistoryBackupWithTap({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device: deviceSigner(),
    });
    expect(restored["0.0.521"]?.[0]?.text).toBe("kept");
  });

  it("runs orphan GC on a sync with no new chunks", async () => {
    const api = memoryApi();
    const accountId = "0.0.530";
    const device = deviceSigner();
    let now = Date.parse("2027-01-02T00:00:00.000Z");
    api.now = () => now;
    setHistoryBackupClockForTests(() => now);
    api.deviceId = device.deviceId;
    setHistoryBackupStoreNamespaceForTests(device.deviceId);
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({ "0.0.531": [{ from: "0.0.531", text: "kept", id: "m1" }] }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device,
    });
    await confirmHistoryBackupEnable({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
    });
    api.chunks.set("orphan-old", {
      ciphertext: "eA",
      keyId: "11".repeat(16),
      createdAt: new Date(now).toISOString(),
    });
    now += 25 * 60 * 60 * 1000;
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device,
    });
    expect(api.chunks.has("orphan-old")).toBe(false);
  });

  it("does not GC a legacy-protected chunk that is absent from the manifest", async () => {
    const api = memoryApi();
    const accountId = "0.0.532";
    const device = deviceSigner();
    let now = Date.parse("2027-01-02T00:00:00.000Z");
    api.now = () => now;
    setHistoryBackupClockForTests(() => now);
    api.deviceId = device.deviceId;
    setHistoryBackupStoreNamespaceForTests(device.deviceId);
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({ "0.0.533": [{ from: "0.0.533", text: "kept", id: "m1" }] }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device,
    });
    await confirmHistoryBackupEnable({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
    });
    api.chunks.set("legacy-orphan", {
      ciphertext: "eA",
      keyId: "11".repeat(16),
      createdAt: new Date(now).toISOString(),
    });
    api.legacyRefs.add("legacy-orphan");
    now += 25 * 60 * 60 * 1000;
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device,
    });
    expect(api.chunks.has("legacy-orphan")).toBe(true);
  });

  it("runs orphan GC before retrying an upload that exceeded quota", async () => {
    const api = memoryApi();
    const accountId = "0.0.540";
    const device = deviceSigner();
    let now = Date.parse("2027-01-02T00:00:00.000Z");
    api.now = () => now;
    setHistoryBackupClockForTests(() => now);
    api.deviceId = device.deviceId;
    setHistoryBackupStoreNamespaceForTests(device.deviceId);
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({ "0.0.541": [{ from: "0.0.541", text: "kept", id: "m1" }] }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device,
    });
    await confirmHistoryBackupEnable({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
    });
    api.chunks.set("orphan-quota", {
      ciphertext: "eA",
      keyId: "11".repeat(16),
      createdAt: new Date(now).toISOString(),
    });
    now += 25 * 60 * 60 * 1000;
    const originalPut = api.historyBackupPutChunk.bind(api);
    let blocked = false;
    api.historyBackupPutChunk = async (body) => {
      if (!blocked && api.chunks.has("orphan-quota")) {
        blocked = true;
        throw new Error("413 history backup quota exceeded");
      }
      return originalPut(body);
    };
    localStorage.setItem(
      "gram-bubbles:" + accountId,
      JSON.stringify({
        "0.0.541": [{ from: "0.0.541", text: "kept", id: "m1" }],
        "0.0.542": [{ from: "0.0.542", text: "more", id: "m2" }],
      }),
    );
    await enableHistoryBackup({
      api,
      gesture: createWalletGesture(accountId, "history-backup"),
      accountId,
      device,
    });
    expect(blocked).toBe(true);
    expect(api.chunks.has("orphan-quota")).toBe(false);
    expect(api.chunks.size).toBe(2);
  });
});
