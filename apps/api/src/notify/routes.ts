import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import {
  AdminAuditListResponseSchema,
  AdminDappActionRequestSchema,
  AdminDappApproveRequestSchema,
  AdminDappsListQuerySchema,
  AdminDappsListResponseSchema,
  AdminNotifyChallengeRequestSchema,
  AdminNotifyChallengeResponseSchema,
  DappIdParamsSchema,
  DappRegisterRequestSchema,
  DappRegistryChallengeRequestSchema,
  DappRegistryChallengeResponseSchema,
  DappSchema,
  DeliveredNotificationSchema,
  NOTIFY_MAX_BODY_BYTES,
  ErrorBodySchema,
  NotifyAckRequestSchema,
  NotifyAckResponseSchema,
  NotifyAuthChallengeRequestSchema,
  NotifyAuthChallengeResponseSchema,
  NotifyAuthKeyResponseSchema,
  NotifyAuthKeysRequestSchema,
  NotifyAuthRevokeAllResponseSchema,
  NotifyAuthRotateRequestSchema,
  NotifyDeviceKeyPutRequestSchema,
  NotifyDeviceKeySchema,
  NotifyInboxItemParamsSchema,
  NotifyInboxQuerySchema,
  NotifyInboxResponseSchema,
  NotifyPaginationQuerySchema,
  NotifyRecipientLookupResponseSchema,
  NotifyRecipientParamsSchema,
  NotifySendRequestSchema,
  NotifySendResponseSchema,
  NotifySubscriptionMutateBodySchema,
  NotifySubscriptionSchema,
  NotifySubscriptionsListResponseSchema,
} from "@gram/api-client";
import type { ApiConfig } from "../config.js";
import { createAuthGuards } from "../auth/middleware.js";
import type { Database } from "../db/client.js";
import type { ApiRuntime } from "../runtime.js";
import type { DomainProofFetch } from "./crypto.js";
import { hitNotifyDailyQuota, hitNotifyQuota } from "./quotas.js";
import {
  ackNotifications,
  deleteNotification,
  getInboxItem,
  getSubscription,
  listInbox,
  listSubscriptions,
  sendNotification,
  setSubscriptionState,
  unsubscribeDapp,
} from "./send-service.js";
import {
  authenticateDappBearer,
  createDappAuthChallenge,
  createRevokeAllChallenge,
  issueDappApiKey,
  revokeAllDappApiKeys,
  revokeCurrentDappApiKey,
  rotateDappApiKey,
  type AuthenticatedDapp,
} from "./auth-service.js";
import {
  getDeviceNotifyKey,
  lookupRecipientDevices,
  putDeviceNotifyKey,
} from "./device-keys-service.js";
import {
  approveDapp,
  createAdminChallenge,
  createRegistryChallenge,
  getPublicDapp,
  isNotifyAdmin,
  listAdminAudit,
  listAdminDapps,
  notFoundError,
  registerDapp,
  rejectDapp,
  suspendDapp,
} from "./registry-service.js";

const HOUR_MS = 60 * 60 * 1000;
const MIN_MS = 60 * 1000;

export interface NotifyRoutesOptions {
  db: Database;
  jwtSecret: string;
  runtime: ApiRuntime;
  config: ApiConfig;
  domainProofFetch?: DomainProofFetch;
}

export const notifyRoutes: FastifyPluginAsync<NotifyRoutesOptions> = async (app, opts) => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const guards = createAuthGuards(opts.db, opts.jwtSecret);
  const fetchImpl = opts.domainProofFetch ?? fetch;

  async function requireAdmin(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      await guards.requireAccess(request, reply);
    } catch {
      throw notFoundError();
    }
    const account = request.device?.account;
    if (!account || !(await isNotifyAdmin(opts.db, opts.config, account))) {
      throw notFoundError();
    }
  }

  async function requireDapp(request: FastifyRequest): Promise<AuthenticatedDapp> {
    return authenticateDappBearer(opts.db, request.headers.authorization);
  }

  // dApp auth & key management routes
  typed.post(
    "/v1/notify/auth/challenge",
    {
      schema: {
        body: NotifyAuthChallengeRequestSchema,
        response: { 200: NotifyAuthChallengeResponseSchema, 404: ErrorBodySchema },
      },
    },
    async (request) => {
      await hitNotifyQuota(opts.db, `notify:auth-challenge:${request.ip}`, 10, HOUR_MS);
      return createDappAuthChallenge(opts.db, opts.config, request.body.dappId);
    },
  );

  typed.post(
    "/v1/notify/auth/keys",
    {
      schema: {
        body: NotifyAuthKeysRequestSchema,
        response: { 201: NotifyAuthKeyResponseSchema, 401: ErrorBodySchema },
      },
    },
    async (request, reply) => {
      await hitNotifyQuota(opts.db, `notify:auth-keys:${request.ip}`, 10, HOUR_MS);
      const issued = await issueDappApiKey(opts.db, opts.runtime, request.body);
      return reply.status(201).send(issued);
    },
  );

  typed.post(
    "/v1/notify/auth/keys/rotate",
    {
      schema: {
        body: NotifyAuthRotateRequestSchema,
        response: { 201: NotifyAuthKeyResponseSchema, 401: ErrorBodySchema },
      },
    },
    async (request, reply) => {
      const dapp = await requireDapp(request);
      const rotated = await rotateDappApiKey(opts.db, dapp);
      return reply.status(201).send(rotated);
    },
  );

  typed.delete(
    "/v1/notify/auth/keys/current",
    {},
    async (request, reply) => {
      const dapp = await requireDapp(request);
      await revokeCurrentDappApiKey(opts.db, dapp);
      return reply.status(204).send();
    },
  );

  typed.post(
    "/v1/notify/auth/revoke-challenge",
    {
      schema: {
        body: NotifyAuthChallengeRequestSchema,
        response: { 200: NotifyAuthChallengeResponseSchema, 404: ErrorBodySchema },
      },
    },
    async (request) => {
      await hitNotifyQuota(opts.db, `notify:revoke-challenge:${request.ip}`, 10, HOUR_MS);
      return createRevokeAllChallenge(opts.db, opts.config, request.body.dappId);
    },
  );

  typed.post(
    "/v1/notify/auth/keys/revoke-all",
    {
      schema: {
        body: NotifyAuthKeysRequestSchema,
        response: { 200: NotifyAuthRevokeAllResponseSchema, 401: ErrorBodySchema },
      },
    },
    async (request) => {
      await hitNotifyQuota(opts.db, `notify:revoke-all:${request.ip}`, 10, HOUR_MS);
      return revokeAllDappApiKeys(opts.db, opts.runtime, request.body);
    },
  );

  // Device notification key routes (User JWT only)
  typed.put(
    "/v1/notify/devices/current/key",
    {
      preHandler: guards.requireAccess,
      schema: {
        body: NotifyDeviceKeyPutRequestSchema,
        response: { 200: NotifyDeviceKeySchema, 400: ErrorBodySchema, 401: ErrorBodySchema },
      },
    },
    async (request) => {
      const caller = request.device!;
      await hitNotifyQuota(opts.db, `notify:user-write:${caller.account}`, 60, MIN_MS);
      return putDeviceNotifyKey(opts.db, caller, request.body);
    },
  );

  typed.get(
    "/v1/notify/devices/current/key",
    {
      preHandler: guards.requireAccess,
      schema: {
        response: { 200: NotifyDeviceKeySchema, 404: ErrorBodySchema },
      },
    },
    async (request) => {
      const caller = request.device!;
      await hitNotifyQuota(opts.db, `notify:user-read:${caller.account}`, 120, MIN_MS);
      return getDeviceNotifyKey(opts.db, caller);
    },
  );

  // Recipient lookup route (Dapp API key only; 120/min + 5,000/day in Postgres)
  typed.get(
    "/v1/notify/recipients/:account",
    {
      schema: {
        params: NotifyRecipientParamsSchema,
        response: { 200: NotifyRecipientLookupResponseSchema, 401: ErrorBodySchema, 404: ErrorBodySchema },
      },
    },
    async (request) => {
      const dapp = await requireDapp(request);
      await hitNotifyQuota(opts.db, `notify:dapp-lookup-min:${dapp.dappId}`, 120, MIN_MS);
      await hitNotifyDailyQuota(opts.db, `notify:dapp-lookup-day:${dapp.dappId}`, 5000);
      return lookupRecipientDevices(opts.db, opts.runtime, dapp, request.params.account);
    },
  );

  // Send route (Dapp API key only, 40 KiB body cap)
  typed.post(
    "/v1/notify",
    {
      bodyLimit: NOTIFY_MAX_BODY_BYTES,
      schema: {
        body: NotifySendRequestSchema,
        response: {
          200: NotifySendResponseSchema,
          201: NotifySendResponseSchema,
          400: ErrorBodySchema,
          401: ErrorBodySchema,
          403: ErrorBodySchema,
          409: ErrorBodySchema,
          413: ErrorBodySchema,
          429: ErrorBodySchema,
        },
      },
    },
    async (request, reply) => {
      const dapp = await requireDapp(request);
      const result = await sendNotification(opts.db, opts.runtime, opts.config, dapp, request.body);
      return reply.status(result.status).send(result.body);
    },
  );

  // User subscription routes
  typed.get(
    "/v1/notify/subscriptions",
    {
      preHandler: guards.requireAccess,
      schema: {
        querystring: NotifyPaginationQuerySchema,
        response: { 200: NotifySubscriptionsListResponseSchema },
      },
    },
    async (request) => {
      const caller = request.device!;
      await hitNotifyQuota(opts.db, `notify:user-read:${caller.account}`, 120, MIN_MS);
      return listSubscriptions(opts.db, caller.account, request.query);
    },
  );

  typed.get(
    "/v1/notify/subscriptions/:dappId",
    {
      preHandler: guards.requireAccess,
      schema: {
        params: DappIdParamsSchema,
        response: { 200: NotifySubscriptionSchema, 404: ErrorBodySchema },
      },
    },
    async (request) => {
      const caller = request.device!;
      await hitNotifyQuota(opts.db, `notify:user-read:${caller.account}`, 120, MIN_MS);
      return getSubscription(opts.db, caller.account, request.params.dappId);
    },
  );

  typed.put(
    "/v1/notify/subscriptions/:dappId/allow",
    {
      preHandler: guards.requireAccess,
      schema: {
        params: DappIdParamsSchema,
        body: NotifySubscriptionMutateBodySchema,
        response: { 200: NotifySubscriptionSchema, 404: ErrorBodySchema },
      },
    },
    async (request) => {
      const caller = request.device!;
      await hitNotifyQuota(opts.db, `notify:user-write:${caller.account}`, 60, MIN_MS);
      return setSubscriptionState(opts.db, caller.account, request.params.dappId, "allowed");
    },
  );

  typed.put(
    "/v1/notify/subscriptions/:dappId/mute",
    {
      preHandler: guards.requireAccess,
      schema: {
        params: DappIdParamsSchema,
        body: NotifySubscriptionMutateBodySchema,
        response: { 200: NotifySubscriptionSchema, 404: ErrorBodySchema },
      },
    },
    async (request) => {
      const caller = request.device!;
      await hitNotifyQuota(opts.db, `notify:user-write:${caller.account}`, 60, MIN_MS);
      return setSubscriptionState(opts.db, caller.account, request.params.dappId, "muted");
    },
  );

  typed.delete(
    "/v1/notify/subscriptions/:dappId",
    {
      preHandler: guards.requireAccess,
      schema: {
        params: DappIdParamsSchema,
        response: { 200: NotifySubscriptionSchema, 404: ErrorBodySchema },
      },
    },
    async (request) => {
      const caller = request.device!;
      await hitNotifyQuota(opts.db, `notify:user-write:${caller.account}`, 60, MIN_MS);
      return unsubscribeDapp(opts.db, caller.account, request.params.dappId);
    },
  );

  // User inbox, delivery & ack routes
  typed.get(
    "/v1/notify/inbox",
    {
      preHandler: guards.requireAccess,
      schema: {
        querystring: NotifyInboxQuerySchema,
        response: { 200: NotifyInboxResponseSchema },
      },
    },
    async (request) => {
      const caller = request.device!;
      await hitNotifyQuota(opts.db, `notify:user-read:${caller.account}`, 120, MIN_MS);
      return listInbox(opts.db, caller, request.query);
    },
  );

  typed.get(
    "/v1/notify/inbox/:dappId/:notificationId",
    {
      preHandler: guards.requireAccess,
      schema: {
        params: NotifyInboxItemParamsSchema,
        response: { 200: DeliveredNotificationSchema, 404: ErrorBodySchema },
      },
    },
    async (request) => {
      const caller = request.device!;
      await hitNotifyQuota(opts.db, `notify:user-read:${caller.account}`, 120, MIN_MS);
      return getInboxItem(opts.db, caller, request.params.dappId, request.params.notificationId);
    },
  );

  typed.post(
    "/v1/notify/ack",
    {
      preHandler: guards.requireAccess,
      schema: {
        body: NotifyAckRequestSchema,
        response: { 200: NotifyAckResponseSchema },
      },
    },
    async (request) => {
      const caller = request.device!;
      await hitNotifyQuota(opts.db, `notify:user-write:${caller.account}`, 60, MIN_MS);
      return ackNotifications(opts.db, caller, request.body.notifications);
    },
  );

  typed.delete(
    "/v1/notify/inbox/:dappId/:notificationId",
    {
      preHandler: guards.requireAccess,
      schema: {
        params: NotifyInboxItemParamsSchema,
      },
    },
    async (request, reply) => {
      const caller = request.device!;
      await hitNotifyQuota(opts.db, `notify:user-write:${caller.account}`, 60, MIN_MS);
      await deleteNotification(opts.db, caller, request.params.dappId, request.params.notificationId);
      return reply.status(204).send();
    },
  );

  // Public registry routes
  typed.post(
    "/v1/notify/registry/challenge",
    {
      schema: {
        body: DappRegistryChallengeRequestSchema,
        response: { 200: DappRegistryChallengeResponseSchema, 409: ErrorBodySchema },
      },
    },
    async (request) => {
      await hitNotifyQuota(opts.db, `notify:pub-challenge:${request.ip}`, 10, HOUR_MS);
      return createRegistryChallenge(opts.db, opts.config, request.body);
    },
  );

  typed.post(
    "/v1/notify/dapps",
    {
      schema: {
        body: DappRegisterRequestSchema,
        response: { 201: DappSchema, 401: ErrorBodySchema, 409: ErrorBodySchema },
      },
    },
    async (request, reply) => {
      await hitNotifyQuota(opts.db, `notify:pub-register:${request.ip}`, 10, HOUR_MS);
      const created = await registerDapp(opts.db, opts.runtime, request.body);
      return reply.status(201).send(created);
    },
  );

  typed.get(
    "/v1/notify/dapps/:dappId",
    {
      schema: {
        params: DappIdParamsSchema,
        response: { 200: DappSchema, 404: ErrorBodySchema },
      },
    },
    async (request) => {
      await hitNotifyQuota(opts.db, `notify:pub-read:${request.ip}`, 120, MIN_MS);
      return getPublicDapp(opts.db, request.params.dappId);
    },
  );

  // Admin routes (identical 404 for non-admins / unauthenticated)
  typed.get(
    "/v1/admin/notify/dapps",
    {
      preHandler: requireAdmin,
      schema: {
        querystring: AdminDappsListQuerySchema,
        response: { 200: AdminDappsListResponseSchema },
      },
    },
    async (request) => listAdminDapps(opts.db, request.query),
  );

  typed.get(
    "/v1/admin/notify/audit",
    {
      preHandler: requireAdmin,
      schema: {
        querystring: NotifyPaginationQuerySchema,
        response: { 200: AdminAuditListResponseSchema },
      },
    },
    async (request) => listAdminAudit(opts.db, request.query),
  );

  typed.post(
    "/v1/admin/notify/challenge",
    {
      preHandler: requireAdmin,
      schema: {
        body: AdminNotifyChallengeRequestSchema,
        response: { 200: AdminNotifyChallengeResponseSchema, 404: ErrorBodySchema, 409: ErrorBodySchema },
      },
    },
    async (request) => {
      const account = request.device!.account;
      await hitNotifyQuota(opts.db, `notify:admin-write:${account}`, 60, MIN_MS);
      return createAdminChallenge(opts.db, account, request.body);
    },
  );

  typed.post(
    "/v1/admin/notify/dapps/:dappId/approve",
    {
      preHandler: requireAdmin,
      schema: {
        params: DappIdParamsSchema,
        body: AdminDappApproveRequestSchema,
        response: { 200: DappSchema, 401: ErrorBodySchema, 404: ErrorBodySchema, 409: ErrorBodySchema },
      },
    },
    async (request) => {
      const actor = { account: request.device!.account, deviceId: request.device!.deviceId };
      await hitNotifyQuota(opts.db, `notify:admin-write:${actor.account}`, 60, MIN_MS);
      return approveDapp(opts.db, opts.runtime, actor, request.params.dappId, request.body, fetchImpl);
    },
  );

  typed.post(
    "/v1/admin/notify/dapps/:dappId/reject",
    {
      preHandler: requireAdmin,
      schema: {
        params: DappIdParamsSchema,
        body: AdminDappActionRequestSchema,
        response: { 200: DappSchema, 401: ErrorBodySchema, 404: ErrorBodySchema, 409: ErrorBodySchema },
      },
    },
    async (request) => {
      const actor = { account: request.device!.account, deviceId: request.device!.deviceId };
      await hitNotifyQuota(opts.db, `notify:admin-write:${actor.account}`, 60, MIN_MS);
      return rejectDapp(opts.db, opts.runtime, actor, request.params.dappId, request.body);
    },
  );

  typed.post(
    "/v1/admin/notify/dapps/:dappId/suspend",
    {
      preHandler: requireAdmin,
      schema: {
        params: DappIdParamsSchema,
        body: AdminDappActionRequestSchema,
        response: { 200: DappSchema, 401: ErrorBodySchema, 404: ErrorBodySchema, 409: ErrorBodySchema },
      },
    },
    async (request) => {
      const actor = { account: request.device!.account, deviceId: request.device!.deviceId };
      await hitNotifyQuota(opts.db, `notify:admin-write:${actor.account}`, 60, MIN_MS);
      return suspendDapp(opts.db, opts.runtime, actor, request.params.dappId, request.body);
    },
  );
};
