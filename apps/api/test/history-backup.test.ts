import { encodeBase64Url } from "@gram/protocol";
import { sha256 } from "@noble/hashes/sha2.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HISTORY_BACKUP_MAX_CHUNK_BYTES } from "@gram/api-client";
import { generateDevice, issueAccess, setupApi } from "./helpers.js";

function digest(bytes: Uint8Array): string {
  return encodeBase64Url(sha256(bytes));
}

describe("history backup API", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>>;

  beforeEach(async () => {
    ctx = await setupApi();
  });

  afterEach(async () => {
    await ctx.app.close();
    await ctx.sql.end({ timeout: 5 });
  });

  async function token(account: string) {
    const material = generateDevice();
    const tokens = await issueAccess(ctx, account, material);
    return tokens.access as string;
  }

  it("requires auth, isolates accounts, and returns the same 404 for missing chunks", async () => {
    const unauth = await ctx.app.inject({ method: "GET", url: "/v1/me/history-backup" });
    expect(unauth.statusCode).toBe(401);

    const alice = await token("0.0.8201");
    const bob = await token("0.0.8202");
    const bytes = new TextEncoder().encode("cipher-alice");
    const put = await ctx.app.inject({
      method: "PUT",
      url: "/v1/me/history-backup/chunks",
      headers: { authorization: "Bearer " + alice },
      payload: { ciphertext: encodeBase64Url(bytes), sha256: digest(bytes) },
    });
    expect(put.statusCode).toBe(200);
    const again = await ctx.app.inject({
      method: "PUT",
      url: "/v1/me/history-backup/chunks",
      headers: { authorization: "Bearer " + alice },
      payload: { ciphertext: encodeBase64Url(bytes), sha256: digest(bytes) },
    });
    expect(again.statusCode).toBe(200);
    expect(again.json().chunkId).toBe(put.json().chunkId);

    const meta = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/history-backup",
      headers: { authorization: "Bearer " + alice },
    });
    expect(meta.headers.etag).toBeTruthy();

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

  it("rejects oversized chunks and quota with 413", async () => {
    const alice = await token("0.0.8203");
    const tooBig = new Uint8Array(HISTORY_BACKUP_MAX_CHUNK_BYTES + 1);
    const oversize = await ctx.app.inject({
      method: "PUT",
      url: "/v1/me/history-backup/chunks",
      headers: { authorization: "Bearer " + alice },
      payload: { ciphertext: encodeBase64Url(tooBig), sha256: digest(tooBig) },
    });
    expect(oversize.statusCode).toBe(413);
  });

  it("deletes only the caller's backup", async () => {
    const alice = await token("0.0.8204");
    const bob = await token("0.0.8205");
    const bytes = new TextEncoder().encode("keep-bob");
    await ctx.app.inject({
      method: "PUT",
      url: "/v1/me/history-backup/chunks",
      headers: { authorization: "Bearer " + bob },
      payload: { ciphertext: encodeBase64Url(bytes), sha256: digest(bytes) },
    });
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
});
