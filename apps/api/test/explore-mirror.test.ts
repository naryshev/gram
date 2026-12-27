import { describe, expect, it } from "vitest";
import { HttpMirrorFetcher } from "../src/explore/mirror.js";

describe("HttpMirrorFetcher", () => {
  it("rejects invalid account ids and disables redirect following", async () => {
    const calls: Array<{ url: string; redirect?: string }> = [];
    const fetcher = new HttpMirrorFetcher("https://mirror.example/api/v1", {
      fetch: (async (input, init) => {
        calls.push({ url: String(input), redirect: init?.redirect });
        return new Response(JSON.stringify({ account: "0.0.1", deleted: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });

    expect(await fetcher.getAccount("0xabc")).toBeNull();
    expect(await fetcher.getAccountNfts("not-an-account", 20)).toEqual([]);
    expect(calls).toHaveLength(0);

    await fetcher.getAccount("0.0.1");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.redirect).toBe("error");
  });
});
