import { describe, expect, it } from "vitest";
import {
  HISTORY_BACKUP_HEADER,
  HISTORY_BACKUP_PREFIX,
  buildBindingText,
  buildRevocationText,
} from "@gram/protocol";
import {
  HISTORY_BACKUP_MAX_MESSAGE_BYTES,
  HistoryBackupError,
  applyHistoryBackupRestoreChunk,
  buildHistoryBackupUnlockText,
  createHistoryBackupKeyCheck,
  decryptHistoryBackupChunk,
  decryptHistoryBackupManifest,
  deriveHistoryBackupKek,
  deriveHistoryBackupRecoveryKek,
  encryptHistoryBackupChunk,
  encryptHistoryBackupManifest,
  historyBackupChunkNonce,
  generateHistoryBackupDek,
  generateHistoryBackupRecoveryCode,
  isHistoryBackupUnlockText,
  mergeHistoryBackupMessages,
  messagePrefixesAreDistinct,
  signaturesMatch,
  unwrapHistoryBackupDek,
  verifyHistoryBackupKeyCheck,
  wrapHistoryBackupDek,
} from "../src/history-backup.js";

const KEY_ID = "11".repeat(16);

function unlock(account: string, generation = 1) {
  return buildHistoryBackupUnlockText({ account, network: "mainnet", generation, keyId: KEY_ID });
}

const GOLDEN = {
  account: "0.0.9690555",
  network: "mainnet" as const,
  signature:
    "cd05e36fdbdf605ff15e3478a68baef4d5b4eb297bd174d458c74bad04ef773ca240e3db042e92388cf724071d0d586a064a219ed0279e701cede26ee83f690f",
  kek: "65c4cb80b0312764b959bd9e9fea1a9ffbefd0c5fc7c35d1523975ac58d89ee1",
};

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function copyBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

async function sealRawManifest(key: Uint8Array, payload: Uint8Array): Promise<Uint8Array> {
  const aad = new TextEncoder().encode(`gram/history-backup/v1/manifest|0.0.1|${KEY_ID}|1|1`);
  const cryptoKey = await crypto.subtle.importKey("raw", copyBytes(key), { name: "AES-GCM" }, false, ["encrypt"]);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce, additionalData: copyBytes(aad) },
      cryptoKey,
      copyBytes(payload),
    ),
  );
  const sealed = new Uint8Array(1 + 12 + cipher.byteLength);
  sealed[0] = 1;
  sealed.set(nonce, 1);
  sealed.set(cipher, 13);
  return sealed;
}

function fromHex(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, "hex"));
}

describe("history backup unlock text", () => {
  it("starts with the history-backup header and keeps the disclaimer", () => {
    const text = unlock(GOLDEN.account);
    expect(text.startsWith(HISTORY_BACKUP_PREFIX)).toBe(true);
    expect(text.startsWith(`${HISTORY_BACKUP_HEADER}\n`)).toBe(true);
    expect(text.split("\n")[0]).toBe("gram: history-backup v1");
    expect(text).toContain("account: 0.0.9690555");
    expect(text).toContain("network: mainnet");
    expect(text).toContain("does not move funds");
    expect(isHistoryBackupUnlockText(text, { account: GOLDEN.account, network: "mainnet" })).toBe(true);
    expect([...text].every((ch) => ch.charCodeAt(0) <= 0x7f)).toBe(true);
    expect(text.split("\n").slice(1).some((line) => line.startsWith("gram: "))).toBe(false);
  });

  it("builds unlock text that satisfies the shared adapter header rules", () => {
    const text = unlock(GOLDEN.account);
    expect(text.startsWith(HISTORY_BACKUP_PREFIX)).toBe(true);
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(4096);
    for (const ch of text) {
      const code = ch.charCodeAt(0);
      expect(ch === "\n" || (code >= 0x20 && code <= 0x7e)).toBe(true);
    }
    expect(text.split("\n").slice(1).some((line) => line.startsWith("gram: "))).toBe(false);
  });

  it("does not share a prefix with login, binding, or revoke messages", () => {
    const backup = unlock("0.0.9690555");
    const login = "gram: sign in and link device\nv: 2\nnetwork: mainnet\naccount: 0.0.9690555";
    const binding = buildBindingText({
      network: "mainnet",
      account: "0.0.9690555",
      deviceId: "139e3940e64b5491",
      deviceSigningKeyHex: "3b6a27bcceb6a42d62a3a8d02a6f0d73653215771de243a63ac048a18b59da29",
      inboxTopic: "0.0.22222",
      dirTopic: "0.0.11111",
      issuedAt: "2026-12-11T18:00:00Z",
      expiresAt: "2027-06-09T18:00:00Z",
      nonce: "1a2b3c4d5e6f70819f2c1d0e5a7b4c3d",
    });
    const revoke = buildRevocationText({
      network: "mainnet",
      account: "0.0.9690555",
      deviceId: "139e3940e64b5491",
      deviceSigningKeyHex: "3b6a27bcceb6a42d62a3a8d02a6f0d73653215771de243a63ac048a18b59da29",
      dirTopic: "0.0.11111",
      issuedAt: "2026-12-11T18:00:00Z",
      nonce: "1a2b3c4d5e6f70819f2c1d0e5a7b4c3d",
    });
    expect(backup.startsWith("gram: history-backup v1")).toBe(true);
    expect(login.startsWith("gram: sign in and link device")).toBe(true);
    expect(binding.startsWith("gram: link device")).toBe(true);
    expect(revoke.startsWith("gram: revoke device")).toBe(true);
    expect(messagePrefixesAreDistinct([backup, login, binding, revoke])).toBe(true);
  });

  it("rejects text the adapter would refuse to sign", () => {
    expect(isHistoryBackupUnlockText("gram: sign in\naccount: 0.0.1")).toBe(false);
    expect(isHistoryBackupUnlockText("gram: history-backup v1\ngram: link device")).toBe(false);
    expect(isHistoryBackupUnlockText("gram: history-backup v1\naccount: 0.0.1\nnetwork: mainnet\ncafé")).toBe(false);
    expect(isHistoryBackupUnlockText("gram: history-backup v1\naccount: 0.0.1\r")).toBe(false);
    expect(isHistoryBackupUnlockText("gram: history-backup v1\naccount:\t0.0.1")).toBe(false);
    expect(isHistoryBackupUnlockText("gram: history-backup v1\naccount: 0.0.1\0")).toBe(false);
    expect(isHistoryBackupUnlockText(`gram: history-backup v1\n${"a".repeat(HISTORY_BACKUP_MAX_MESSAGE_BYTES)}`)).toBe(false);
    expect(
      unlock("0.0.1").startsWith("gram/history-backup/v1"),
    ).toBe(false);
  });
});

describe("backup key derivation", () => {
  const message = () => unlock(GOLDEN.account);

  it("is stable for the same signature and message", () => {
    const input = {
      signature: fromHex(GOLDEN.signature),
      account: GOLDEN.account,
      network: GOLDEN.network,
      message: message(),
    };
    expect(hex(deriveHistoryBackupKek(input))).toBe(hex(deriveHistoryBackupKek(input)));
  });

  it("changes when the account or signature changes", () => {
    const a = deriveHistoryBackupKek({
      signature: fromHex(GOLDEN.signature),
      account: GOLDEN.account,
      network: GOLDEN.network,
      message: message(),
    });
    const b = deriveHistoryBackupKek({
      signature: fromHex(GOLDEN.signature),
      account: "0.0.1",
      network: GOLDEN.network,
      message: unlock("0.0.1"),
    });
    expect(hex(a)).not.toBe(hex(b));
  });

  it("refuses a signature whose message is not the backup text", () => {
    expect(() =>
      deriveHistoryBackupKek({
        signature: fromHex(GOLDEN.signature),
        account: GOLDEN.account,
        network: GOLDEN.network,
        message: "gram: sign in\naccount: 0.0.9690555",
      }),
    ).toThrow(HistoryBackupError);
  });
});

describe("chunk encrypt/decrypt", () => {
  it("round-trips a padded conversation chunk", async () => {
    const dek = generateHistoryBackupDek();
    const ciphertext = await encryptHistoryBackupChunk({
      backupKey: dek,
      account: GOLDEN.account,
      conversationId: "0.0.42",
      plaintext: {
        v: 1,
        conversationId: "0.0.42",
        messages: [
          {
            conversationId: "0.0.42",
            id: "m1",
            from: "0.0.42",
            text: "hello",
            topicId: "0.0.99",
            seq: 7,
            sentAt: "2026-12-01T00:00:00.000Z",
          },
        ],
      },
    });
    expect(ciphertext.byteLength).toBeGreaterThan(4096);
    const opened = await decryptHistoryBackupChunk({
      backupKey: dek,
      account: GOLDEN.account,
      conversationId: "0.0.42",
      ciphertext,
    });
    expect(opened.messages[0]?.text).toBe("hello");
    const withoutCallerIndex = await decryptHistoryBackupChunk({
      backupKey: dek,
      account: GOLDEN.account,
      conversationId: "0.0.42",
      ciphertext,
    });
    expect(withoutCallerIndex.messages[0]?.text).toBe("hello");
  });

  it("rejects a wrong key, a mismatched chunk nonce, and a tampered byte", async () => {
    const dek = generateHistoryBackupDek();
    const other = generateHistoryBackupDek();
    const chunkNonce = new Uint8Array(16).fill(9);
    const ciphertext = await encryptHistoryBackupChunk({
      backupKey: dek,
      account: GOLDEN.account,
      conversationId: "0.0.42",
      chunkNonce,
      plaintext: { v: 1, conversationId: "0.0.42", messages: [] },
    });
    expect(hex(historyBackupChunkNonce(ciphertext))).toBe(hex(chunkNonce));
    await expect(
      decryptHistoryBackupChunk({
        backupKey: other,
        account: GOLDEN.account,
        conversationId: "0.0.42",
        ciphertext,
      }),
    ).rejects.toBeInstanceOf(HistoryBackupError);
    await expect(
      decryptHistoryBackupChunk({
        backupKey: dek,
        account: GOLDEN.account,
        conversationId: "0.0.42",
        chunkNonce: new Uint8Array(16).fill(8),
        ciphertext,
      }),
    ).rejects.toBeInstanceOf(HistoryBackupError);
    const tampered = new Uint8Array(ciphertext);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
    await expect(
      decryptHistoryBackupChunk({
        backupKey: dek,
        account: GOLDEN.account,
        conversationId: "0.0.42",
        ciphertext: tampered,
      }),
    ).rejects.toBeInstanceOf(HistoryBackupError);
  });

  it("mutation: chunk AAD binds the header nonce", async () => {
    const dek = generateHistoryBackupDek();
    const ciphertext = await encryptHistoryBackupChunk({
      backupKey: dek,
      account: GOLDEN.account,
      conversationId: "0.0.42",
      chunkNonce: new Uint8Array(16).fill(3),
      plaintext: { v: 1, conversationId: "0.0.42", messages: [] },
    });
    const swapped = new Uint8Array(ciphertext);
    swapped[1] = (swapped[1] ?? 0) ^ 1;
    await expect(
      decryptHistoryBackupChunk({
        backupKey: dek,
        account: GOLDEN.account,
        conversationId: "0.0.42",
        ciphertext: swapped,
      }),
    ).rejects.toBeInstanceOf(HistoryBackupError);
  });

  it("fails the key-check on a wrong key", async () => {
    const dek = generateHistoryBackupDek();
    const check = await createHistoryBackupKeyCheck(dek, GOLDEN.account);
    await verifyHistoryBackupKeyCheck(dek, GOLDEN.account, check);
    await expect(
      verifyHistoryBackupKeyCheck(generateHistoryBackupDek(), GOLDEN.account, check),
    ).rejects.toBeInstanceOf(HistoryBackupError);
  });

  it("round-trips a signature wrapper only when two signatures match", async () => {
    const signature = fromHex(GOLDEN.signature);
    expect(signaturesMatch(signature, signature)).toBe(true);
    const other = new Uint8Array(signature);
    other[0] = (other[0] ?? 0) ^ 1;
    expect(signaturesMatch(signature, other)).toBe(false);
    const kek = deriveHistoryBackupKek({
      signature,
      account: GOLDEN.account,
      network: GOLDEN.network,
      message: unlock(GOLDEN.account),
    });
    const key = generateHistoryBackupDek();
    const wrapped = await wrapHistoryBackupDek(kek, key, GOLDEN.account, "signature");
    expect(hex(await unwrapHistoryBackupDek(kek, wrapped, GOLDEN.account, "signature"))).toBe(hex(key));
    const wrong = deriveHistoryBackupKek({
      signature: other.byteLength >= 64 ? other : signature,
      account: GOLDEN.account,
      network: GOLDEN.network,
      message: unlock(GOLDEN.account),
    });
    await expect(unwrapHistoryBackupDek(wrong, wrapped, GOLDEN.account, "signature")).rejects.toBeInstanceOf(
      HistoryBackupError,
    );
  });

  it("wraps and unwraps a recovery code", async () => {
    const code = generateHistoryBackupRecoveryCode();
    const salt = generateHistoryBackupRecoveryCode();
    const kek = deriveHistoryBackupRecoveryKek({ code, salt, account: GOLDEN.account });
    const key = generateHistoryBackupDek();
    const wrapped = await wrapHistoryBackupDek(kek, key, GOLDEN.account, "recovery");
    const opened = await unwrapHistoryBackupDek(
      deriveHistoryBackupRecoveryKek({ code, salt, account: GOLDEN.account }),
      wrapped,
      GOLDEN.account,
      "recovery",
    );
    expect(hex(opened)).toBe(hex(key));
  });

  it("wraps and unwraps a DEK", async () => {
    const kek = deriveHistoryBackupKek({
      signature: fromHex(GOLDEN.signature),
      account: GOLDEN.account,
      network: GOLDEN.network,
      message: unlock(GOLDEN.account),
    });
    const dek = generateHistoryBackupDek();
    const wrapped = await wrapHistoryBackupDek(kek, dek, GOLDEN.account, "ed25519-kek");
    const opened = await unwrapHistoryBackupDek(kek, wrapped, GOLDEN.account, "ed25519-kek");
    expect(hex(opened)).toBe(hex(dek));
  });
});

describe("merge and resumable restore", () => {
  it("dedupes on message id or (topicId, seq) and keeps the live row", () => {
    const merged = mergeHistoryBackupMessages(
      [{ conversationId: "0.0.42", id: "live", from: "0.0.42", text: "live", topicId: "0.0.9", seq: 3 }],
      [
        { conversationId: "0.0.42", id: "live", from: "0.0.42", text: "backup" },
        { conversationId: "0.0.42", id: "old", from: "0.0.7", text: "before link", topicId: "0.0.9", seq: 1 },
        { conversationId: "0.0.42", from: "0.0.7", text: "same seq", topicId: "0.0.9", seq: 3 },
      ],
    );
    expect(merged).toHaveLength(2);
    expect(merged[0]?.text).toBe("live");
    expect(merged[1]?.id).toBe("old");
  });

  it("rejects a manifest bound to another account, key id, or generation", async () => {
    const key = generateHistoryBackupDek();
    const manifest = await encryptHistoryBackupManifest({
      backupKey: key,
      account: "0.0.1",
      keyId: KEY_ID,
      generation: 1,
      manifestSeq: 1,
      chunks: [
        { chunkId: "aa", chunkNonce: "n1", ctLen: 40 },
        { chunkId: "bb", chunkNonce: "n2", ctLen: 41 },
      ],
    });
    await expect(
      decryptHistoryBackupManifest({
        backupKey: key,
        account: "0.0.2",
        keyId: KEY_ID,
        generation: 1,
        manifestSeq: 1,
        ciphertext: manifest,
      }),
    ).rejects.toBeTruthy();
    await expect(
      decryptHistoryBackupManifest({
        backupKey: key,
        account: "0.0.1",
        keyId: "22".repeat(16),
        generation: 1,
        manifestSeq: 1,
        ciphertext: manifest,
      }),
    ).rejects.toBeTruthy();
    await expect(
      decryptHistoryBackupManifest({
        backupKey: key,
        account: "0.0.1",
        keyId: KEY_ID,
        generation: 2,
        manifestSeq: 1,
        ciphertext: manifest,
      }),
    ).rejects.toBeTruthy();
    const opened = await decryptHistoryBackupManifest({
      backupKey: key,
      account: "0.0.1",
      keyId: KEY_ID,
      generation: 1,
      manifestSeq: 1,
      ciphertext: manifest,
    });
    expect(opened.chunks).toHaveLength(2);
  });

  it("rejects a manifest with a duplicate chunkId", async () => {
    const key = generateHistoryBackupDek();
    await expect(
      encryptHistoryBackupManifest({
        backupKey: key,
        account: "0.0.1",
        keyId: KEY_ID,
        generation: 1,
        manifestSeq: 1,
        chunks: [
          { chunkId: "aa", chunkNonce: "n1", ctLen: 40 },
          { chunkId: "aa", chunkNonce: "n2", ctLen: 41 },
        ],
      }),
    ).rejects.toBeInstanceOf(HistoryBackupError);
  });

  it("rejects a manifest with a duplicate chunkNonce", async () => {
    const key = generateHistoryBackupDek();
    await expect(
      encryptHistoryBackupManifest({
        backupKey: key,
        account: "0.0.1",
        keyId: KEY_ID,
        generation: 1,
        manifestSeq: 1,
        chunks: [
          { chunkId: "aa", chunkNonce: "same", ctLen: 40 },
          { chunkId: "bb", chunkNonce: "same", ctLen: 41 },
        ],
      }),
    ).rejects.toBeInstanceOf(HistoryBackupError);
  });

  it("mutation: decrypt rejects a sealed manifest that lists a duplicate chunkNonce", async () => {
    const key = generateHistoryBackupDek();
    const payload = new TextEncoder().encode(
      JSON.stringify({
        v: 1,
        manifestSeq: 1,
        chunkCount: 2,
        chunks: [
          { chunkId: "aa", chunkNonce: "same", ctLen: 40 },
          { chunkId: "bb", chunkNonce: "same", ctLen: 41 },
        ],
      }),
    );
    const sealed = await sealRawManifest(key, payload);
    await expect(
      decryptHistoryBackupManifest({
        backupKey: key,
        account: "0.0.1",
        keyId: KEY_ID,
        generation: 1,
        manifestSeq: 1,
        ciphertext: sealed,
      }),
    ).rejects.toBeInstanceOf(HistoryBackupError);
  });

  it("mutation: decrypt rejects a sealed manifest that lists a duplicate chunkId", async () => {
    const key = generateHistoryBackupDek();
    const payload = new TextEncoder().encode(
      JSON.stringify({
        v: 1,
        manifestSeq: 1,
        chunkCount: 2,
        chunks: [
          { chunkId: "aa", chunkNonce: "n1", ctLen: 40 },
          { chunkId: "aa", chunkNonce: "n2", ctLen: 41 },
        ],
      }),
    );
    const sealed = await sealRawManifest(key, payload);
    await expect(
      decryptHistoryBackupManifest({
        backupKey: key,
        account: "0.0.1",
        keyId: KEY_ID,
        generation: 1,
        manifestSeq: 1,
        ciphertext: sealed,
      }),
    ).rejects.toBeInstanceOf(HistoryBackupError);
  });

  it("is idempotent and skips chunks already covered by the cursor", () => {
    const first = applyHistoryBackupRestoreChunk({
      localByConversation: {},
      conversationId: "0.0.42",
      chunkIndex: 0,
      messages: [{ conversationId: "0.0.42", id: "a", from: "0.0.1", text: "one" }],
      cursor: { conversationId: null, chunkIndex: 0 },
    });
    const replay = applyHistoryBackupRestoreChunk({
      localByConversation: first.localByConversation,
      conversationId: "0.0.42",
      chunkIndex: 0,
      messages: [{ conversationId: "0.0.42", id: "a", from: "0.0.1", text: "one" }],
      cursor: first.cursor,
    });
    expect(replay.localByConversation["0.0.42"]).toHaveLength(1);
    expect(replay.cursor).toEqual(first.cursor);
    const second = applyHistoryBackupRestoreChunk({
      localByConversation: replay.localByConversation,
      conversationId: "0.0.42",
      chunkIndex: 1,
      messages: [{ conversationId: "0.0.42", id: "b", from: "0.0.1", text: "two" }],
      cursor: replay.cursor,
    });
    expect(second.localByConversation["0.0.42"]).toHaveLength(2);
    expect(second.cursor.chunkIndex).toBe(2);
  });
});
