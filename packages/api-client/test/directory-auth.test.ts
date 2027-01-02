import { describe, expect, it } from "vitest";
import { createApiClient } from "../src/index.js";

function setup(getAccessToken?: () => string | undefined | Promise<string | undefined>) {
  const requests: { url: string; authorization: string | null }[] = [];
  const client = createApiClient({
    baseUrl: "https://gram.test",
    getAccessToken,
    fetch: async (input, init) => {
      const url = String(input);
      requests.push({ url, authorization: new Headers(init?.headers).get("authorization") });
      const body =
        new URL(url).pathname === "/v1/directory"
          ? { results: [] }
          : { devices: [], inboxTopics: {} };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return { client, requests };
}

describe("directory request authentication", () => {
  it.each([
    ["synchronous", () => "session-token"],
    ["asynchronous", async () => "session-token"],
  ])("sends the bearer token for both directory reads (%s token)", async (_name, getToken) => {
    const { client, requests } = setup(getToken);
    await client.directoryGet("0.0.1");
    await client.directoryBatch(["0.0.1", "0.0.2"]);
    expect(requests).toEqual([
      { url: "https://gram.test/v1/directory/0.0.1", authorization: "Bearer session-token" },
      {
        url: "https://gram.test/v1/directory?accounts=0.0.1%2C0.0.2",
        authorization: "Bearer session-token",
      },
    ]);
  });

  it.each([
    ["no token provider", undefined],
    ["signed-out session", (): string | undefined => undefined],
    ["empty token", (): string | undefined => ""],
  ] as const)("reads the directory anonymously with %s", async (_name, getToken) => {
    const { client, requests } = setup(getToken);
    await client.directoryGet("0.0.1");
    await client.directoryBatch(["0.0.1", "0.0.2"]);
    expect(requests.map((request) => request.authorization)).toEqual([null, null]);
    expect(requests).toHaveLength(2);
  });

  it("uses the current token and stops sending it after the session clears", async () => {
    let token: string | undefined = "first-token";
    const { client, requests } = setup(() => token);
    await client.directoryGet("0.0.1");
    token = "second-token";
    await client.directoryBatch(["0.0.1"]);
    token = undefined;
    await client.directoryGet("0.0.1");
    await client.directoryBatch(["0.0.1"]);
    expect(requests.map((request) => request.authorization)).toEqual([
      "Bearer first-token",
      "Bearer second-token",
      null,
      null,
    ]);
  });
});
