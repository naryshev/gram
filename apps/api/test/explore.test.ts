import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { channels, serverMembers, servers, walletDirectory } from "../src/db/schema.js";
import { rateLimiter } from "../src/rate-limit.js";
import { generateDevice, insertActiveDevice, setupApi } from "./helpers.js";
import { fixtureAccount, MemoryMirrorFetcher } from "./fake-mirror.js";

describe("explore wallet directory API", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>> | undefined;
  const mirror = new MemoryMirrorFetcher();

  beforeAll(async () => {
    ctx = await setupApi({ mirror });
  });

  afterAll(async () => {
    await ctx?.app.close();
    await ctx?.sql.end({ timeout: 5 });
  });

  function api() {
    if (!ctx) throw new Error("api not started");
    return ctx;
  }

  async function seedWallet(input: {
    account: string;
    handle?: string | null;
    avatarUrl?: string | null;
    hbarBalanceTinybar?: string | null;
    nftTokenIds?: string[];
    isContract?: boolean;
    lastActiveAt?: Date | null;
    indexedAt?: Date;
  }) {
    await api().db.insert(walletDirectory).values({
      account: input.account,
      handle: input.handle ?? null,
      avatarUrl: input.avatarUrl ?? null,
      hbarBalanceTinybar: input.hbarBalanceTinybar ?? "1000",
      nftTokenIds: input.nftTokenIds ?? [],
      isContract: input.isContract ?? false,
      lastActiveAt: input.lastActiveAt ?? new Date("2026-12-20T00:00:00.000Z"),
      indexedAt: input.indexedAt ?? new Date(),
    });
  }

  it("applies wallet_directory and servers explore columns", async () => {
    const tables = await api().sql<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'wallet_directory'
    `;
    expect(tables).toHaveLength(1);

    const columns = await api().sql<{ column_name: string; data_type: string; is_nullable: string }[]>`
      SELECT column_name, data_type, is_nullable
      FROM information_schema.columns
      WHERE table_name = 'wallet_directory'
      ORDER BY column_name
    `;
    const names = columns.map((column) => column.column_name);
    expect(names).toEqual(
      expect.arrayContaining([
        "account",
        "handle",
        "avatar_url",
        "hbar_balance_tinybar",
        "nft_token_ids",
        "is_contract",
        "last_active_at",
        "indexed_at",
      ]),
    );

    const indexes = await api().sql<{ indexname: string; indexdef: string }[]>`
      SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'wallet_directory'
    `;
    const defs = indexes.map((index) => index.indexdef.toLowerCase()).join("\n");
    expect(defs).toMatch(/lower\(handle\)/);
    expect(defs).toMatch(/text_pattern_ops/);
    expect(defs).toMatch(/last_active_at desc nulls last/);
    expect(defs).toMatch(/using gin \(nft_token_ids\)/);

    const serverColumns = await api().sql<{ column_name: string; column_default: string | null }[]>`
      SELECT column_name, column_default FROM information_schema.columns WHERE table_name = 'servers'
    `;
    expect(serverColumns.map((column) => column.column_name)).toEqual(
      expect.arrayContaining(["is_public", "description"]),
    );
    const isPublic = serverColumns.find((column) => column.column_name === "is_public");
    expect(isPublic?.column_default ?? "").toMatch(/false/i);
  });

  it("lists wallets with filters, search, tokenId, contract exclusion, and cursors", async () => {
    rateLimiter.reset();
    await seedWallet({
      account: "0.0.1001",
      handle: "alice.hbar",
      lastActiveAt: new Date("2026-12-22T00:00:00.000Z"),
      nftTokenIds: ["0.0.55"],
    });
    await seedWallet({
      account: "0.0.1002",
      handle: "Bob.ħ",
      lastActiveAt: new Date("2026-12-21T00:00:00.000Z"),
    });
    await seedWallet({
      account: "0.0.1003",
      lastActiveAt: new Date("2026-12-20T00:00:00.000Z"),
      nftTokenIds: ["0.0.55", "0.0.56"],
    });
    await seedWallet({
      account: "0.0.1004",
      handle: "hidden",
      isContract: true,
      lastActiveAt: new Date("2026-12-23T00:00:00.000Z"),
    });
    await seedWallet({
      account: "0.0.1005",
      handle: "100%_off",
      lastActiveAt: new Date("2026-12-19T00:00:00.000Z"),
    });
    await insertActiveDevice(api().db, "0.0.1001", generateDevice());

    const all = await api().app.inject({ method: "GET", url: "/v1/explore/wallets?limit=25" });
    expect(all.statusCode).toBe(200);
    const allBody = all.json() as { items: Array<{ account: string; onGram: boolean }> };
    expect(allBody.items.map((item) => item.account)).toEqual([
      "0.0.1001",
      "0.0.1002",
      "0.0.1003",
      "0.0.1005",
    ]);
    expect(allBody.items.find((item) => item.account === "0.0.1001")?.onGram).toBe(true);
    expect(allBody.items.find((item) => item.account === "0.0.1002")?.onGram).toBe(false);

    const onGram = await api().app.inject({
      method: "GET",
      url: "/v1/explore/wallets?filter=on_gram",
    });
    expect(onGram.json().items.map((item: { account: string }) => item.account)).toEqual(["0.0.1001"]);

    const named = await api().app.inject({ method: "GET", url: "/v1/explore/wallets?filter=named" });
    expect(named.json().items.map((item: { account: string }) => item.account)).toEqual([
      "0.0.1001",
      "0.0.1002",
      "0.0.1005",
    ]);

    const nftHolders = await api().app.inject({
      method: "GET",
      url: "/v1/explore/wallets?filter=nft_holders",
    });
    expect(nftHolders.json().items.map((item: { account: string }) => item.account)).toEqual([
      "0.0.1001",
      "0.0.1003",
    ]);

    const token = await api().app.inject({
      method: "GET",
      url: "/v1/explore/wallets?tokenId=0.0.56",
    });
    expect(token.json().items.map((item: { account: string }) => item.account)).toEqual(["0.0.1003"]);

    const searchHandle = await api().app.inject({
      method: "GET",
      url: "/v1/explore/wallets?q=ALICE",
    });
    expect(searchHandle.json().items.map((item: { account: string }) => item.account)).toEqual([
      "0.0.1001",
    ]);

    const escaped = await api().app.inject({
      method: "GET",
      url: `/v1/explore/wallets?q=${encodeURIComponent("100%_off")}`,
    });
    expect(escaped.json().items.map((item: { account: string }) => item.account)).toEqual([
      "0.0.1005",
    ]);

    const page1 = await api().app.inject({ method: "GET", url: "/v1/explore/wallets?limit=2" });
    const page1Body = page1.json() as {
      items: Array<{ account: string }>;
      nextCursor: string | null;
    };
    expect(page1Body.items.map((item) => item.account)).toEqual(["0.0.1001", "0.0.1002"]);
    expect(page1Body.nextCursor).toBeTruthy();

    const page2 = await api().app.inject({
      method: "GET",
      url: `/v1/explore/wallets?limit=2&cursor=${encodeURIComponent(page1Body.nextCursor!)}`,
    });
    expect(page2.json().items.map((item: { account: string }) => item.account)).toEqual([
      "0.0.1003",
      "0.0.1005",
    ]);

    const badCursor = await api().app.inject({
      method: "GET",
      url: "/v1/explore/wallets?cursor=not-a-cursor",
    });
    expect(badCursor.statusCode).toBe(400);
    expect(badCursor.json()).toMatchObject({ error: { code: "INVALID_REQUEST" } });

    const tampered = [
      Buffer.from(JSON.stringify([{ account: "0.0.1001", lastActiveAt: null }]), "utf8").toString(
        "base64url",
      ),
      Buffer.from(
        JSON.stringify({ account: "0.0.1001", lastActiveAt: "yesterday" }),
        "utf8",
      ).toString("base64url"),
      Buffer.from(
        JSON.stringify({ account: "not-an-account", lastActiveAt: "2026-12-22T00:00:00.000000Z" }),
        "utf8",
      ).toString("base64url"),
    ];
    for (const cursor of tampered) {
      const response = await api().app.inject({
        method: "GET",
        url: `/v1/explore/wallets?cursor=${encodeURIComponent(cursor)}`,
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: "INVALID_REQUEST" } });
    }

    const badToken = await api().app.inject({
      method: "GET",
      url: "/v1/explore/wallets?tokenId=0x55",
    });
    expect(badToken.statusCode).toBe(400);
    expect(badToken.json()).toMatchObject({ error: { code: "INVALID_ACCOUNT" } });
  });

  it("looks up wallets on demand, caches for 15 minutes, and rejects 0x accounts", async () => {
    rateLimiter.reset();
    mirror.seed(fixtureAccount("0.0.2001", { balanceTinybar: "9007199254740993" }), [
      { tokenId: "0.0.77" },
    ]);

    const evm = await api().app.inject({
      method: "GET",
      url: "/v1/explore/wallets/0x0000000000000000000000000000000000000001",
    });
    expect(evm.statusCode).toBe(400);
    expect(evm.json()).toMatchObject({ error: { code: "INVALID_ACCOUNT" } });

    const first = await api().app.inject({
      method: "GET",
      url: "/v1/explore/wallets/0.0.2001",
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      wallet: {
        account: "0.0.2001",
        hbarBalanceTinybar: "9007199254740993",
        nftTokenIds: ["0.0.77"],
        onGram: false,
      },
    });
    const fetchesAfterMiss = mirror.calls.getAccount;

    const cached = await api().app.inject({
      method: "GET",
      url: "/v1/explore/wallets/0.0.2001",
    });
    expect(cached.statusCode).toBe(200);
    expect(mirror.calls.getAccount).toBe(fetchesAfterMiss);

    await api().db
      .update(walletDirectory)
      .set({ indexedAt: new Date(Date.now() - 16 * 60 * 1000), hbarBalanceTinybar: "1" })
      .where(eq(walletDirectory.account, "0.0.2001"));
    mirror.seed(fixtureAccount("0.0.2001", { balanceTinybar: "42" }), [{ tokenId: "0.0.77" }]);
    const refreshed = await api().app.inject({
      method: "GET",
      url: "/v1/explore/wallets/0.0.2001",
    });
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.json().wallet.hbarBalanceTinybar).toBe("42");
    expect(mirror.calls.getAccount).toBeGreaterThan(fetchesAfterMiss);

    await seedWallet({ account: "0.0.2002", handle: "carol.hbar" });
    const byHandle = await api().app.inject({
      method: "GET",
      url: "/v1/explore/wallets/carol.hbar",
    });
    expect(byHandle.statusCode).toBe(200);
    expect(byHandle.json().wallet.account).toBe("0.0.2002");

    const unknownHandle = await api().app.inject({
      method: "GET",
      url: "/v1/explore/wallets/nobody.hbar",
    });
    expect(unknownHandle.statusCode).toBe(404);

    mirror.seed(fixtureAccount("0.0.2003", { isContract: true }));
    const contract = await api().app.inject({
      method: "GET",
      url: "/v1/explore/wallets/0.0.2003",
    });
    expect(contract.statusCode).toBe(404);

    const missing = await api().app.inject({
      method: "GET",
      url: "/v1/explore/wallets/0.0.2999",
    });
    expect(missing.statusCode).toBe(404);
  });

  it("does not upsert deleted accounts and returns 404 for a fresh cached contract without hitting Mirror", async () => {
    rateLimiter.reset();
    await seedWallet({ account: "0.0.2101", handle: "gone.hbar" });
    mirror.seed(fixtureAccount("0.0.2101", { deleted: true, balanceTinybar: "9" }));
    await api().db
      .update(walletDirectory)
      .set({ indexedAt: new Date(Date.now() - 16 * 60 * 1000) })
      .where(eq(walletDirectory.account, "0.0.2101"));

    const deleted = await api().app.inject({
      method: "GET",
      url: "/v1/explore/wallets/0.0.2101",
    });
    expect(deleted.statusCode).toBe(404);
    expect(deleted.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
    const leftover = await api().db
      .select()
      .from(walletDirectory)
      .where(eq(walletDirectory.account, "0.0.2101"));
    expect(leftover).toHaveLength(0);

    await seedWallet({ account: "0.0.2102", isContract: true });
    const fetchesBefore = mirror.calls.getAccount;
    const cachedContract = await api().app.inject({
      method: "GET",
      url: "/v1/explore/wallets/0.0.2102",
    });
    expect(cachedContract.statusCode).toBe(404);
    expect(cachedContract.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
    expect(mirror.calls.getAccount).toBe(fetchesBefore);
  });

  it("rate-limits explore wallet lookups", async () => {
    rateLimiter.reset();
    await seedWallet({ account: "0.0.3001" });
    let limited = 0;
    for (let i = 0; i < 21; i += 1) {
      const response = await api().app.inject({
        method: "GET",
        url: "/v1/explore/wallets/0.0.3001",
      });
      if (response.statusCode === 429) limited += 1;
    }
    expect(limited).toBeGreaterThan(0);
    const last = await api().app.inject({
      method: "GET",
      url: "/v1/explore/wallets/0.0.3001",
    });
    expect(last.statusCode).toBe(429);
    expect(last.json()).toMatchObject({ error: { code: "RATE_LIMITED" } });
  });

  it("lists public servers with search, counts, and pagination", async () => {
    rateLimiter.reset();
    await api().db.insert(servers).values([
      {
        id: "srv-public-a",
        name: "Hedera Builders",
        owner: "0.0.1",
        description: "Public gram server",
        isPublic: true,
        createdAt: new Date("2026-12-22T00:00:00.000Z"),
      },
      {
        id: "srv-public-b",
        name: "Quiet Room",
        owner: "0.0.1",
        description: "Another public space",
        isPublic: true,
        createdAt: new Date("2026-12-21T00:00:00.000Z"),
      },
      {
        id: "srv-private",
        name: "Secret Hedera",
        owner: "0.0.1",
        description: "Hidden",
        isPublic: false,
        createdAt: new Date("2026-12-23T00:00:00.000Z"),
      },
    ]);
    await api().db.insert(serverMembers).values([
      { serverId: "srv-public-a", account: "0.0.1", role: "owner", status: "member" },
      { serverId: "srv-public-a", account: "0.0.2", role: "member", status: "member" },
      { serverId: "srv-public-a", account: "0.0.3", role: "member", status: "pending" },
    ]);
    await api().db.insert(channels).values([
      { id: "ch-1", serverId: "srv-public-a", name: "general" },
      { id: "ch-2", serverId: "srv-public-a", name: "random" },
    ]);

    const listed = await api().app.inject({ method: "GET", url: "/v1/explore/servers" });
    expect(listed.statusCode).toBe(200);
    const body = listed.json() as {
      items: Array<{ id: string; memberCount: number; channelCount: number }>;
    };
    expect(body.items.map((item) => item.id)).toEqual(["srv-public-a", "srv-public-b"]);
    expect(body.items[0]).toMatchObject({ memberCount: 2, channelCount: 2 });

    const search = await api().app.inject({
      method: "GET",
      url: "/v1/explore/servers?q=builders",
    });
    expect(search.json().items.map((item: { id: string }) => item.id)).toEqual(["srv-public-a"]);

    const page1 = await api().app.inject({ method: "GET", url: "/v1/explore/servers?limit=1" });
    const page1Body = page1.json() as { items: Array<{ id: string }>; nextCursor: string | null };
    expect(page1Body.items.map((item) => item.id)).toEqual(["srv-public-a"]);
    const page2 = await api().app.inject({
      method: "GET",
      url: `/v1/explore/servers?limit=1&cursor=${encodeURIComponent(page1Body.nextCursor!)}`,
    });
    expect(page2.json().items.map((item: { id: string }) => item.id)).toEqual(["srv-public-b"]);

    const badServerCursor = Buffer.from(
      JSON.stringify({ id: "", createdAt: "2026-12-22T00:00:00.000000Z" }),
      "utf8",
    ).toString("base64url");
    const badServer = await api().app.inject({
      method: "GET",
      url: `/v1/explore/servers?cursor=${encodeURIComponent(badServerCursor)}`,
    });
    expect(badServer.statusCode).toBe(400);
    expect(badServer.json()).toMatchObject({ error: { code: "INVALID_REQUEST" } });
  });

  it("hides servers that keep the private default from explore", async () => {
    rateLimiter.reset();
    await api().db.insert(servers).values({
      id: "srv-default-private",
      name: "Default Private",
      owner: "0.0.1",
    });
    const listed = await api().app.inject({ method: "GET", url: "/v1/explore/servers" });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().items.map((item: { id: string }) => item.id)).not.toContain(
      "srv-default-private",
    );
  });

  it("paginates wallets and servers that differ only by microseconds", async () => {
    rateLimiter.reset();
    await api().sql`
      INSERT INTO wallet_directory (account, last_active_at, indexed_at, is_contract, nft_token_ids)
      VALUES
        ('0.0.8001', '2026-12-22 00:00:00.123900+00', now(), false, '{}'),
        ('0.0.8002', '2026-12-22 00:00:00.123100+00', now(), false, '{}')
    `;
    const walletPage1 = await api().app.inject({
      method: "GET",
      url: "/v1/explore/wallets?limit=1&q=0.0.800",
    });
    expect(walletPage1.statusCode).toBe(200);
    const walletPage1Body = walletPage1.json() as {
      items: Array<{ account: string }>;
      nextCursor: string | null;
    };
    expect(walletPage1Body.items.map((item) => item.account)).toEqual(["0.0.8001"]);
    expect(walletPage1Body.nextCursor).toBeTruthy();
    const walletPage2 = await api().app.inject({
      method: "GET",
      url: `/v1/explore/wallets?limit=1&q=0.0.800&cursor=${encodeURIComponent(walletPage1Body.nextCursor!)}`,
    });
    expect(walletPage2.statusCode).toBe(200);
    expect(walletPage2.json().items.map((item: { account: string }) => item.account)).toEqual([
      "0.0.8002",
    ]);

    await api().sql`
      INSERT INTO servers (id, name, owner, is_public, description, created_at)
      VALUES
        ('srv-us-a', 'Micro A', '0.0.1', true, '', '2026-12-22 00:00:00.123900+00'),
        ('srv-us-b', 'Micro B', '0.0.1', true, '', '2026-12-22 00:00:00.123100+00')
    `;
    const serverPage1 = await api().app.inject({
      method: "GET",
      url: "/v1/explore/servers?limit=1&q=Micro",
    });
    expect(serverPage1.statusCode).toBe(200);
    const serverPage1Body = serverPage1.json() as {
      items: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(serverPage1Body.items.map((item) => item.id)).toEqual(["srv-us-a"]);
    expect(serverPage1Body.nextCursor).toBeTruthy();
    const serverPage2 = await api().app.inject({
      method: "GET",
      url: `/v1/explore/servers?limit=1&q=Micro&cursor=${encodeURIComponent(serverPage1Body.nextCursor!)}`,
    });
    expect(serverPage2.statusCode).toBe(200);
    expect(serverPage2.json().items.map((item: { id: string }) => item.id)).toEqual(["srv-us-b"]);
  });

  it("keeps cryptographic directory identity free of profile metadata", async () => {
    await insertActiveDevice(api().db, "0.0.4001", generateDevice());
    const directory = await api().app.inject({
      method: "GET",
      url: "/v1/directory/0.0.4001",
    });
    expect(directory.statusCode).toBe(200);
    expect(directory.json()).not.toHaveProperty("handle");
    expect(directory.json()).not.toHaveProperty("avatarUrl");
    expect(directory.json()).not.toHaveProperty("displayName");
  });
});
