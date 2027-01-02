import type { FastifyPluginAsync } from "fastify";
import { ErrorCode, isAccountId } from "@gram/api-client";
import type { ApiRuntime } from "../runtime.js";
import { HttpError } from "../errors.js";

const KEY_HEX = /^[0-9a-fA-F]{64}$/;

function isLoopback(ip: string | undefined): boolean {
  if (!ip) return false;
  return ip === "127.0.0.1" || ip === "::1" || ip === ":ffff:127.0.0.1";
}

/**
 * Development/test-only fixture so local verification can register synthetic
 * account keys on FakeHcsRelay. Production never registers this plugin.
 */
export const verifyRoutes: FastifyPluginAsync<{ runtime: ApiRuntime }> = async (app, opts) => {
  app.addHook("onRequest", async (request) => {
    if (!isLoopback(request.ip)) {
      throw new HttpError(403, ErrorCode.FORBIDDEN, "verify fixture is loopback-only");
    }
  });

  app.get("/v1/verify/status", async () => ({
    ok: true,
    fakeRelay: Boolean(opts.runtime.fakeRelay),
  }));

  app.post("/v1/verify/account-keys", async (request) => {
    const fake = opts.runtime.fakeRelay;
    if (!fake) {
      throw new HttpError(409, ErrorCode.CONFLICT, "verify fixture requires the development fake relay");
    }
    const body = request.body as { account?: unknown; keyHex?: unknown };
    if (typeof body?.account !== "string" || !isAccountId(body.account)) {
      throw new HttpError(400, ErrorCode.INVALID_ACCOUNT, "account must be a native 0.0.x id");
    }
    if (typeof body.keyHex !== "string" || !KEY_HEX.test(body.keyHex)) {
      throw new HttpError(400, ErrorCode.INVALID_REQUEST, "keyHex must be 32-byte hex");
    }
    fake.setAccountKey(body.account, { type: "ED25519", keyHex: body.keyHex.toLowerCase() });
    return { account: body.account, keyHex: body.keyHex.toLowerCase(), keyType: "ED25519" };
  });

  app.get("/v1/verify/accounts/:account", async (request) => {
    const fake = opts.runtime.fakeRelay;
    if (!fake) {
      throw new HttpError(409, ErrorCode.CONFLICT, "verify fixture requires the development fake relay");
    }
    const account = (request.params as { account: string }).account;
    if (!isAccountId(account)) {
      throw new HttpError(400, ErrorCode.INVALID_ACCOUNT, "account must be a native 0.0.x id");
    }
    const key = await fake.getAccountKey(account);
    if (key.type === "UNSUPPORTED") {
      throw new HttpError(404, ErrorCode.NOT_FOUND, "account key is not seeded");
    }
    return {
      accountId: account,
      tinybars: "2500000000",
      hbar: "25",
      keyType: key.type,
      keyHex: key.keyHex,
    };
  });
};
