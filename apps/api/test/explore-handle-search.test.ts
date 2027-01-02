import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { walletDirectory } from "../src/db/schema.js";
import { enrichAndUpsertAccount } from "../src/explore/service.js";
import { parseHashPackProfilePayload, type MirrorFetcher } from "../src/explore/mirror.js";
import { rateLimiter } from "../src/rate-limit.js";
import { MemoryMirrorFetcher, fixtureAccount } from "./fake-mirror.js";
import { setupApi } from "./helpers.js";

describe("CB-07: wallet profile handle/avatar enrichment and .hbar/.ℏ search", () => {
  const mirror: MemoryMirrorFetcher & Pick<MirrorFetcher, "getProfile"> = new MemoryMirrorFetcher();
  let ctx: Awaited<ReturnType<typeof setupApi>> | undefined;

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

  it("populates handle and avatarUrl on lookup and resolves equivalent .hbar and .ℏ suffixes", async () => {
    rateLimiter.reset();
    const account = `0.0.${Date.now()}1`;
    mirror.seed(fixtureAccount(account, { balanceTinybar: "50000" }), []);
    mirror.getProfile = async (acc) =>
      acc === account
        ? { handle: "wunno.\u210f", avatarUrl: "https://hashpack.b-cdn.net/ipfs/QmTest" }
        : null;

    try {
      // Cold account lookup enriches and caches handle + avatarUrl
      const byAccount = await api().app.inject({
        method: "GET",
        url: `/v1/explore/wallets/${account}`,
      });
      expect(byAccount.statusCode).toBe(200);
      const w = (byAccount.json() as { wallet: { account: string; handle: string | null; avatarUrl: string | null } }).wallet;
      expect(w.handle).toBe("wunno.\u210f");
      expect(w.avatarUrl).toBe("https://hashpack.b-cdn.net/ipfs/QmTest");

      // Lookup by ASCII .hbar and Unicode .ℏ resolves to the same wallet
      for (const query of ["wunno.hbar", "WUNNO.HBAR", encodeURIComponent("wunno.\u210f")]) {
        const res = await api().app.inject({ method: "GET", url: `/v1/explore/wallets/${query}` });
        expect(res.statusCode, `query=${query}`).toBe(200);
        expect((res.json() as { wallet: { account: string } }).wallet.account).toBe(account);
      }

      // Directory search with q=wunno.hbar and q=wunno both return the wallet
      for (const q of ["wunno.hbar", "wunno"]) {
        const list = await api().app.inject({ method: "GET", url: `/v1/explore/wallets?q=${encodeURIComponent(q)}` });
        expect(list.statusCode).toBe(200);
        expect((list.json() as { items: Array<{ account: string }> }).items.map((i) => i.account)).toContain(account);
      }
    } finally {
      delete mirror.getProfile;
    }
  });

it("prefers exact handles, falls back only to suffix variants, and rejects ambiguous handles", async () => {
    rateLimiter.reset();
    const prefix = "0.0." + Date.now() + "8";
    const id = (n: number) => prefix + String(n).padStart(2, "0");
    const suffix = String(Date.now());
    const name = (n: string) => n + suffix;
    const entries: Array<[number, string, string]> = [
      [1, name("Alice") + ".\u210f", "2026-01-01"],
      [2, name("Alice").toLowerCase(), "2026-12-31"],
      [3, name("Erin") + ".\u210f", "2026-01-01"],
      [4, name("Erin") + ".\u0127", "2026-12-31"],
      [5, name("Bare"), "2026-01-01"],
      [6, name("Dup"), "2026-01-01"],
      [7, name("DUP"), "2026-12-31"],
      [8, name("Caf\u00e9") + ".hbar", "2026-01-01"],
    ];
    const accounts = entries.map(([n]) => id(n));
    for (const [n, handle, date] of entries) {
      await api().db.insert(walletDirectory).values({
        account: id(n),
        handle,
        hbarBalanceTinybar: "1000",
        nftTokenIds: [],
        lastActiveAt: new Date(date),
        indexedAt: new Date(),
      });
    }
    const lookup = async (q: string) => {
      const res = await api().app.inject({
        method: "GET",
        url: "/v1/explore/wallets/" + encodeURIComponent(q),
        remoteAddress: "10.30.0." + (Number(accounts[0]!.slice(-1)) + 1),
      });
      return res;
    };
    const search = async (q: string) => {
      const res = await api().app.inject({
        method: "GET",
        url: "/v1/explore/wallets?q=" + encodeURIComponent(q),
      });
      expect(res.statusCode, res.body).toBe(200);
      return (res.json() as { items: Array<{ account: string }> }).items.map((i) => i.account);
    };
    const expectMatch = async (q: string, expected: string) => {
      rateLimiter.reset();
      const res = await lookup(q);
      expect(res.statusCode, q + ": " + res.body).toBe(200);
      expect((res.json() as { wallet: { account: string } }).wallet.account).toBe(expected);
      expect(await search(q)).toEqual([expected]);
    };

    try {
      // The newer bare-name account must not impersonate the victim's suffixed handle.
      await expectMatch(name("alice") + ".\u210f", id(1));
      await expectMatch(name("alice") + ".hbar", id(1));
      await expectMatch(name("ALICE").toLowerCase(), id(2));
      await expectMatch(name("erin") + ".\u210f", id(3));
      await expectMatch(name("erin") + ".\u0127", id(4));
      await expectMatch((name("Caf\u00e9") + ".HBAR").normalize("NFD"), id(8));

      for (const q of [
        name("erin") + ".hbar",
        name("bare") + ".hbar",
        name("bare") + ".\u210f",
        name("alice-missing"),
        name("dup"),
      ]) {
        rateLimiter.reset();
        const res = await lookup(q);
        expect(res.statusCode, q + ": " + res.body).toBe(404);
        expect(await search(q)).toEqual([]);
      }

      rateLimiter.reset();
      for (const q of [name("erin"), name("caf\u00e9")]) {
        const res = await lookup(q);
        expect(res.statusCode, q + ": " + res.body).toBe(404);
      }
    } finally {
      await api().db.delete(walletDirectory).where(inArray(walletDirectory.account, accounts));
      rateLimiter.reset();
    }
  });

  it("normalizes profile handles, rejects invisible characters, and strips avatar credentials", () => {
    const decomposed = "Cafe\u0301.hbar";
    expect(parseHashPackProfilePayload({ username: { name: decomposed } })?.handle).toBe("Caf\u00e9.hbar");

    for (const cp of [
      0x00, 0x7f, 0x85, 0x9f, 0x061c, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f,
      0x202a, 0x202e, 0x2060, 0x2066, 0x2069, 0xfeff, 0x3164, 0xfe0f, 0xe0001,
    ]) {
      const ch = String.fromCodePoint(cp);
      expect(parseHashPackProfilePayload({ username: "ali" + ch + "ce" })?.handle, cp.toString(16)).toBeNull();
      expect(parseHashPackProfilePayload({ username: ch + "alice" })?.handle, cp.toString(16)).toBeNull();
    }

    expect(parseHashPackProfilePayload({ username: "e\u0301".repeat(128) })?.handle).toBe("\u00e9".repeat(128));
    expect(parseHashPackProfilePayload({ username: "e\u0301".repeat(129) })?.handle).toBeNull();
    expect(
      parseHashPackProfilePayload({
        username: "alice",
        profilePicture: "https://user:password@example.com/avatar.png?size=1",
      })?.avatarUrl,
    ).toBe("https://example.com/avatar.png?size=1");
  });

  it("clears a removed username after a successful profile fetch and preserves it after failures", async () => {
    const account = "0.0." + Date.now() + "93";
    let payload: unknown = { username: { name: "frank.hbar" }, profilePicture: "https://example.com/f.png" };
    let fail = false;
    mirror.getProfile = async () => {
      if (fail) throw new Error("upstream unavailable");
      return parseHashPackProfilePayload(payload);
    };
    const refresh = async () => {
      await enrichAndUpsertAccount(api().db, mirror, fixtureAccount(account));
      const rows = await api().db.select().from(walletDirectory).where(eq(walletDirectory.account, account));
      return rows[0];
    };
    try {
      expect((await refresh())?.handle).toBe("frank.hbar");
      fail = true;
      expect((await refresh())?.handle).toBe("frank.hbar");
      fail = false;
      payload = null;
      expect((await refresh())?.handle).toBe("frank.hbar");
      payload = { username: null };
      expect((await refresh())?.handle).toBeNull();
      const res = await api().app.inject({ method: "GET", url: "/v1/explore/wallets/frank.hbar" });
      expect(res.statusCode).toBe(404);
    } finally {
      delete mirror.getProfile;
      await api().db.delete(walletDirectory).where(eq(walletDirectory.account, account));
    }
  });

  it("ignores profile lookup failures and rejects non-https avatar URLs", async () => {
    rateLimiter.reset();
    const account = `0.0.${Date.now()}2`;
    mirror.seed(fixtureAccount(account, { balanceTinybar: "123" }), []);
    mirror.getProfile = async () => {
      throw new Error("profile upstream down");
    };
    try {
      const res = await api().app.inject({ method: "GET", url: `/v1/explore/wallets/${account}` });
      expect(res.statusCode).toBe(200);
      expect((res.json() as { wallet: { account: string } }).wallet.account).toBe(account);
    } finally {
      delete mirror.getProfile;
    }

    expect(
      parseHashPackProfilePayload({
        username: { name: "alice.hbar" },
        profilePicture: { thumbUrl: "javascript:alert(1)" },
      }),
    ).toEqual({ handle: "alice.hbar", avatarUrl: null });

    expect(
      parseHashPackProfilePayload({
        username: { name: "bob.\u210f" },
        profilePicture: { thumbUrl: "ipfs://QmAbc123" },
      }),
    ).toEqual({ handle: "bob.\u210f", avatarUrl: "https://ipfs.io/ipfs/QmAbc123" });
  });
});
