import { describe, expect, it, vi } from "vitest";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";
import {
  fetchExploreServers,
  fetchExploreWallet,
  fetchExploreWallets,
  formatExploreBalance,
  parseExploreQuery,
  sanitizeExploreWallet,
} from "../src/lib/explore.js";

describe("explore query parsing", () => {
  it("accepts native 0.0.x IDs and .hbar handles", () => {
    expect(parseExploreQuery("0.0.12345")).toEqual({ ok: true, kind: "account", value: "0.0.12345" });
    expect(parseExploreQuery("alice.hbar")).toEqual({ ok: true, kind: "handle", value: "alice.hbar" });
    expect(parseExploreQuery("alice")).toEqual({ ok: true, kind: "handle", value: "alice" });
  });

  it("rejects 0x EVM addresses with the dedicated message", () => {
    expect(parseExploreQuery("0x52908400098527886E0F7030069857D2E4169EE7")).toEqual({
      ok: false,
      code: "evm",
      message: EVM_ACCOUNT_MESSAGE,
    });
  });
});

describe("explore wallet sanitization", () => {
  it("drops javascript and data avatar URLs and formats tinybars with bigint-safe HBAR", () => {
    const sanitized = sanitizeExploreWallet({
      account: "0.0.5678",
      onGram: true,
      handle: "kabila-user",
      avatarUrl: "javascript:alert(1)",
      hbarBalanceTinybar: "250000000",
      nftTokenIds: ["0.0.99"],
      lastActiveAt: "2026-12-27T00:00:00Z",
      indexedAt: "2026-12-27T00:00:01Z",
    });
    expect(sanitized).toMatchObject({
      account: "0.0.5678",
      onGram: true,
      handle: "kabila-user",
      avatarUrl: null,
      hbar: "2.5",
    });
    expect(formatExploreBalance("1000000000000000001")).toBe("10000000000.00000001");
    expect(
      sanitizeExploreWallet({
        account: "0.0.5678",
        onGram: false,
        handle: null,
        avatarUrl: "data:image/png;base64,aaaa",
        hbarBalanceTinybar: null,
        nftTokenIds: [],
        lastActiveAt: null,
        indexedAt: "2026-12-27T00:00:01Z",
      })?.avatarUrl,
    ).toBeNull();
  });

  it("rejects explore rows whose account is a 0x address", () => {
    expect(
      sanitizeExploreWallet({
        account: "0x52908400098527886E0F7030069857D2E4169EE7",
        onGram: true,
        handle: null,
        avatarUrl: "https://cdn.example/pfp.png",
        hbarBalanceTinybar: "1",
        nftTokenIds: [],
        lastActiveAt: null,
        indexedAt: "2026-12-27T00:00:01Z",
      }),
    ).toBeNull();
  });
});

describe("explore HTTP client", () => {
  it("requests /v1/explore/wallets with filter, tokenId, and cursor", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe("/v1/explore/wallets");
      expect(url.searchParams.get("filter")).toBe("nft_holders");
      expect(url.searchParams.get("tokenId")).toBe("0.0.42");
      expect(url.searchParams.get("collection")).toBeNull();
      expect(url.searchParams.get("cursor")).toBe("abc");
      return Response.json({
        items: [
          {
            account: "0.0.5678",
            onGram: true,
            handle: "named.hbar",
            avatarUrl: "https://cdn.example/pfp.png",
            hbarBalanceTinybar: "100000000",
            nftTokenIds: ["0.0.42"],
            lastActiveAt: null,
            indexedAt: "2026-12-27T00:00:01Z",
          },
        ],
        nextCursor: null,
      });
    });
    const result = await fetchExploreWallets({
      apiUrl: "https://gram.test",
      filter: "nft_holders",
      tokenId: "0.0.42",
      cursor: "abc",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.items[0]?.account).toBe("0.0.5678");
      expect(result.data.items[0]?.hbar).toBe("1");
    }
  });

  it("looks up a single wallet from the { wallet } response wrapper", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe("https://gram.test/v1/explore/wallets/alice.hbar");
      return Response.json({
        wallet: {
          account: "0.0.7777",
          onGram: false,
          handle: "alice.hbar",
          avatarUrl: null,
          hbarBalanceTinybar: "0",
          nftTokenIds: [],
          lastActiveAt: null,
          indexedAt: "2026-12-27T00:00:01Z",
        },
      });
    });
    const result = await fetchExploreWallet({
      apiUrl: "https://gram.test",
      accountOrHandle: "alice.hbar",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.account).toBe("0.0.7777");
  });

  it("treats a lookup 404 as not found rather than an unavailable API", async () => {
    const fetchImpl = vi.fn(async () => new Response("missing", { status: 404 }));
    const result = await fetchExploreWallet({
      apiUrl: "https://gram.test",
      accountOrHandle: "nobody.hbar",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual({ ok: false, notFound: true });
  });

  it("requests /v1/explore/servers with q", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe("/v1/explore/servers");
      expect(url.searchParams.get("q")).toBe("hang");
      return Response.json({
        items: [
          {
            id: "server-9",
            name: "Hangout",
            description: "Public lobby",
            memberCount: 3,
            channelCount: 2,
            createdAt: "2026-12-01T00:00:00Z",
          },
        ],
        nextCursor: null,
      });
    });
    const result = await fetchExploreServers({
      apiUrl: "https://gram.test",
      q: "hang",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.items[0]?.name).toBe("Hangout");
  });

  it("treats a list 404 as unavailable so the UI can fall back", async () => {
    const fetchImpl = vi.fn(async () => new Response("missing", { status: 404 }));
    const result = await fetchExploreWallets({
      apiUrl: "https://gram.test",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual({ ok: false, unavailable: true });
  });

  it("sends on_gram when listing wallets on Gram", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      expect(url.searchParams.get("filter")).toBe("on_gram");
      return Response.json({ items: [], nextCursor: null });
    });
    const result = await fetchExploreWallets({
      apiUrl: "https://gram.test",
      filter: "on_gram",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.ok).toBe(true);
  });
});
