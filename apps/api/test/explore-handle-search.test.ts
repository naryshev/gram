import { afterAll, beforeAll, describe, expect, it } from "vitest";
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

  it("populates handle and avatarUrl on lookup and resolves .hbar, .ℏ, and bare names", async () => {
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

      // Lookup by ASCII .hbar, bare stem, and Unicode .ℏ all resolve to the same wallet
      for (const query of ["wunno.hbar", "WUNNO.HBAR", "wunno", encodeURIComponent("wunno.\u210f")]) {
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
