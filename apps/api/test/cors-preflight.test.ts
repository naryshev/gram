import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupApi } from "./helpers.js";

const clientDir = fileURLToPath(new URL("../../../packages/api-client/src", import.meta.url));

function clientSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return clientSources(path);
    return entry.name.endsWith(".ts") ? [readFileSync(path, "utf8")] : [];
  });
}

const clientMethods = new Set<string>();
for (const source of clientSources(clientDir)) {
  // The api-client passes methods as the first argument to request(...).
  for (const match of source.matchAll(/["'](GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)["']/g)) {
    if (match[1]) clientMethods.add(match[1]);
  }
  for (const match of source.matchAll(/\bmethod\s*:\s*["']([A-Za-z]+)["']/g)) {
    if (match[1]) clientMethods.add(match[1].toUpperCase());
  }
}

const requestHeaders = [
  "accept",
  "authorization",
  "content-type",
  "idempotency-key",
  "if-none-match",
  "x-gram-installation-id",
  "x-gram-replace-device",
];

function list(value: unknown): string[] {
  return String(value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

describe("CORS preflight", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>>;

  beforeAll(async () => {
    ctx = await setupApi();
  });

  afterAll(async () => {
    if (ctx) {
      await ctx.app.close();
      await ctx.sql.end();
    }
  });

  it("detects the methods used by the api-client", () => {
    expect([...clientMethods]).toEqual(
      expect.arrayContaining(["GET", "POST", "PUT", "PATCH", "DELETE"]),
    );
  });

  it.each([...new Set([...clientMethods, "GET", "HEAD", "OPTIONS"])])(
    "allows %s preflight from the app origin",
    async (method) => {
      const response = await ctx.app.inject({
        method: "OPTIONS",
        url: "/v1/keypackages",
        headers: {
          origin: "https://app.usegram.app",
          "access-control-request-method": method,
          "access-control-request-headers": requestHeaders.join(","),
        },
      });
      expect(response.statusCode).toBe(204);
      expect(response.headers["access-control-allow-origin"]).toBe("https://app.usegram.app");
      expect(response.headers["access-control-allow-credentials"]).toBe("true");
      expect(list(response.headers["access-control-allow-methods"])).toContain(method);
      expect(
        list(response.headers["access-control-allow-headers"]).map((header) =>
          header.toLowerCase(),
        ),
      ).toEqual(expect.arrayContaining(requestHeaders));
    },
  );

  it.each([...clientMethods])("does not allow a disallowed origin for %s", async (method) => {
    const response = await ctx.app.inject({
      method: "OPTIONS",
      url: "/v1/keypackages",
      headers: {
        origin: "https://evil.example",
        "access-control-request-method": method,
        "access-control-request-headers": requestHeaders.join(","),
      },
    });
    expect(response.headers["access-control-allow-origin"]).toBeUndefined();

    const actual = await ctx.app.inject({
      method: "GET",
      url: "/healthz",
      headers: { origin: "https://evil.example" },
    });
    expect(actual.headers["access-control-allow-origin"]).toBeUndefined();
  });
});
