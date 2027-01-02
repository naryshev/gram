import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import {
  DeviceIdParamsSchema,
  DevicesLabelRequestSchema,
  DevicesListResponseSchema,
  DevicesPrepareRequestSchema,
  DevicesPrepareResponseSchema,
  DevicesRegisterRequestSchema,
  DevicesRegisterResponseSchema,
  DevicesRevokeRequestSchema,
  DevicesRevokeResponseSchema,
  DirectoryAccountParamsSchema,
  DirectoryBatchQuerySchema,
  DirectoryBatchResponseSchema,
  DirectoryResponseSchema,
  DIRECTORY_BATCH_MAX,
  ErrorBodySchema,
  isAccountId,
} from "@gram/api-client";
import { ErrorCode } from "@gram/api-client";
import type { Database } from "../db/client.js";
import type { ApiRuntime } from "../runtime.js";
import { createAuthGuards } from "../auth/middleware.js";
import { HttpError } from "../errors.js";
import { assertRevocationPolicy } from "../directory/revocation-policy.js";
import { rateLimiter } from "../rate-limit.js";
import {
  directoriesForAccounts,
  directoryForAccount,
  listOwnDevices,
  prepareDevice,
  normalizeInstallationId,
  registerDevice,
  revokeDevice,
  setDeviceLabel,
  submitDirectoryEnvelope,
} from "../directory/service.js";
import { z } from "zod";
import {
  createManageChallenge,
  listDevicesWithWallet,
  replacedDeviceForInstallation,
  replaceCandidateForInstallation,
  revokeDeviceWithWalletChallenge,
} from "../directory/manage.js";
import { decodeBase64Url, decodeEnvelope, decodeKeyRevokeBody, EnvelopeKind, parseRevocationAny } from "@gram/protocol";

const DirectorySubmitRequestSchema = z
  .object({
    envelope: z.string().min(1).optional(),
    text: z.string().min(1).optional(),
    sig: z.string().min(1).optional(),
    keyType: z.enum(["ed25519", "ecdsa"]).optional(),
    deviceLabel: z.string().max(80).nullable().optional(),
  })
  .strict();

const DirectoryBatchBodySchema = z
  .object({
    accounts: z.array(z.string()).min(1).max(DIRECTORY_BATCH_MAX),
  })
  .strict();

export const PREPARE_RATE_LIMIT_PER_ACCOUNT = 20;
export const PREPARE_RATE_LIMIT_PER_IP = 30;

export const deviceRoutes: FastifyPluginAsync<{
  db: Database;
  jwtSecret: string;
  runtime: ApiRuntime;
}> = async (app, opts) => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const guards = createAuthGuards(opts.db, opts.jwtSecret);

  typed.post(
    "/v1/devices/prepare",
    {
      schema: {
        body: DevicesPrepareRequestSchema,
        response: { 200: DevicesPrepareResponseSchema, 400: ErrorBodySchema },
      },
    },
    async (request) => {
      rateLimiter.hit(`prepare:acct:${request.body.account}`, PREPARE_RATE_LIMIT_PER_ACCOUNT, 60 * 60 * 1000);
      rateLimiter.hit(`prepare:ip:${request.ip}`, PREPARE_RATE_LIMIT_PER_IP, 60 * 60 * 1000);
      return prepareDevice(
        opts.db,
        opts.runtime,
        request.body.account,
        request.body.devicePk,
        {
          deviceLabel: request.body.deviceLabel,
          headers: request.headers,
        },
        normalizeInstallationId(request.headers["x-gram-installation-id"]),
        request.headers["x-gram-replace-device"] === "1",
      );
    },
  );

  typed.post(
    "/v1/devices/register",
    {
      preHandler: async (request) => {
        rateLimiter.hit(`register:${request.ip}`, 10, 60_000);
      },
      schema: {
        body: DevicesRegisterRequestSchema.extend({ replaceRevokeEnvelope: z.string().min(1).optional() }),
        response: { 200: DevicesRegisterResponseSchema, 400: ErrorBodySchema },
      },
    },
    async (request) =>
      registerDevice(opts.db, opts.runtime, {
        ...request.body,
        headers: request.headers,
      }),
  );

  typed.post(
    "/v1/directory/submit",
    {
      preHandler: async (request, reply) => {
        rateLimiter.hit(`directory-submit:${request.ip}`, 10, 60_000);
        await guards.requireAccess(request, reply);
      },
    },
    async (request) => {
      const body = DirectorySubmitRequestSchema.parse(request.body);
      if (body.envelope) {
        return submitDirectoryEnvelope(opts.db, opts.runtime, body.envelope, request.device!, {
          deviceLabel: body.deviceLabel,
          headers: request.headers,
        });
      }
      if (body.text && body.sig && body.keyType) {
        return registerDevice(opts.db, opts.runtime, {
          text: body.text,
          sig: body.sig,
          keyType: body.keyType,
          deviceLabel: body.deviceLabel,
          headers: request.headers,
        });
      }
      throw new HttpError(400, ErrorCode.INVALID_REQUEST, "directory submit requires an envelope or binding");
    },
  );

  typed.post(
    "/v1/devices/revoke",
    {
      preHandler: async (request) => {
        rateLimiter.hit(`revoke:${request.ip}`, 10, 60_000);
      },
      schema: {
        body: DevicesRevokeRequestSchema,
        response: { 200: DevicesRevokeResponseSchema, 400: ErrorBodySchema },
      },
    },
    async (request) => {
      const header = request.headers.authorization;
      if (header) {
        await guards.requireAccess(request, undefined as never);
      }
      return revokeDevice(opts.db, opts.runtime, request.body.envelope, request.device ?? null);
    },
  );


  const ManageChallengeSchema = z
    .object({
      account: z.string().regex(/^0\.0\.(0|[1-9][0-9]*)$/),
      action: z.enum(["list", "revoke"]),
      deviceId: z.string().min(1).max(64).optional(),
    })
    .strict();
  const ManageListSchema = z
    .object({
      account: z.string().regex(/^0\.0\.(0|[1-9][0-9]*)$/),
      nonce: z.string().min(8).max(64),
      sig: z.string().min(1),
      keyType: z.enum(["ed25519", "ecdsa"]),
    })
    .strict();

  typed.post("/v1/devices/manage/challenge", { schema: { body: ManageChallengeSchema } }, async (request) => {
    rateLimiter.hit(`manage-challenge:${request.ip}`, 20, 60_000);
    return createManageChallenge(opts.db, opts.runtime, request.body.account, request.body.action, request.body.deviceId ?? null);
  });

  typed.post("/v1/devices/manage/list", { schema: { body: ManageListSchema } }, async (request) => {
    rateLimiter.hit(`manage-list:${request.ip}`, 20, 60_000);
    return listDevicesWithWallet(opts.db, opts.runtime, request.body);
  });

  typed.get(
    "/v1/devices/replace-candidate",
    {
      schema: {
        querystring: z.object({ account: z.string().regex(/^0\.0\.(0|[1-9][0-9]*)$/) }).strict(),
      },
    },
    async (request) => {
      // Unauthenticated like prepare. The installation id is a random 128-bit value that
      // only the browser holding it knows; the returned device id and signing key are
      // already public directory data. Lets a wiped browser sign the replacement revoke
      // before it has a device token.
      rateLimiter.hit(`replace-candidate:${request.ip}`, 20, 60_000);
      return replaceCandidateForInstallation(
        opts.db,
        request.query.account,
        normalizeInstallationId(request.headers["x-gram-installation-id"]),
      );
    },
  );

  typed.get(
    "/v1/devices/replaced",
    { preHandler: guards.requireAccess },
    async (request) =>
      replacedDeviceForInstallation(
        opts.db,
        request.device!.account,
        request.device!.deviceId,
      ),
  );

  typed.post(
    "/v1/devices/revoke-self",
    { preHandler: guards.requireAccess },
    async (request) => {
      const body = z.object({ envelope: z.string().min(1) }).strict().parse(request.body);
      const bytes = decodeBase64Url(body.envelope);
      const envelope = bytes ? decodeEnvelope(bytes) : null;
      const revokeBody = envelope && envelope.kind === EnvelopeKind.KEY_REVOKE ? decodeKeyRevokeBody(envelope.body) : null;
      const parsed = revokeBody ? parseRevocationAny(revokeBody.text) : null;
      if (revokeBody) assertRevocationPolicy(opts.runtime, revokeBody.by, parsed);
      if (!parsed || parsed.account !== request.device!.account || parsed.deviceId !== request.device!.deviceId) {
        throw new HttpError(403, ErrorCode.FORBIDDEN, "revoke-self can only revoke this device");
      }
      return revokeDevice(opts.db, opts.runtime, body.envelope, request.device!);
    },
  );

  const RevokeWalletSchema = z
    .object({
      account: z.string().regex(/^0\.0\.(0|[1-9][0-9]*)$/),
      deviceId: z.string().min(1).max(64),
      nonce: z.string().min(8).max(64),
      sig: z.string().min(1),
      keyType: z.enum(["ed25519", "ecdsa"]),
      envelope: z.string().min(1),
    })
    .strict();

  typed.post("/v1/devices/revoke-wallet", { schema: { body: RevokeWalletSchema } }, async (request) => {
    rateLimiter.hit(`revoke-wallet:${request.ip}`, 10, 60_000);
    return revokeDeviceWithWalletChallenge(opts.db, opts.runtime, request.body);
  });

  typed.get(
    "/v1/devices",
    {
      preHandler: guards.requireAccess,
      schema: { response: { 200: DevicesListResponseSchema } },
    },
    async (request) => listOwnDevices(opts.db, request.device!.account),
  );

  typed.put(
    "/v1/devices/:deviceId/label",
    {
      preHandler: guards.requireAccess,
      schema: { params: DeviceIdParamsSchema, body: DevicesLabelRequestSchema },
    },
    async (request) => {
      await setDeviceLabel(opts.db, request.device!.account, request.params.deviceId, request.body.label);
      return { deviceId: request.params.deviceId, label: request.body.label };
    },
  );

  function hitDirectoryReadLimit(account: string | undefined, ip: string): void {
    if (account) {
      rateLimiter.hit(`directory-read:acct:${account}`, 600, 60_000);
      rateLimiter.hit(`directory-read:auth-ip:${ip}`, 1200, 60_000);
    } else {
      rateLimiter.hit(`directory-read:${ip}`, 120, 60_000);
    }
  }

  function setDirectoryCacheHeaders(
    reply: { header(name: string, value: string): unknown },
    authenticated: boolean,
  ): void {
    reply.header(
      "cache-control",
      authenticated
        ? "private, max-age=15, stale-while-revalidate=30"
        : "public, max-age=15, stale-while-revalidate=30",
    );
    reply.header("vary", "Authorization");
  }

  typed.get(
    "/v1/directory/:account",
    {
      preHandler: guards.optionalAccess,
      schema: {
        params: DirectoryAccountParamsSchema,
        response: { 200: DirectoryResponseSchema, 400: ErrorBodySchema },
      },
    },
    async (request, reply) => {
      hitDirectoryReadLimit(request.device?.account, request.ip);
      setDirectoryCacheHeaders(reply, Boolean(request.device));
      return directoryForAccount(opts.db, opts.runtime, request.params.account, request.device?.account);
    },
  );

  typed.get(
    "/v1/directory",
    {
      preHandler: guards.optionalAccess,
      schema: {
        querystring: DirectoryBatchQuerySchema,
        response: { 200: DirectoryBatchResponseSchema },
      },
    },
    async (request, reply) => {
      hitDirectoryReadLimit(request.device?.account, request.ip);
      setDirectoryCacheHeaders(reply, Boolean(request.device));
      const accounts = request.query.accounts.split(",").map((item) => item.trim());
      if (accounts.length === 0 || accounts.length > DIRECTORY_BATCH_MAX) {
        throw new HttpError(400, ErrorCode.INVALID_REQUEST, "accounts batch must contain 1 to 50 ids");
      }
      for (const account of accounts) {
        if (!isAccountId(account)) {
          throw new HttpError(400, ErrorCode.INVALID_ACCOUNT, "account must be 0.0.<num>");
        }
      }
      const results = await directoriesForAccounts(
        opts.db,
        opts.runtime,
        accounts,
        request.device?.account,
      );
      return { results };
    },
  );

  typed.post(
    "/v1/directory/batch",
    { preHandler: guards.optionalAccess },
    async (request) => {
      hitDirectoryReadLimit(request.device?.account, request.ip);
      const body = DirectoryBatchBodySchema.parse(request.body);
      for (const account of body.accounts) {
        if (!isAccountId(account)) {
          throw new HttpError(400, ErrorCode.INVALID_ACCOUNT, "account must be 0.0.<num>");
        }
      }
      const results = await directoriesForAccounts(
        opts.db,
        opts.runtime,
        body.accounts,
        request.device?.account,
      );
      return { results };
    },
  );
};
