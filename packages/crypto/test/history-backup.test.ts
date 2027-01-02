import { describe, expect, it } from "vitest";
import { buildBindingText } from "@gram/protocol";
import {
  HISTORY_BACKUP_APP_TAG,
  HISTORY_BACKUP_LOGIN_PREFIX,
  HistoryBackupError,
  applyHistoryBackupRestoreChunk,
  buildHistoryBackupUnlockText,
  createHistoryBackupKeyCheck,
  decryptHistoryBackupChunk,
  deriveHistoryBackupKek,
  deriveHistoryBackupRecoveryKek,
  encryptHistoryBackupChunk,
  generateHistoryBackupDek,
  generateHistoryBackupRecoveryCode,
  mergeHistoryBackupMessages,
  messagePrefixesAreDistinct,
  signaturesMatch,
  unwrapHistoryBackupDek,
  verifyHistoryBackupKeyCheck,
  wrapHistoryBackupDek,
} from "../src/history-backup.js";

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

function fromHex(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, "hex"));
}

describe("history backup unlock text", () => {
  it("starts with the domain tag and names the account and network", () => {
    const text = buildHistoryBackupUnlockText({ account: GOLDEN.account, network: "mainnet" });
    expect(text.startsWith(HISTORY_BACKUP_APP_TAG)).toBe(true);
    expect(text.startsWith("gram: ")).toBe(false);
    expect(text).toContain("account: 0.0.9690555");
    expect(text).toContain("network: mainnet");
    expect(text).toContain("does not move funds");
    expect([...text].every((ch) => ch.charCodeAt(0) <= 0x7f)).toBe(true);
  });

  it("does not share a prefix with login or binding messages", () => {
    const backup = buildHistoryBackupUnlockText({ account: "0.0.9690555", network: "mainnet" });
    const login = `${HISTORY_BACKUP_LOGIN_PREFIX}\nv: 2\nnetwork: mainnet\naccount: 0.0.9690555\nnonce: 00`;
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
    expect(login.startsWith("gram: sign in")).toBe(true);
    expect(binding.startsWith("gram: link device")).toBe(true);
    expect(backup.startsWith(login) || login.startsWith(backup)).toBe(false);
    expect(backup.startsWith(binding) || binding.startsWith(backup)).toBe(false);
    expect(messagePrefixesAreDistinct([backup, login, binding])).toBe(true);
  });
});

describe("Ed25519 backup key derivation", () => {
  it("matches the deterministic golden vector", () => {
    const kek = deriveHistoryBackupKek({
      signature: fromHex(GOLDEN.signature),
      account: GOLDEN.account,
      network: GOLDEN.network,
    });
    expect(hex(kek)).toBe(GOLDEN.kek);
  });

  it("changes when the account or signature changes", () => {
    const a = deriveHistoryBackupKek({
      signature: fromHex(GOLDEN.signature),
      account: GOLDEN.account,
      network: GOLDEN.network,
    });
    const b = deriveHistoryBackupKek({
      signature: fromHex(GOLDEN.signature),
      account: "0.0.1",
      network: GOLDEN.network,
    });
    expect(hex(a)).not.toBe(hex(b));
  });
});

describe("chunk encrypt/decrypt", () => {
  it("round-trips a padded conversation chunk", async () => {
    const dek = generateHistoryBackupDek();
    const ciphertext = await encryptHistoryBackupChunk({
      backupKey: dek,
      account: GOLDEN.account,
      conversationId: "0.0.42",
      chunkIndex: 0,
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
      chunkIndex: 0,
      ciphertext,
    });
    expect(opened.messages[0]?.text).toBe("hello");
  });

  it("rejects a wrong key, a reordered chunk index, and a tampered byte", async () => {
    const dek = generateHistoryBackupDek();
    const other = generateHistoryBackupDek();
    const ciphertext = await encryptHistoryBackupChunk({
      backupKey: dek,
      account: GOLDEN.account,
      conversationId: "0.0.42",
      chunkIndex: 1,
      plaintext: { v: 1, conversationId: "0.0.42", messages: [] },
    });
    await expect(
      decryptHistoryBackupChunk({
        backupKey: other,
        account: GOLDEN.account,
        conversationId: "0.0.42",
        chunkIndex: 1,
        ciphertext,
      }),
    ).rejects.toBeInstanceOf(HistoryBackupError);
    await expect(
      decryptHistoryBackupChunk({
        backupKey: dek,
        account: GOLDEN.account,
        conversationId: "0.0.42",
        chunkIndex: 0,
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
        chunkIndex: 1,
        ciphertext: tampered,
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
    });
    const key = generateHistoryBackupDek();
    const wrapped = await wrapHistoryBackupDek(kek, key, GOLDEN.account, "signature");
    expect(hex(await unwrapHistoryBackupDek(kek, wrapped, GOLDEN.account, "signature"))).toBe(hex(key));
    const wrong = deriveHistoryBackupKek({
      signature: other.byteLength >= 64 ? other : signature,
      account: GOLDEN.account,
      network: GOLDEN.network,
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
