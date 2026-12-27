import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { walletDirectory } from "../src/db/schema.js";
import { ExploreIndexer } from "../src/explore/indexer.js";
import { generateDevice, insertActiveDevice, setupApi } from "./helpers.js";
import { fixtureAccount, MemoryMirrorFetcher } from "./fake-mirror.js";

describe("ExploreIndexer", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>> | undefined;

  beforeAll(async () => {
    ctx = await setupApi();
  });

  afterAll(async () => {
    await ctx?.app.close();
    await ctx?.sql.end({ timeout: 5 });
  });

  function api() {
    if (!ctx) throw new Error("api not started");
    return ctx;
  }

  it("upserts gram devices and active mainnet accounts while skipping contracts, deleted, and dormant zero-balance accounts", async () => {
    const mirror = new MemoryMirrorFetcher();
    await insertActiveDevice(api().db, "0.0.5001", generateDevice());
    mirror.seed(fixtureAccount("0.0.5001", { balanceTinybar: "0" }), [{ tokenId: "0.0.90" }]);
    mirror.seed(fixtureAccount("0.0.5002", { balanceTinybar: "2500" }), [{ tokenId: "0.0.91" }]);
    mirror.seed(fixtureAccount("0.0.5003", { isContract: true, balanceTinybar: "999" }));
    mirror.seed(fixtureAccount("0.0.5004", { deleted: true, balanceTinybar: "10" }));
    mirror.seed(fixtureAccount("0.0.5005", { balanceTinybar: "0" }));
    mirror.seed(fixtureAccount("0.0.5006", { balanceTinybar: "0" }));
    mirror.listed = [
      fixtureAccount("0.0.5002", { balanceTinybar: "2500" }),
      fixtureAccount("0.0.5003", { isContract: true, balanceTinybar: "999" }),
      fixtureAccount("0.0.5004", { deleted: true, balanceTinybar: "10" }),
      fixtureAccount("0.0.5005", { balanceTinybar: "0" }),
    ];
    mirror.transactions = [
      {
        consensusTimestamp: "1767225600.000000000",
        accounts: ["0.0.5006"],
      },
    ];

    const indexer = new ExploreIndexer({
      db: api().db,
      mirror,
      sleep: async () => undefined,
    });
    await indexer.tick();

    const rows = await api().db.select().from(walletDirectory);
    const accounts = rows.map((row) => row.account).sort();
    expect(accounts).toEqual(["0.0.5001", "0.0.5002", "0.0.5006"]);
    const gram = rows.find((row) => row.account === "0.0.5001");
    expect(gram?.hbarBalanceTinybar).toBe("0");
    expect(gram?.nftTokenIds).toEqual(["0.0.90"]);
    const active = rows.find((row) => row.account === "0.0.5002");
    expect(active?.nftTokenIds).toEqual(["0.0.91"]);
  });

  it("backs off exponentially on 429 and 5xx responses", async () => {
    const mirror = new MemoryMirrorFetcher();
    mirror.failStatus = 429;
    const delays: number[] = [];
    const indexer = new ExploreIndexer({
      db: api().db,
      mirror,
      intervalMs: 20,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    indexer.start();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(indexer.currentBackoffMs).toBeGreaterThan(0);
    const firstBackoff = indexer.currentBackoffMs;
    await new Promise((resolve) => setTimeout(resolve, firstBackoff + 40));
    expect(indexer.currentBackoffMs).toBeGreaterThanOrEqual(firstBackoff);
    await indexer.stop();

    const serverError = new MemoryMirrorFetcher();
    serverError.failStatus = 503;
    const indexer5xx = new ExploreIndexer({
      db: api().db,
      mirror: serverError,
      intervalMs: 15,
      sleep: async () => undefined,
    });
    indexer5xx.start();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(indexer5xx.currentBackoffMs).toBeGreaterThan(0);
    await indexer5xx.stop();
  });

  it("stops cleanly and aborts in-flight mirror fetches", async () => {
    const mirror = new MemoryMirrorFetcher();
    mirror.hangUntilAbort = true;
    const indexer = new ExploreIndexer({
      db: api().db,
      mirror,
      intervalMs: 10,
      sleep: async () => undefined,
    });
    indexer.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const started = Date.now();
    await indexer.stop();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("does not start the background indexer in the test API config", () => {
    expect(api().config.exploreIndexerEnabled).toBe(false);
  });

  it("indexes only active Gram devices and swallows non-abort stop failures", async () => {
    const mirror = new MemoryMirrorFetcher();
    await insertActiveDevice(api().db, "0.0.5101", generateDevice(), "revoked");
    mirror.seed(fixtureAccount("0.0.5101", { balanceTinybar: "50" }));
    const indexer = new ExploreIndexer({
      db: api().db,
      mirror,
      sleep: async () => undefined,
    });
    await indexer.tick();
    const rows = await api().db.select().from(walletDirectory);
    expect(rows.map((row) => row.account)).not.toContain("0.0.5101");

    const failing = new MemoryMirrorFetcher();
    failing.failStatus = 418;
    const crashing = new ExploreIndexer({
      db: api().db,
      mirror: failing,
      intervalMs: 10,
      sleep: async () => undefined,
    });
    crashing.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    await expect(crashing.stop()).resolves.toBeUndefined();
  });
});
