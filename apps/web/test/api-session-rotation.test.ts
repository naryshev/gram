import { describe, expect, it } from "vitest";
import { createGramApiSession } from "../src/lib/api-session.js";
import { encodeBase64Url } from "@gram/protocol";
import { createDevice } from "../src/lib/device-keys.js";

describe("api session refresh rotation", () => {
  it("stores the rotated refresh token and logs out with the latest refresh token", async () => {
    const refreshCalls: string[] = [];
    const logoutCalls: string[] = [];
    let issued = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization") ?? "";
      if (url.endsWith("/v1/auth/challenge")) {
        return Response.json({ nonce: encodeBase64Url(new Uint8Array(16).fill(3)), text: "gram auth v1" });
      }
      if (url.endsWith("/v1/auth/token")) {
        return Response.json({ access: "access-0", refresh: "refresh-0" });
      }
      if (url.endsWith("/v1/auth/refresh")) {
        refreshCalls.push(auth);
        issued += 1;
        return Response.json({ access: `access-${issued}`, refresh: `refresh-${issued}` });
      }
      if (url.endsWith("/v1/auth/logout")) {
        logoutCalls.push(auth);
        return Response.json({ ok: true });
      }
      return new Response("not found", { status: 404 });
    };

    const device = await createDevice("0.0.100");
    const session = createGramApiSession({ baseUrl: "https://gram.test", fetch: fetchImpl });
    const tokens = await session.authenticate("0.0.100", device);
    expect(tokens.refresh).toBe("refresh-0");

    await session.refresh();
    expect(session.tokens?.refresh).toBe("refresh-1");
    await session.refresh();
    expect(refreshCalls).toEqual(["Bearer refresh-0", "Bearer refresh-1"]);
    expect(session.tokens?.refresh).toBe("refresh-2");

    session.clear();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(logoutCalls).toEqual(["Bearer refresh-2"]);
    expect(session.tokens).toBeNull();
  });
});
