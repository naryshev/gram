import { decodeBase64Url, encodeBase64Url } from "@gram/protocol";
import { sha256 } from "@noble/hashes/sha2.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HISTORY_BACKUP_MAX_ACCOUNT_BYTES,
  HISTORY_BACKUP_MAX_CHUNK_BYTES,
  HISTORY_BACKUP_MAX_CHUNKS,
  HISTORY_BACKUP_MAX_WRAPPERS,
} from "@gram/api-client";
import { generateDevice, issueAccess, setupApi } from "./helpers.js";
import { historyBackupAccounts } from "../src/db/schema.js";
import { eq } from "drizzle-orm";
import {
  setHistoryBackupTestHooks,
  sweepHistoryBackupDeletes,
} from "../src/history-backup/service.js";
import { MemoryBlobStore } from "../src/blobs/store.js";

const KEY_ID = "11".repeat(16);

function digest(bytes: Uint8Array): string {
  return encodeBase64Url(sha256(bytes));
}

describe("history backup API", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>>;

  beforeEach(async () => {
    ctx = await setupApi();
  });

  afterEach(async () => {
    setHistoryBackupTestHooks({});
    await ctx.app.close();
    await ctx.sql.end({ timeout: 5 });
  });

  function blobs(): MemoryBlobStore {
    return ctx.runtime.blobs as MemoryBlobStore;
  }

  async function token(account: string) {
    const material = generateDevice();
    const tokens = await issueAccess(ctx, account, material);
    return tokens.access as string;
  }

  function wrapperSlot(index: number): string {
    return "2:" + index.toString(16).padStart(16, "0");
  }

  function putWrapper(
    access: string,
    bytes: Uint8Array,
    slot = "recovery",
    headers: Record<string, string> = {},
  ) {
    return ctx.app.inject({
      method: "PUT",
      url: "/v1/me/history-backup/wrappers/" + encodeURIComponent(slot),
      headers: { authorization: "Bearer " + access, ...headers },
      payload: { ciphertext: encodeBase64Url(bytes), sha256: digest(bytes), appendChunkIds: [] },
    });
  }

  function putChunk(access: string, bytes: Uint8Array, keyId = KEY_ID) {
    return ctx.app.inject({
      method: "PUT",
      url: "/v1/me/history-backup/chunks",
      headers: { authorization: "Bearer " + access },
      payload: { ciphertext: encodeBase64Url(bytes), sha256: digest(bytes), keyId },
    });
  }

  it("requires auth, isolates accounts, and returns the same 404 for missing chunks", async () => {
    const unauth = await ctx.app.inject({ method: "GET", url: "/v1/me/history-backup" });
    expect(unauth.statusCode).toBe(401);

    const alice = await token("0.0.8201");
    const bob = await token("0.0.8202");
    const bytes = new TextEncoder().encode("cipher-alice");
    const put = await putChunk(alice, bytes);
    expect(put.statusCode).toBe(200);
    const again = await putChunk(alice, bytes);
    expect(again.statusCode).toBe(200);
    expect(again.json().chunkId).toBe(put.json().chunkId);

    const bobGet = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/chunks/" + put.json().chunkId,
      headers: { authorization: "Bearer " + bob },
    });
    const missing = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/chunks/" + digest(new TextEncoder().encode("nope")),
      headers: { authorization: "Bearer " + alice },
    });
    expect(bobGet.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
    expect(bobGet.json()).toEqual(missing.json());
  });

  it("rejects a hash mismatch and an oversized chunk", async () => {
    const alice = await token("0.0.8203");
    const bytes = new TextEncoder().encode("cipher");
    const mismatch = await ctx.app.inject({
      method: "PUT",
      url: "/v1/me/history-backup/chunks",
      headers: { authorization: "Bearer " + alice },
      payload: {
        ciphertext: encodeBase64Url(bytes),
        sha256: digest(new TextEncoder().encode("other")),
        keyId: KEY_ID,
      },
    });
    expect(mismatch.statusCode).toBe(400);
    const tooBig = new Uint8Array(HISTORY_BACKUP_MAX_CHUNK_BYTES + 1);
    const oversize = await putChunk(alice, tooBig);
    expect(oversize.statusCode).toBe(413);
  });

  it("enforces the account byte quota", async () => {
    const alice = await token("0.0.8210");
    await putChunk(alice, new TextEncoder().encode("seed"));
    await ctx.db
      .update(historyBackupAccounts)
      .set({ totalBytes: HISTORY_BACKUP_MAX_ACCOUNT_BYTES - 2 })
      .where(eq(historyBackupAccounts.account, "0.0.8210"));
    const over = await putChunk(alice, new TextEncoder().encode("abcd"));
    expect(over.statusCode).toBe(413);
  });

  it("serializes concurrent identical and distinct chunk puts", async () => {
    const alice = await token("0.0.8211");
    const same = new TextEncoder().encode("same-bytes");
    const identical = await Promise.all([putChunk(alice, same), putChunk(alice, same), putChunk(alice, same)]);
    expect(identical.every((row) => row.statusCode === 200)).toBe(true);
    expect(new Set(identical.map((row) => row.json().chunkId)).size).toBe(1);

    const distinct = await Promise.all(
      [1, 2, 3, 4].map((n) => putChunk(alice, new TextEncoder().encode("chunk-" + n))),
    );
    expect(distinct.every((row) => row.statusCode === 200)).toBe(true);
    const seqs = distinct.map((row) => row.json().seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    for (const row of distinct) {
      const got = await ctx.app.inject({
        method: "GET",
        url: "/v1/me/history-backup/chunks/" + row.json().chunkId,
        headers: { authorization: "Bearer " + alice },
      });
      expect(got.statusCode).toBe(200);
      expect([...blobs().objects.keys()].some((key) => key.startsWith("history-backup/0.0.8211/chunk/" + row.json().chunkId + "/g1/"))).toBe(true);
    }
    const meta = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
    });
    expect(meta.json().chunkCount).toBe(5);
    expect(meta.json().totalBytes).toBe(same.byteLength + [1, 2, 3, 4].reduce((sum, n) => sum + ("chunk-" + n).length, 0));
  });

  it("caps concurrent wrapper puts", async () => {
    const alice = await token("0.0.8212");
    const puts = await Promise.all(
      Array.from({ length: HISTORY_BACKUP_MAX_WRAPPERS + 2 }, (_, index) => {
        const bytes = new TextEncoder().encode("wrapper-" + index);
        return putWrapper(alice, bytes, wrapperSlot(index + 1));
      }),
    );
    expect(puts.filter((row) => row.statusCode === 200)).toHaveLength(HISTORY_BACKUP_MAX_WRAPPERS);
    expect(puts.some((row) => row.statusCode === 413)).toBe(true);
  });

  it("does not let another account read wrappers or wrap keys", async () => {
    const alice = await token("0.0.8213");
    const bob = await token("0.0.8214");
    const bytes = new TextEncoder().encode("alice-wrapper");
    const put = await putWrapper(alice, bytes);
    expect(put.statusCode).toBe(200);
    const bobWrapper = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/wrappers/" + put.json().wrapperId,
      headers: { authorization: "Bearer " + bob },
    });
    expect(bobWrapper.statusCode).toBe(404);
    const wrapPk = encodeBase64Url(new Uint8Array(32).fill(7));
    const wrapSig = encodeBase64Url(new Uint8Array(64).fill(8));
    const stored = await ctx.app.inject({
      method: "PUT",
      url: "/v1/me/history-backup/wrap-key",
      headers: { authorization: "Bearer " + alice },
      payload: { wrapPk, wrapSig, keyId: KEY_ID },
    });
    expect(stored.statusCode).toBe(204);
    const bobKeys = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/wrap-keys",
      headers: { authorization: "Bearer " + bob },
    });
    expect(bobKeys.statusCode).toBe(200);
    expect(bobKeys.json().devices.some((device: { wrapPk: string | null }) => device.wrapPk === wrapPk)).toBe(false);
    const short = await ctx.app.inject({
      method: "PUT",
      url: "/v1/me/history-backup/wrap-key",
      headers: { authorization: "Bearer " + alice },
      payload: { wrapPk: encodeBase64Url(new Uint8Array(16)), wrapSig, keyId: KEY_ID },
    });
    expect(short.statusCode).toBe(400);
  });

  it("keeps a disabled backup disabled after delete", async () => {
    const alice = await token("0.0.8215");
    await ctx.app.inject({
      method: "PUT",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
      payload: { enabled: false },
    });
    const deleted = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
    });
    expect(deleted.statusCode).toBe(204);
    const meta = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
    });
    expect(meta.json().enabled).toBe(false);
  });

  it("retries a failed sweep and stops after the retry limit", async () => {
    const alice = await token("0.0.8216");
    const bytes = new TextEncoder().encode("sweep-me");
    const put = await putChunk(alice, bytes);
    expect(put.statusCode).toBe(200);
    const objectKey = [...blobs().objects.keys()].find((key) => key.includes(put.json().chunkId))!;
    let deletes = 0;
    ctx.runtime.blobs.deleteObject = async () => {
      deletes += 1;
      throw new Error("s3 down");
    };
    await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
    });
    await sweepHistoryBackupDeletes(ctx.db, ctx.runtime.blobs);
    const pending = await ctx.sql`SELECT object_key, attempts, state FROM history_backup_objects`;
    expect(pending.length).toBeGreaterThan(0);
    expect(blobs().objects.has(objectKey)).toBe(true);
    for (let i = 0; i < 10; i++) {
      await ctx.sql`UPDATE history_backup_objects SET next_attempt_at = now() - interval '1 second'`;
      await sweepHistoryBackupDeletes(ctx.db, ctx.runtime.blobs);
    }
    const givenUp = await ctx.sql`SELECT attempts, state, reserved_bytes FROM history_backup_objects`;
    expect(givenUp[0]?.attempts).toBe(8);
    expect(givenUp[0]?.state).toBe("failed");
    expect(givenUp[0]?.reserved_bytes).toBe(0);
    const afterGiveUp = deletes;
    await ctx.sql`UPDATE history_backup_objects SET next_attempt_at = now() - interval '1 second'`;
    await sweepHistoryBackupDeletes(ctx.db, ctx.runtime.blobs);
    expect(deletes).toBe(afterGiveUp);
    await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
    });
    const reset = await ctx.sql`SELECT attempts, state FROM history_backup_objects`;
    expect(reset[0]?.attempts).toBe(0);
    expect(reset[0]?.state).toBe("deleting");
  });

  it("keeps an in-flight upload when sweep runs between put and commit", async () => {
    const alice = await token("0.0.8217");
    const bytes = new TextEncoder().encode("inflight");
    setHistoryBackupTestHooks({
      afterPutObject: async () => {
        await sweepHistoryBackupDeletes(ctx.db, ctx.runtime.blobs);
      },
    });
    const put = await putChunk(alice, bytes);
    expect(put.statusCode).toBe(200);
    const objectKey = [...blobs().objects.keys()].find((key) => key.includes(put.json().chunkId))!;
    expect(blobs().objects.has(objectKey)).toBe(true);
    const got = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/chunks/" + put.json().chunkId,
      headers: { authorization: "Bearer " + alice },
    });
    expect(got.statusCode).toBe(200);
  });

  it("leaves a queue row when sweep runs before put and commit is rejected", async () => {
    const alice = await token("0.0.8218");
    const bytes = new TextEncoder().encode("rejected");
    setHistoryBackupTestHooks({
      beforePutObject: async () => {
        await sweepHistoryBackupDeletes(ctx.db, ctx.runtime.blobs);
      },
      afterPutObject: async () => {
        await ctx.app.inject({
          method: "PUT",
          url: "/v1/me/history-backup",
          headers: { authorization: "Bearer " + alice },
          payload: { enabled: false },
        });
      },
    });
    const put = await putChunk(alice, bytes);
    expect(put.statusCode).toBe(409);
    const pending = await ctx.sql`SELECT object_key, state FROM history_backup_objects`;
    expect(pending.length).toBe(1);
    expect(pending[0]?.state).toBe("deleting");
    const objectKey = pending[0]!.object_key as string;
    expect(blobs().objects.has(objectKey)).toBe(true);
    await sweepHistoryBackupDeletes(ctx.db, ctx.runtime.blobs);
    expect(blobs().objects.has(objectKey)).toBe(false);
    const left = await ctx.sql`SELECT object_key FROM history_backup_objects`;
    expect(left.length).toBe(0);
  });

  it("restores the object when the same chunk is put again after a sweep", async () => {
    const alice = await token("0.0.8219");
    const bytes = new TextEncoder().encode("reput");
    const first = await putChunk(alice, bytes);
    expect(first.statusCode).toBe(200);
    await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
    });
    await sweepHistoryBackupDeletes(ctx.db, ctx.runtime.blobs);
    expect([...blobs().objects.keys()].some((key) => key.includes("/chunk/"))).toBe(false);
    const second = await putChunk(alice, bytes);
    expect(second.statusCode).toBe(200);
    const objectKey = [...blobs().objects.keys()].find((key) => key.includes("/g2/"))!;
    expect(blobs().objects.has(objectKey)).toBe(true);
    const got = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/chunks/" + second.json().chunkId,
      headers: { authorization: "Bearer " + alice },
    });
    expect(got.statusCode).toBe(200);
  });

  it("rejects a delete that races an upload without losing a committed chunk", async () => {
    const alice = await token("0.0.8220");
    await putChunk(alice, new TextEncoder().encode("before"));
    setHistoryBackupTestHooks({
      afterPutObject: async (key) => {
        if (!key.includes("/chunk/")) return;
        await ctx.app.inject({
          method: "DELETE",
          url: "/v1/me/history-backup",
          headers: { authorization: "Bearer " + alice },
        });
      },
    });
    const put = await putChunk(alice, new TextEncoder().encode("during"));
    expect(put.statusCode).toBe(409);
    const listed = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/chunks",
      headers: { authorization: "Bearer " + alice },
    });
    expect(listed.json().chunks).toHaveLength(0);
    await sweepHistoryBackupDeletes(ctx.db, ctx.runtime.blobs);
    expect([...blobs().objects.keys()].some((key) => key.includes("0.0.8220"))).toBe(false);
  });

  it("does not sweep a live object even when a delete row is reinserted", async () => {
    const alice = await token("0.0.8225");
    const put = await putChunk(alice, new TextEncoder().encode("live-key"));
    expect(put.statusCode).toBe(200);
    const objectKey = [...blobs().objects.keys()].find((key) => key.includes(put.json().chunkId))!;
    await ctx.sql`
      UPDATE history_backup_objects
      SET state = 'deleting', next_attempt_at = now()
      WHERE object_key = ${objectKey}
    `;
    await sweepHistoryBackupDeletes(ctx.db, ctx.runtime.blobs);
    expect(blobs().objects.has(objectKey)).toBe(true);
    const got = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/chunks/" + put.json().chunkId,
      headers: { authorization: "Bearer " + alice },
    });
    expect(got.statusCode).toBe(200);
  });

  it("rejects an upload whose generation changed before commit", async () => {
    const alice = await token("0.0.8226");
    setHistoryBackupTestHooks({
      afterPutObject: async () => {
        await ctx.app.inject({
          method: "DELETE",
          url: "/v1/me/history-backup",
          headers: { authorization: "Bearer " + alice },
        });
      },
    });
    const put = await putChunk(alice, new TextEncoder().encode("stale-generation"));
    expect(put.statusCode).toBe(409);
  });

  it("rejects wrapper uploads while backup is disabled", async () => {
    const alice = await token("0.0.8227");
    await ctx.app.inject({
      method: "PUT",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
      payload: { enabled: false },
    });
    const bytes = new TextEncoder().encode("disabled-wrapper");
    const put = await putWrapper(alice, bytes);
    expect(put.statusCode).toBe(409);
  });

  it("counts wrapper bytes against the account quota", async () => {
    const alice = await token("0.0.8221");
    await putChunk(alice, new TextEncoder().encode("seed"));
    await ctx.db
      .update(historyBackupAccounts)
      .set({ totalBytes: HISTORY_BACKUP_MAX_ACCOUNT_BYTES - 2 })
      .where(eq(historyBackupAccounts.account, "0.0.8221"));
    const bytes = new TextEncoder().encode("wrapper-quota");
    const put = await putWrapper(alice, bytes);
    expect(put.statusCode).toBe(413);
  });

  it("enforces the 2000 chunk cap", async () => {
    const alice = await token("0.0.8222");
    await putChunk(alice, new TextEncoder().encode("seed"));
    await ctx.db
      .update(historyBackupAccounts)
      .set({ chunkCount: HISTORY_BACKUP_MAX_CHUNKS })
      .where(eq(historyBackupAccounts.account, "0.0.8222"));
    const over = await putChunk(alice, new TextEncoder().encode("too-many"));
    expect(over.statusCode).toBe(413);
  });

  it("does not orphan an object when delete runs before the upload put", async () => {
    const alice = await token("0.0.8230");
    const bytes = new TextEncoder().encode("before-put");
    setHistoryBackupTestHooks({
      beforePutObject: async () => {
        await ctx.app.inject({
          method: "DELETE",
          url: "/v1/me/history-backup",
          headers: { authorization: "Bearer " + alice },
        });
        await sweepHistoryBackupDeletes(ctx.db, ctx.runtime.blobs);
      },
    });
    const put = await putChunk(alice, bytes);
    expect(put.statusCode).toBe(409);
    await sweepHistoryBackupDeletes(ctx.db, ctx.runtime.blobs);
    expect([...blobs().objects.keys()].some((key) => key.includes("0.0.8230"))).toBe(false);
    const meta = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
    });
    expect(meta.json().chunkCount).toBe(0);
    expect(meta.json().totalBytes).toBe(0);
  });

  it("does not let a stale reservation release corrupt the next generation", async () => {
    const alice = await token("0.0.8231");
    const stale = new TextEncoder().encode("stale-bytes");
    const fresh = new TextEncoder().encode("fresh-bytes");
    setHistoryBackupTestHooks({
      beforePutObject: async (key) => {
        if (!key.includes(digest(stale))) return;
        setHistoryBackupTestHooks({});
        await ctx.app.inject({
          method: "DELETE",
          url: "/v1/me/history-backup",
          headers: { authorization: "Bearer " + alice },
        });
        const next = await putChunk(alice, fresh);
        expect(next.statusCode).toBe(200);
      },
    });
    const put = await putChunk(alice, stale);
    expect(put.statusCode).toBe(409);
    const meta = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
    });
    expect(meta.json().chunkCount).toBe(1);
    expect(meta.json().totalBytes).toBe(fresh.byteLength);
    const got = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/chunks/" + digest(fresh),
      headers: { authorization: "Bearer " + alice },
    });
    expect(got.statusCode).toBe(200);
  });

  it("keeps a shared object when one concurrent identical put fails in S3", async () => {
    const alice = await token("0.0.8232");
    const bytes = new TextEncoder().encode("shared-bytes");
    let entered = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let puts = 0;
    const original = ctx.runtime.blobs.putObject.bind(ctx.runtime.blobs);
    ctx.runtime.blobs.putObject = async (key, value) => {
      puts += 1;
      if (puts === 2) throw new Error("s3 put failed");
      return original(key, value);
    };
    setHistoryBackupTestHooks({
      beforePutObject: async () => {
        entered += 1;
        if (entered < 2) await gate;
        else release();
      },
    });
    const results = await Promise.allSettled([putChunk(alice, bytes), putChunk(alice, bytes)]);
    expect(results.some((row) => row.status === "fulfilled" && row.value.statusCode === 200)).toBe(true);
    const chunkId = digest(bytes);
    const got = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/chunks/" + chunkId,
      headers: { authorization: "Bearer " + alice },
    });
    expect(got.statusCode).toBe(200);
    expect([...blobs().objects.keys()].some((key) => key.startsWith("history-backup/0.0.8232/chunk/" + chunkId + "/g1/"))).toBe(true);
    const meta = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
    });
    expect(meta.json().chunkCount).toBe(1);
    expect(meta.json().totalBytes).toBe(bytes.byteLength);
  });

  it("rejects a commit after the reservation expires", async () => {
    const alice = await token("0.0.8233");
    const kept = new TextEncoder().encode("kept-chunk");
    const keptPut = await putChunk(alice, kept);
    expect(keptPut.statusCode).toBe(200);
    const bytes = new TextEncoder().encode("expired");
    setHistoryBackupTestHooks({
      afterPutObject: async (key) => {
        await ctx.sql`
          UPDATE history_backup_objects
          SET not_before = now() - interval '1 second', next_attempt_at = now() - interval '1 second'
          WHERE object_key = ${key}
        `;
        await sweepHistoryBackupDeletes(ctx.db, ctx.runtime.blobs);
      },
    });
    const put = await putChunk(alice, bytes);
    expect(put.statusCode).toBe(409);
    const missing = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/chunks/" + digest(bytes),
      headers: { authorization: "Bearer " + alice },
    });
    expect(missing.statusCode).toBe(404);
    const got = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/chunks/" + keptPut.json().chunkId,
      headers: { authorization: "Bearer " + alice },
    });
    expect(got.statusCode).toBe(200);
    expect([...blobs().objects.keys()].some((key) => key.includes(keptPut.json().chunkId))).toBe(true);
    const meta = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
    });
    expect(meta.json().chunkCount).toBe(1);
    expect(meta.json().totalBytes).toBe(kept.byteLength);
  });

  it("does not sweep a due pending row that shares a live chunk key", async () => {
    const alice = await token("0.0.8235");
    const put = await putChunk(alice, new TextEncoder().encode("live-pending"));
    expect(put.statusCode).toBe(200);
    const objectKey = [...blobs().objects.keys()].find((key) => key.includes(put.json().chunkId))!;
    await ctx.sql`
      UPDATE history_backup_objects
      SET state = 'pending', refcount = 0, not_before = now() - interval '1 second', next_attempt_at = now() - interval '1 second'
      WHERE object_key = ${objectKey}
    `;
    await sweepHistoryBackupDeletes(ctx.db, ctx.runtime.blobs);
    expect(blobs().objects.has(objectKey)).toBe(true);
    const got = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/chunks/" + put.json().chunkId,
      headers: { authorization: "Bearer " + alice },
    });
    expect(got.statusCode).toBe(200);
  });

  it("does not hold the account lock during sweep S3 deletes", async () => {
    const alice = await token("0.0.8234");
    await putChunk(alice, new TextEncoder().encode("sweep-lock"));
    const originalDelete = ctx.runtime.blobs.deleteObject.bind(ctx.runtime.blobs);
    ctx.runtime.blobs.deleteObject = async () => {
      throw new Error("hold for sweep");
    };
    await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
    });
    await sweepHistoryBackupDeletes(ctx.db, ctx.runtime.blobs);
    ctx.runtime.blobs.deleteObject = originalDelete;
    await ctx.app.inject({
      method: "PUT",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
      payload: { enabled: true },
    });
    let overlapped = false;
    await ctx.sql`UPDATE history_backup_objects SET next_attempt_at = now() - interval '1 second', state = 'deleting'`;
    setHistoryBackupTestHooks({
      beforeSweepDelete: async () => {
        const put = await putChunk(alice, new TextEncoder().encode("during-sweep"));
        overlapped = put.statusCode === 200;
      },
    });
    await sweepHistoryBackupDeletes(ctx.db, ctx.runtime.blobs);
    expect(overlapped).toBe(true);
    const meta = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
    });
    expect(meta.json().chunkCount).toBe(1);
  });

  it("counts invalid requests against the rate limiter", async () => {
    const alice = await token("0.0.8224");
    let limited = false;
    for (let i = 0; i < 70; i++) {
      const bad = await ctx.app.inject({
        method: "PUT",
        url: "/v1/me/history-backup/chunks",
        headers: { authorization: "Bearer " + alice },
        payload: { ciphertext: "!!!", sha256: "nope", keyId: KEY_ID },
      });
      if (bad.statusCode === 429) {
        limited = true;
        break;
      }
      expect(bad.statusCode).toBe(400);
    }
    expect(limited).toBe(true);
  });

  it("deletes only the caller's backup", async () => {
    const alice = await token("0.0.8204");
    const bob = await token("0.0.8205");
    const bytes = new TextEncoder().encode("keep-bob");
    await putChunk(bob, bytes);
    const deleted = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
    });
    expect(deleted.statusCode).toBe(204);
    const bobList = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/chunks",
      headers: { authorization: "Bearer " + bob },
    });
    expect(bobList.json().chunks).toHaveLength(1);
  });

  it("keeps a re-uploaded chunk when sweep deletes the previously marked key", async () => {
    const alice = await token("0.0.8240");
    const bytes = new TextEncoder().encode("same-content");
    const first = await putChunk(alice, bytes);
    expect(first.statusCode).toBe(200);
    const originalDelete = ctx.runtime.blobs.deleteObject.bind(ctx.runtime.blobs);
    ctx.runtime.blobs.deleteObject = async () => {
      throw new Error("hold sweep");
    };
    await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
    });
    await sweepHistoryBackupDeletes(ctx.db, ctx.runtime.blobs);
    ctx.runtime.blobs.deleteObject = originalDelete;
    await ctx.sql`UPDATE history_backup_objects SET next_attempt_at = now() - interval '1 second'`;
    await ctx.app.inject({
      method: "PUT",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
      payload: { enabled: true },
    });
    let putStatus = 0;
    setHistoryBackupTestHooks({
      beforeSweepDelete: async () => {
        const put = await putChunk(alice, bytes);
        putStatus = put.statusCode;
      },
    });
    await sweepHistoryBackupDeletes(ctx.db, ctx.runtime.blobs);
    if (putStatus === 409) {
      const retry = await putChunk(alice, bytes);
      expect(retry.statusCode).toBe(200);
    } else {
      expect(putStatus).toBe(200);
    }
    const got = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/chunks/" + digest(bytes),
      headers: { authorization: "Bearer " + alice },
    });
    expect(got.statusCode).toBe(200);
    const meta = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
    });
    expect(meta.json().chunkCount).toBe(1);
    expect(meta.json().totalBytes).toBe(bytes.byteLength);
    expect([...blobs().objects.keys()].some((key) => key.includes(digest(bytes)))).toBe(true);
  });

  it("does not let an expired attempt release its replacement", async () => {
    const alice = await token("0.0.8241");
    const bytes = new TextEncoder().encode("replacement");
    let releaseFirst: () => void = () => undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let started = 0;
    setHistoryBackupTestHooks({
      beforePutObject: async () => {
        started += 1;
        if (started === 1) await firstGate;
      },
    });
    const first = putChunk(alice, bytes);
    await vi.waitFor(() => expect(started).toBe(1));
    await ctx.sql`
      UPDATE history_backup_objects
      SET not_before = now() - interval '1 second', next_attempt_at = now() - interval '1 second'
    `;
    await sweepHistoryBackupDeletes(ctx.db, ctx.runtime.blobs);
    setHistoryBackupTestHooks({});
    let second = await putChunk(alice, bytes);
    if (second.statusCode === 409) {
      await sweepHistoryBackupDeletes(ctx.db, ctx.runtime.blobs);
      second = await putChunk(alice, bytes);
    }
    releaseFirst();
    const firstResult = await first;
    expect([200, 409]).toContain(firstResult.statusCode);
    expect(second.statusCode).toBe(200);
    const got = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/chunks/" + digest(bytes),
      headers: { authorization: "Bearer " + alice },
    });
    expect(got.statusCode).toBe(200);
    const meta = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
    });
    expect(meta.json().chunkCount).toBe(1);
    expect(meta.json().totalBytes).toBe(bytes.byteLength);
  });

  it("deletes one wrapper without touching another account", async () => {
    const alice = await token("0.0.8242");
    const bob = await token("0.0.8243");
    const bytes = new TextEncoder().encode("wrapper-delete");
    const put = await putWrapper(alice, bytes);
    expect(put.statusCode).toBe(200);
    const kept = await putWrapper(alice, new TextEncoder().encode("wrapper-keep"), wrapperSlot(1));
    expect(kept.statusCode).toBe(200);
    const bobDelete = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup/wrappers/recovery",
      headers: { authorization: "Bearer " + bob },
    });
    expect(bobDelete.statusCode).toBe(204);
    const deleted = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup/wrappers/recovery",
      headers: { authorization: "Bearer " + alice },
    });
    expect(deleted.statusCode).toBe(204);
    const again = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup/wrappers/recovery",
      headers: { authorization: "Bearer " + alice },
    });
    expect(again.statusCode).toBe(204);
    const listed = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/wrappers",
      headers: { authorization: "Bearer " + alice },
    });
    expect(listed.json().wrappers).toHaveLength(1);
  });

  it("refuses to delete the last wrapper slot", async () => {
    const alice = await token("0.0.8254");
    const put = await putWrapper(alice, new TextEncoder().encode("only-wrapper"));
    expect(put.statusCode).toBe(200);
    const deleted = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup/wrappers/recovery",
      headers: { authorization: "Bearer " + alice },
    });
    expect(deleted.statusCode).toBe(409);
    const listed = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/wrappers",
      headers: { authorization: "Bearer " + alice },
    });
    expect(listed.json().wrappers).toHaveLength(1);
  });

  it("rejects commit unless the pending reservation is locked at the current generation", async () => {
    const alice = await token("0.0.8290");
    setHistoryBackupTestHooks({
      afterPutObject: async (key) => {
        await ctx.sql`DELETE FROM history_backup_objects WHERE object_key = ${key}`;
      },
    });
    const put = await putChunk(alice, new TextEncoder().encode("missing-reservation"));
    expect(put.statusCode).toBe(409);
    const wrapper = await (async () => {
      setHistoryBackupTestHooks({
        afterPutObject: async (key) => {
          await ctx.sql`DELETE FROM history_backup_objects WHERE object_key = ${key}`;
        },
      });
      return putWrapper(alice, new TextEncoder().encode("missing-wrapper-reservation"));
    })();
    expect(wrapper.statusCode).toBe(409);
  });

  it("rejects a commit when only the account generation changed", async () => {
    const alice = await token("0.0.8255");
    setHistoryBackupTestHooks({
      afterPutObject: async () => {
        await ctx.sql`UPDATE history_backup_accounts SET generation = generation + 1 WHERE account = '0.0.8255'`;
      },
    });
    const put = await putChunk(alice, new TextEncoder().encode("generation-only"));
    expect(put.statusCode).toBe(409);
    expect(put.json().error.message).toMatch(/changed during upload/);
  });

  it("returns 409 when the same content is still deleting", async () => {
    const alice = await token("0.0.8256");
    const bytes = new TextEncoder().encode("still-deleting");
    const put = await putChunk(alice, bytes);
    expect(put.statusCode).toBe(200);
    await ctx.sql`DELETE FROM history_backup_chunks WHERE account = '0.0.8256'`;
    await ctx.sql`UPDATE history_backup_objects SET state = 'deleting' WHERE account = '0.0.8256'`;
    const again = await putChunk(alice, bytes);
    expect(again.statusCode).toBe(409);
  });

  it("does not abort a reservation whose attempt id changed", async () => {
    const alice = await token("0.0.8257");
    setHistoryBackupTestHooks({
      afterPutObject: async () => {
        await ctx.sql`UPDATE history_backup_objects SET attempt_id = 'other-attempt' WHERE account = '0.0.8257'`;
        throw new Error("force abort");
      },
    });
    const put = await putChunk(alice, new TextEncoder().encode("attempt-guard"));
    expect(put.statusCode).toBeGreaterThanOrEqual(400);
    const rows = await ctx.sql<{ state: string; attempt_id: string }[]>`
      SELECT state, attempt_id FROM history_backup_objects WHERE account = '0.0.8257'
    `;
    expect(rows[0]?.attempt_id).toBe("other-attempt");
    expect(rows[0]?.state).toBe("pending");
  });

  it("replaces a full slot set without returning 413", async () => {
    const alice = await token("0.0.8250");
    for (let index = 1; index <= HISTORY_BACKUP_MAX_WRAPPERS; index++) {
      const put = await putWrapper(alice, new TextEncoder().encode("slot-" + index), wrapperSlot(index));
      expect(put.statusCode).toBe(200);
    }
    const replaced = await putWrapper(alice, new TextEncoder().encode("slot-1-replaced"), wrapperSlot(1));
    expect(replaced.statusCode).toBe(200);
    const listed = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/wrappers",
      headers: { authorization: "Bearer " + alice },
    });
    expect(listed.json().wrappers).toHaveLength(HISTORY_BACKUP_MAX_WRAPPERS);
    const meta = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
    });
    expect(meta.json().totalBytes).toBe(
      Array.from({ length: HISTORY_BACKUP_MAX_WRAPPERS }, (_, index) =>
        index === 0 ? "slot-1-replaced".length : ("slot-" + (index + 1)).length,
      ).reduce((sum, size) => sum + size, 0),
    );
  });

  it("lets the last wrapper slot write win across a delete, both orderings", async () => {
    const alice = await token("0.0.8251");
    const first = new TextEncoder().encode("wrapper-a");
    const second = new TextEncoder().encode("wrapper-b");
    let releaseFirst: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let started = 0;
    setHistoryBackupTestHooks({
      beforePutObject: async () => {
        started += 1;
        if (started === 1) await gate;
      },
    });
    const pending = putWrapper(alice, first);
    await vi.waitFor(() => expect(started).toBe(1));
    const deleted = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup/wrappers/recovery",
      headers: { authorization: "Bearer " + alice },
    });
    expect(deleted.statusCode).toBe(204);
    setHistoryBackupTestHooks({});
    const later = await putWrapper(alice, second);
    expect(later.statusCode).toBe(200);
    releaseFirst();
    const earlier = await pending;
    expect([200, 409]).toContain(earlier.statusCode);
    const listed = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/wrappers",
      headers: { authorization: "Bearer " + alice },
    });
    expect(listed.json().wrappers).toHaveLength(1);
    const got = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/wrappers/" + listed.json().wrappers[0].wrapperId,
      headers: { authorization: "Bearer " + alice },
    });
    expect(got.statusCode).toBe(200);
    const live = decodeBase64Url(got.json().ciphertext);
    const meta = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
    });
    expect(meta.json().totalBytes).toBe(live?.byteLength);

    const committed = await putWrapper(alice, first);
    expect(committed.statusCode).toBe(200);
    await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup/wrappers/recovery",
      headers: { authorization: "Bearer " + alice },
    });
    const afterDelete = await putWrapper(alice, second);
    expect(afterDelete.statusCode).toBe(200);
    const again = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
    });
    expect(again.json().totalBytes).toBe(second.byteLength);
  });

  it("keeps quota when the first identical chunk attempt expires", async () => {
    const alice = await token("0.0.8252");
    const bytes = new TextEncoder().encode("expire-first");
    let releaseFirst: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let started = 0;
    setHistoryBackupTestHooks({
      beforePutObject: async () => {
        started += 1;
        if (started === 1) await gate;
      },
    });
    const first = putChunk(alice, bytes);
    await vi.waitFor(() => expect(started).toBe(1));
    const secondPending = putChunk(alice, bytes);
    await vi.waitFor(() => expect(started).toBe(2));
    await ctx.sql`
      UPDATE history_backup_objects
      SET not_before = now() - interval '1 second', next_attempt_at = now() - interval '1 second'
      WHERE object_key = (
        SELECT object_key FROM history_backup_objects ORDER BY updated_at ASC LIMIT 1
      )
    `;
    await sweepHistoryBackupDeletes(ctx.db, ctx.runtime.blobs);
    setHistoryBackupTestHooks({});
    releaseFirst();
    const firstResult = await first;
    const second = await secondPending;
    expect([200, 409]).toContain(firstResult.statusCode);
    expect(second.statusCode).toBe(200);
    const meta = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
    });
    expect(meta.json().chunkCount).toBe(1);
    expect(meta.json().totalBytes).toBe(bytes.byteLength);
  });

  it("does not repair a missing object after a concurrent delete", async () => {
    const alice = await token("0.0.8253");
    const bytes = new TextEncoder().encode("repair-me");
    const put = await putChunk(alice, bytes);
    expect(put.statusCode).toBe(200);
    const key = [...blobs().objects.keys()].find((item) => item.includes(put.json().chunkId))!;
    blobs().objects.delete(key);
    let releaseRepair: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseRepair = resolve;
    });
    const original = ctx.runtime.blobs.getObject.bind(ctx.runtime.blobs);
    ctx.runtime.blobs.getObject = async (objectKey) => {
      await gate;
      return original(objectKey);
    };
    const repair = putChunk(alice, bytes);
    await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
    });
    releaseRepair();
    const repaired = await repair;
    expect([200, 409]).toContain(repaired.statusCode);
    await sweepHistoryBackupDeletes(ctx.db, ctx.runtime.blobs);
    expect(blobs().objects.has(key)).toBe(false);
  });

  it("rejects stale and future manifest slots and stale revisions", async () => {
    const alice = await token("0.0.8260");
    const bytes = new TextEncoder().encode("manifest-one");
    const missing = await putWrapper(alice, bytes, "manifest:1");
    expect(missing.statusCode).toBe(412);
    const created = await putWrapper(alice, bytes, "manifest:1", { "if-none-match": "*" });
    expect(created.statusCode).toBe(200);
    expect(created.json().revision).toBe(1);
    const stale = await putWrapper(alice, new TextEncoder().encode("manifest-two"), "manifest:1", {
      "if-match": '"0"',
    });
    expect(stale.statusCode).toBe(412);
    const future = await putWrapper(alice, bytes, "manifest:2", { "if-none-match": "*" });
    expect(future.statusCode).toBe(409);
    const huge = await putWrapper(alice, bytes, "manifest:1000000000", { "if-none-match": "*" });
    expect(huge.statusCode).toBe(400);
    const next = await putWrapper(alice, new TextEncoder().encode("manifest-two"), "manifest:1", {
      "if-match": '"1"',
    });
    expect(next.statusCode).toBe(200);
    expect(next.json().revision).toBe(2);
  });

  it("returns 412 to the loser of two manifest writes and accepts the merged retry", async () => {
    const alice = await token("0.0.8261");
    const first = await putWrapper(alice, new TextEncoder().encode("m1"), "manifest:1", {
      "if-none-match": "*",
    });
    expect(first.statusCode).toBe(200);
    const writes = await Promise.all([
      putWrapper(alice, new TextEncoder().encode("m2"), "manifest:1", { "if-match": '"1"' }),
      putWrapper(alice, new TextEncoder().encode("m3"), "manifest:1", { "if-match": '"1"' }),
    ]);
    expect(writes.filter((row) => row.statusCode === 200)).toHaveLength(1);
    expect(writes.filter((row) => row.statusCode === 412)).toHaveLength(1);
    const retry = await putWrapper(alice, new TextEncoder().encode("m4"), "manifest:1", { "if-match": '"2"' });
    expect(retry.statusCode).toBe(200);
  });

  it("counts live wrapper slots after concurrent creates, identical writes, and replace-delete", async () => {
    const alice = await token("0.0.8262");
    let entered = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    setHistoryBackupTestHooks({
      beforePutObject: async () => {
        entered += 1;
        if (entered < 3) await gate;
        else release();
      },
    });
    const created = await Promise.all([
      putWrapper(alice, new TextEncoder().encode("same-slot-a"), wrapperSlot(1)),
      putWrapper(alice, new TextEncoder().encode("same-slot-b"), wrapperSlot(1)),
      putWrapper(alice, new TextEncoder().encode("same-slot-c"), wrapperSlot(1)),
    ]);
    expect(created.every((row) => row.statusCode === 200)).toBe(true);
    const listed = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/wrappers",
      headers: { authorization: "Bearer " + alice },
    });
    expect(listed.json().wrappers).toHaveLength(1);
    const counts = await ctx.sql<{ wrapper_count: number }[]>`
      SELECT wrapper_count FROM history_backup_accounts WHERE account = '0.0.8262'
    `;
    expect(counts[0]?.wrapper_count).toBe(1);

    setHistoryBackupTestHooks({});
    const identical = new TextEncoder().encode("identical-bytes");
    const same = await Promise.all([
      putWrapper(alice, identical, wrapperSlot(2)),
      putWrapper(alice, identical, wrapperSlot(2)),
    ]);
    expect(same.every((row) => row.statusCode === 200)).toBe(true);
    const afterSame = await ctx.sql<{ wrapper_count: number }[]>`
      SELECT wrapper_count FROM history_backup_accounts WHERE account = '0.0.8262'
    `;
    expect(afterSame[0]?.wrapper_count).toBe(2);

    const kept = await putWrapper(alice, new TextEncoder().encode("kept-slot"), "recovery");
    expect(kept.statusCode).toBe(200);
    let releaseReplace: () => void = () => undefined;
    const replaceGate = new Promise<void>((resolve) => {
      releaseReplace = resolve;
    });
    let replaceStarted = false;
    setHistoryBackupTestHooks({
      beforePutObject: async () => {
        replaceStarted = true;
        await replaceGate;
      },
    });
    const replacing = putWrapper(alice, new TextEncoder().encode("replacement"), "recovery");
    await vi.waitFor(() => expect(replaceStarted).toBe(true));
    const deleted = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup/wrappers/recovery",
      headers: { authorization: "Bearer " + alice },
    });
    expect(deleted.statusCode).toBe(204);
    releaseReplace();
    const replaced = await replacing;
    expect(replaced.statusCode).toBe(200);
    const live = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/wrappers",
      headers: { authorization: "Bearer " + alice },
    });
    const counted = await ctx.sql<{ wrapper_count: number }[]>`
      SELECT wrapper_count FROM history_backup_accounts WHERE account = '0.0.8262'
    `;
    expect(counted[0]?.wrapper_count).toBe(live.json().wrappers.length);
  });

  it("deletes a chunk for the owning account and returns 204 when it is already gone", async () => {
    const alice = await token("0.0.8270");
    const bob = await token("0.0.8271");
    const bytes = new TextEncoder().encode("chunk-delete");
    const put = await putChunk(alice, bytes);
    expect(put.statusCode).toBe(200);
    await ctx.sql`
      UPDATE history_backup_chunks
      SET created_at = now() - interval '25 hours'
      WHERE account = '0.0.8270' AND chunk_id = ${put.json().chunkId}
    `;
    const bobDelete = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup/chunks/" + put.json().chunkId,
      headers: { authorization: "Bearer " + bob },
    });
    expect(bobDelete.statusCode).toBe(204);
    const stillThere = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/chunks/" + put.json().chunkId,
      headers: { authorization: "Bearer " + alice },
    });
    expect(stillThere.statusCode).toBe(200);
    const deleted = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup/chunks/" + put.json().chunkId,
      headers: { authorization: "Bearer " + alice },
    });
    expect(deleted.statusCode).toBe(204);
    const missing = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/chunks/" + put.json().chunkId,
      headers: { authorization: "Bearer " + alice },
    });
    expect(missing.statusCode).toBe(404);
    const again = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup/chunks/" + put.json().chunkId,
      headers: { authorization: "Bearer " + alice },
    });
    expect(again.statusCode).toBe(204);
    const meta = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
    });
    expect(meta.json().chunkCount).toBe(0);
    expect(meta.json().totalBytes).toBe(0);
  });

  it("rejects a weak or unquoted If-Match on a manifest write", async () => {
    const alice = await token("0.0.8272");
    const created = await putWrapper(alice, new TextEncoder().encode("m1"), "manifest:1", {
      "if-none-match": "*",
    });
    expect(created.statusCode).toBe(200);
    const weak = await putWrapper(alice, new TextEncoder().encode("m2"), "manifest:1", {
      "if-match": 'W/"1"',
    });
    expect(weak.statusCode).toBe(412);
    const unquoted = await putWrapper(alice, new TextEncoder().encode("m2"), "manifest:1", {
      "if-match": "1",
    });
    expect(unquoted.statusCode).toBe(412);
    const strong = await putWrapper(alice, new TextEncoder().encode("m2"), "manifest:1", {
      "if-match": '"1"',
    });
    expect(strong.statusCode).toBe(200);
  });

  it("mutation: weak If-Match must stay rejected", async () => {
    const alice = await token("0.0.8273");
    await putWrapper(alice, new TextEncoder().encode("m1"), "manifest:1", { "if-none-match": "*" });
    const weak = await putWrapper(alice, new TextEncoder().encode("m2"), "manifest:1", {
      "if-match": 'W/"1"',
    });
    expect(weak.statusCode).toBe(412);
  });

  it("refuses to delete a manifest slot and keeps its revision monotonic", async () => {
    const alice = await token("0.0.8274");
    const first = await putWrapper(alice, new TextEncoder().encode("m1"), "manifest:1", {
      "if-none-match": "*",
    });
    expect(first.statusCode).toBe(200);
    const kept = await putWrapper(alice, new TextEncoder().encode("keep"), "recovery");
    expect(kept.statusCode).toBe(200);
    const deleted = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup/wrappers/" + encodeURIComponent("manifest:1"),
      headers: { authorization: "Bearer " + alice },
    });
    expect(deleted.statusCode).toBe(409);
    const stale = await putWrapper(alice, new TextEncoder().encode("m2"), "manifest:1", {
      "if-match": '"1"',
    });
    expect(stale.statusCode).toBe(200);
    expect(stale.json().revision).toBe(2);
  });

  it("mutation: deleting a manifest slot must stay blocked", async () => {
    const alice = await token("0.0.8275");
    await putWrapper(alice, new TextEncoder().encode("m1"), "manifest:1", { "if-none-match": "*" });
    await putWrapper(alice, new TextEncoder().encode("keep"), "recovery");
    const deleted = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup/wrappers/" + encodeURIComponent("manifest:1"),
      headers: { authorization: "Bearer " + alice },
    });
    expect(deleted.statusCode).toBe(409);
  });

  async function liveWrapperCounters(account: string) {
    const live = await ctx.sql<{ n: number; bytes: number }[]>`
      SELECT count(*)::int AS n, coalesce(sum(size), 0)::int AS bytes
      FROM history_backup_wrappers WHERE account = ${account}
    `;
    const chunks = await ctx.sql<{ bytes: number }[]>`
      SELECT coalesce(sum(size), 0)::int AS bytes
      FROM history_backup_chunks WHERE account = ${account}
    `;
    const pending = await ctx.sql<{ bytes: number }[]>`
      SELECT coalesce(sum(reserved_bytes), 0)::int AS bytes
      FROM history_backup_objects WHERE account = ${account} AND state = 'pending'
    `;
    const counted = await ctx.sql<{ wrapper_count: number; total_bytes: number }[]>`
      SELECT wrapper_count, total_bytes FROM history_backup_accounts WHERE account = ${account}
    `;
    const liveBytes =
      Number(live[0]?.bytes ?? 0) + Number(chunks[0]?.bytes ?? 0) + Number(pending[0]?.bytes ?? 0);
    return {
      live: { n: Number(live[0]?.n ?? 0), bytes: liveBytes },
      counted: {
        wrapper_count: Number(counted[0]?.wrapper_count ?? 0),
        total_bytes: Number(counted[0]?.total_bytes ?? 0),
      },
    };
  }

  it("keeps wrapper counters equal to live rows when DELETE races a replacement PUT", async () => {
    const alice = await token("0.0.8280");
    expect((await putWrapper(alice, new TextEncoder().encode("keep"), wrapperSlot(1))).statusCode).toBe(200);
    expect((await putWrapper(alice, new TextEncoder().encode("slot-a"), "recovery")).statusCode).toBe(200);

    let releasePut: () => void = () => undefined;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    let putWaiting = false;
    setHistoryBackupTestHooks({
      beforeWrapperCommit: async () => {
        putWaiting = true;
        await putGate;
      },
    });
    const replacing = putWrapper(alice, new TextEncoder().encode("slot-b"), "recovery");
    await vi.waitFor(() => expect(putWaiting).toBe(true));
    const deleted = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup/wrappers/recovery",
      headers: { authorization: "Bearer " + alice },
    });
    expect(deleted.statusCode).toBe(204);
    let counters = await liveWrapperCounters("0.0.8280");
    expect(counters.counted.wrapper_count).toBe(counters.live.n);
    expect(counters.counted.total_bytes).toBe(counters.live.bytes);
    releasePut();
    expect((await replacing).statusCode).toBe(200);
    counters = await liveWrapperCounters("0.0.8280");
    expect(counters.counted.wrapper_count).toBe(counters.live.n);
    expect(counters.counted.total_bytes).toBe(counters.live.bytes);

    setHistoryBackupTestHooks({});
    expect((await putWrapper(alice, new TextEncoder().encode("slot-c"), "recovery")).statusCode).toBe(200);
    let releaseDelete: () => void = () => undefined;
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    let deleteWaiting = false;
    setHistoryBackupTestHooks({
      beforeWrapperDelete: async () => {
        deleteWaiting = true;
        await deleteGate;
      },
    });
    const deleting = ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup/wrappers/recovery",
      headers: { authorization: "Bearer " + alice },
    });
    await vi.waitFor(() => expect(deleteWaiting).toBe(true));
    expect((await putWrapper(alice, new TextEncoder().encode("slot-d"), "recovery")).statusCode).toBe(200);
    releaseDelete();
    expect((await deleting).statusCode).toBe(204);
    counters = await liveWrapperCounters("0.0.8280");
    expect(counters.counted.wrapper_count).toBe(counters.live.n);
    expect(counters.counted.total_bytes).toBe(counters.live.bytes);
  });

  it("mutation: wrapper DELETE and replacement PUT must recompute live slot counters", async () => {
    const alice = await token("0.0.8281");
    expect((await putWrapper(alice, new TextEncoder().encode("keep"), wrapperSlot(1))).statusCode).toBe(200);
    expect((await putWrapper(alice, new TextEncoder().encode("slot-a"), "recovery")).statusCode).toBe(200);
    let releasePut: () => void = () => undefined;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    let putWaiting = false;
    setHistoryBackupTestHooks({
      beforeWrapperCommit: async () => {
        putWaiting = true;
        await putGate;
      },
    });
    const replacing = putWrapper(alice, new TextEncoder().encode("slot-b"), "recovery");
    await vi.waitFor(() => expect(putWaiting).toBe(true));
    expect(
      (
        await ctx.app.inject({
          method: "DELETE",
          url: "/v1/me/history-backup/wrappers/recovery",
          headers: { authorization: "Bearer " + alice },
        })
      ).statusCode,
    ).toBe(204);
    const mid = await liveWrapperCounters("0.0.8281");
    expect(mid.counted.wrapper_count).toBe(mid.live.n);
    expect(mid.counted.total_bytes).toBe(mid.live.bytes);
    releasePut();
    expect((await replacing).statusCode).toBe(200);
    const counters = await liveWrapperCounters("0.0.8281");
    expect(counters.counted.wrapper_count).toBe(counters.live.n);
  });

  it("rejects a manifest append when the chunk is deleted before commit", async () => {
    const alice = await token("0.0.8300");
    const bytes = new TextEncoder().encode("race-chunk");
    const put = await putChunk(alice, bytes);
    expect(put.statusCode).toBe(200);
    const created = await putWrapper(alice, new TextEncoder().encode("manifest-empty"), "manifest:1", {
      "if-none-match": "*",
    });
    expect(created.statusCode).toBe(200);
    setHistoryBackupTestHooks({
      beforeManifestCommit: async () => {
        await ctx.sql`
          UPDATE history_backup_chunks
          SET created_at = now() - interval '25 hours'
          WHERE account = '0.0.8300' AND chunk_id = ${put.json().chunkId}
        `;
        const deleted = await ctx.app.inject({
          method: "DELETE",
          url: "/v1/me/history-backup/chunks/" + put.json().chunkId,
          headers: { authorization: "Bearer " + alice },
        });
        expect(deleted.statusCode).toBe(204);
      },
    });
    const append = await ctx.app.inject({
      method: "PUT",
      url: "/v1/me/history-backup/wrappers/" + encodeURIComponent("manifest:1"),
      headers: { authorization: "Bearer " + alice, "if-match": '"1"' },
      payload: {
        ciphertext: encodeBase64Url(new TextEncoder().encode("manifest-append")),
        sha256: digest(new TextEncoder().encode("manifest-append")),
        appendChunkIds: [put.json().chunkId],
      },
    });
    expect(append.statusCode).toBe(409);
    const listed = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/wrappers",
      headers: { authorization: "Bearer " + alice },
    });
    const manifest = listed.json().wrappers.find((row: { slot: string }) => row.slot === "manifest:1");
    expect(manifest.revision).toBe(1);
  });

  it("mutation: manifest append must reject a chunk that is no longer live", async () => {
    const alice = await token("0.0.8301");
    const bytes = new TextEncoder().encode("missing-append");
    const created = await putWrapper(alice, new TextEncoder().encode("manifest-empty"), "manifest:1", {
      "if-none-match": "*",
    });
    expect(created.statusCode).toBe(200);
    const append = await ctx.app.inject({
      method: "PUT",
      url: "/v1/me/history-backup/wrappers/" + encodeURIComponent("manifest:1"),
      headers: { authorization: "Bearer " + alice, "if-match": '"1"' },
      payload: {
        ciphertext: encodeBase64Url(new TextEncoder().encode("manifest-missing")),
        sha256: digest(new TextEncoder().encode("manifest-missing")),
        appendChunkIds: [digest(bytes)],
      },
    });
    expect(append.statusCode).toBe(409);
  });

  it("refuses to delete a chunk referenced by the current manifest", async () => {
    const alice = await token("0.0.8302");
    const bytes = new TextEncoder().encode("referenced-chunk");
    const put = await putChunk(alice, bytes);
    expect(put.statusCode).toBe(200);
    await ctx.sql`
      UPDATE history_backup_chunks
      SET created_at = now() - interval '25 hours'
      WHERE account = '0.0.8302' AND chunk_id = ${put.json().chunkId}
    `;
    const created = await ctx.app.inject({
      method: "PUT",
      url: "/v1/me/history-backup/wrappers/" + encodeURIComponent("manifest:1"),
      headers: { authorization: "Bearer " + alice, "if-none-match": "*" },
      payload: {
        ciphertext: encodeBase64Url(new TextEncoder().encode("manifest-ref")),
        sha256: digest(new TextEncoder().encode("manifest-ref")),
        appendChunkIds: [put.json().chunkId],
      },
    });
    expect(created.statusCode).toBe(200);
    const deleted = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup/chunks/" + put.json().chunkId,
      headers: { authorization: "Bearer " + alice },
    });
    expect(deleted.statusCode).toBe(409);
    const got = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/chunks/" + put.json().chunkId,
      headers: { authorization: "Bearer " + alice },
    });
    expect(got.statusCode).toBe(200);
  });

  it("mutation: a stale collector must not delete a chunk that was just appended", async () => {
    const alice = await token("0.0.8303");
    const bytes = new TextEncoder().encode("stale-collector");
    const put = await putChunk(alice, bytes);
    expect(put.statusCode).toBe(200);
    await ctx.sql`
      UPDATE history_backup_chunks
      SET created_at = now() - interval '25 hours'
      WHERE account = '0.0.8303' AND chunk_id = ${put.json().chunkId}
    `;
    const created = await ctx.app.inject({
      method: "PUT",
      url: "/v1/me/history-backup/wrappers/" + encodeURIComponent("manifest:1"),
      headers: { authorization: "Bearer " + alice, "if-none-match": "*" },
      payload: {
        ciphertext: encodeBase64Url(new TextEncoder().encode("manifest-stale")),
        sha256: digest(new TextEncoder().encode("manifest-stale")),
        appendChunkIds: [put.json().chunkId],
      },
    });
    expect(created.statusCode).toBe(200);
    const deleted = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup/chunks/" + put.json().chunkId,
      headers: { authorization: "Bearer " + alice },
    });
    expect(deleted.statusCode).toBe(409);
  });

  it("allows the same wrapper bytes in two slots", async () => {
    const alice = await token("0.0.8263");
    const bytes = new TextEncoder().encode("shared-wrapper");
    const first = await putWrapper(alice, bytes, "recovery");
    const second = await putWrapper(alice, bytes, wrapperSlot(3));
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
  });

  it("rejects a manifest PUT that omits appendChunkIds and keeps the referenced chunk", async () => {
    const alice = await token("0.0.8304");
    const bytes = new TextEncoder().encode("omit-append-ids");
    const put = await putChunk(alice, bytes);
    expect(put.statusCode).toBe(200);
    await ctx.sql`
      UPDATE history_backup_chunks
      SET created_at = now() - interval '25 hours'
      WHERE account = '0.0.8304' AND chunk_id = ${put.json().chunkId}
    `;
    const created = await ctx.app.inject({
      method: "PUT",
      url: "/v1/me/history-backup/wrappers/" + encodeURIComponent("manifest:1"),
      headers: { authorization: "Bearer " + alice, "if-none-match": "*" },
      payload: {
        ciphertext: encodeBase64Url(new TextEncoder().encode("manifest-omit")),
        sha256: digest(new TextEncoder().encode("manifest-omit")),
        appendChunkIds: [put.json().chunkId],
      },
    });
    expect(created.statusCode).toBe(200);
    const omitted = await ctx.app.inject({
      method: "PUT",
      url: "/v1/me/history-backup/wrappers/" + encodeURIComponent("manifest:1"),
      headers: { authorization: "Bearer " + alice, "if-match": '"1"' },
      payload: {
        ciphertext: encodeBase64Url(new TextEncoder().encode("manifest-omit-next")),
        sha256: digest(new TextEncoder().encode("manifest-omit-next")),
      },
    });
    expect(omitted.statusCode).toBe(400);
    const listed = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/wrappers",
      headers: { authorization: "Bearer " + alice },
    });
    const manifest = listed.json().wrappers.find((row: { slot: string }) => row.slot === "manifest:1");
    expect(manifest.revision).toBe(1);
    expect(manifest.wrapperId).toBe(created.json().wrapperId);
    const deleted = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup/chunks/" + put.json().chunkId,
      headers: { authorization: "Bearer " + alice },
    });
    expect(deleted.statusCode).toBe(409);
    const got = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/chunks/" + put.json().chunkId,
      headers: { authorization: "Bearer " + alice },
    });
    expect(got.statusCode).toBe(200);
  });

  async function protectLegacyChunk(account: string, chunkId: string) {
    await ctx.sql`
      INSERT INTO history_backup_manifest_refs (account, generation, chunk_id)
      VALUES (${account}, 0, ${chunkId})
      ON CONFLICT DO NOTHING
    `;
  }

  it("refuses per-chunk DELETE of a legacy-protected chunk", async () => {
    const alice = await token("0.0.8306");
    const put = await putChunk(alice, new TextEncoder().encode("legacy-delete"));
    expect(put.statusCode).toBe(200);
    await protectLegacyChunk("0.0.8306", put.json().chunkId);
    await ctx.sql`
      UPDATE history_backup_chunks
      SET created_at = now() - interval '25 hours'
      WHERE account = '0.0.8306' AND chunk_id = ${put.json().chunkId}
    `;
    const deleted = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup/chunks/" + put.json().chunkId,
      headers: { authorization: "Bearer " + alice },
    });
    expect(deleted.statusCode).toBe(409);
    const got = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/chunks/" + put.json().chunkId,
      headers: { authorization: "Bearer " + alice },
    });
    expect(got.statusCode).toBe(200);
  });

  it("refuses GC delete of a legacy-protected chunk that is absent from the current manifest", async () => {
    const alice = await token("0.0.8307");
    const put = await putChunk(alice, new TextEncoder().encode("legacy-gc"));
    expect(put.statusCode).toBe(200);
    await protectLegacyChunk("0.0.8307", put.json().chunkId);
    const created = await ctx.app.inject({
      method: "PUT",
      url: "/v1/me/history-backup/wrappers/" + encodeURIComponent("manifest:1"),
      headers: { authorization: "Bearer " + alice, "if-none-match": "*" },
      payload: {
        ciphertext: encodeBase64Url(new TextEncoder().encode("manifest-legacy-gc")),
        sha256: digest(new TextEncoder().encode("manifest-legacy-gc")),
        appendChunkIds: [],
      },
    });
    expect(created.statusCode).toBe(200);
    await ctx.sql`
      UPDATE history_backup_chunks
      SET created_at = now() - interval '25 hours'
      WHERE account = '0.0.8307' AND chunk_id = ${put.json().chunkId}
    `;
    const currentRefs = await ctx.sql<{ n: number }[]>`
      SELECT count(*)::int AS n
      FROM history_backup_manifest_refs
      WHERE account = '0.0.8307' AND generation = 1 AND chunk_id = ${put.json().chunkId}
    `;
    expect(currentRefs[0]?.n).toBe(0);
    const deleted = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup/chunks/" + put.json().chunkId,
      headers: { authorization: "Bearer " + alice },
    });
    expect(deleted.statusCode).toBe(409);
    const got = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/chunks/" + put.json().chunkId,
      headers: { authorization: "Bearer " + alice },
    });
    expect(got.statusCode).toBe(200);
  });

  it("lets a full-backup DELETE remove a legacy-protected chunk and its ref", async () => {
    const alice = await token("0.0.8308");
    const put = await putChunk(alice, new TextEncoder().encode("legacy-wipe"));
    expect(put.statusCode).toBe(200);
    await protectLegacyChunk("0.0.8308", put.json().chunkId);
    const wiped = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
    });
    expect(wiped.statusCode).toBe(204);
    const got = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup/chunks/" + put.json().chunkId,
      headers: { authorization: "Bearer " + alice },
    });
    expect(got.statusCode).toBe(404);
    const refs = await ctx.sql<{ n: number }[]>`
      SELECT count(*)::int AS n
      FROM history_backup_manifest_refs
      WHERE account = '0.0.8308'
    `;
    expect(refs[0]?.n).toBe(0);
    const chunks = await ctx.sql<{ n: number }[]>`
      SELECT count(*)::int AS n
      FROM history_backup_chunks
      WHERE account = '0.0.8308'
    `;
    expect(chunks[0]?.n).toBe(0);
  });

  it("accepts a manifest PUT with an explicit empty appendChunkIds", async () => {
    const alice = await token("0.0.8305");
    const created = await ctx.app.inject({
      method: "PUT",
      url: "/v1/me/history-backup/wrappers/" + encodeURIComponent("manifest:1"),
      headers: { authorization: "Bearer " + alice, "if-none-match": "*" },
      payload: {
        ciphertext: encodeBase64Url(new TextEncoder().encode("manifest-empty-append")),
        sha256: digest(new TextEncoder().encode("manifest-empty-append")),
        appendChunkIds: [],
      },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json().revision).toBe(1);
  });
});
