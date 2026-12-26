import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupApi } from "./helpers.js";

describe("health and openapi", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>> | undefined;

  beforeAll(async () => {
    ctx = await setupApi();
  });

  afterAll(async () => {
    await ctx?.app.close();
    await ctx?.sql.end({ timeout: 5 });
  });

  it("GET /healthz returns ok", async () => {
    const response = await ctx!.app.inject({ method: "GET", url: "/healthz" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
  });

  it("GET /v1/openapi.json serves an OpenAPI document", async () => {
    const response = await ctx!.app.inject({ method: "GET", url: "/v1/openapi.json" });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { openapi?: string; paths?: Record<string, unknown> };
    expect(body.openapi).toMatch(/^3\./);
    expect(body.paths?.["/v1/auth/challenge"]).toBeDefined();
    expect(body.paths?.["/healthz"]).toBeDefined();
  });
});
