import { and, eq, inArray } from "drizzle-orm";
import { ErrorCode, type NotifyDeviceKey, type NotifyRecipientLookupResponse } from "@gram/api-client";
import type { Database } from "../db/client.js";
import {
  devices,
  notifyDeliveries,
  notifyDeviceKeys,
  notifySubscriptions,
} from "../db/schema.js";
import { directoryForAccount } from "../directory/service.js";
import { HttpError } from "../errors.js";
import type { ApiRuntime } from "../runtime.js";
import type { AuthenticatedDapp } from "./auth-service.js";
import { verifyNotifyDeviceKeySignature } from "./crypto.js";
import { notFoundError } from "./registry-service.js";

export async function putDeviceNotifyKey(
  db: Database,
  caller: { account: string; deviceId: string; devicePk: string },
  input: { publicKey: string; signature: string },
  now = new Date(),
): Promise<NotifyDeviceKey> {
  const activeDev = await db
    .select({ devicePk: devices.devicePk })
    .from(devices)
    .where(
      and(
        eq(devices.account, caller.account),
        eq(devices.deviceId, caller.deviceId),
        eq(devices.status, "active"),
      ),
    )
    .limit(1);
  if (!activeDev[0]) {
    throw new HttpError(401, ErrorCode.DEVICE_NOT_ACTIVE, "device is not active");
  }

  if (
    !verifyNotifyDeviceKeySignature({
      deviceSigningKeyB64: activeDev[0].devicePk,
      account: caller.account,
      deviceId: caller.deviceId,
      x25519PublicKeyB64: input.publicKey,
      signatureB64: input.signature,
    })
  ) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "invalid notify device key or signature");
  }

  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    const existing = await txDb
      .select()
      .from(notifyDeviceKeys)
      .where(
        and(
          eq(notifyDeviceKeys.account, caller.account),
          eq(notifyDeviceKeys.deviceId, caller.deviceId),
        ),
      )
      .limit(1);

    if (existing[0] && existing[0].publicKey === input.publicKey) {
      if (existing[0].signature !== input.signature) {
        await txDb
          .update(notifyDeviceKeys)
          .set({ signature: input.signature, updatedAt: now })
          .where(
            and(
              eq(notifyDeviceKeys.account, caller.account),
              eq(notifyDeviceKeys.deviceId, caller.deviceId),
            ),
          );
      }
      return {
        account: caller.account,
        deviceId: caller.deviceId,
        publicKey: input.publicKey,
        signature: input.signature,
      };
    }

    // Replacing key deletes old ciphertexts for this device in the same tx (B16)
    if (existing[0]) {
      await txDb
        .delete(notifyDeliveries)
        .where(
          and(
            eq(notifyDeliveries.recipientAccount, caller.account),
            eq(notifyDeliveries.deviceId, caller.deviceId),
          ),
        );
    }

    await txDb
      .insert(notifyDeviceKeys)
      .values({
        account: caller.account,
        deviceId: caller.deviceId,
        publicKey: input.publicKey,
        signature: input.signature,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [notifyDeviceKeys.account, notifyDeviceKeys.deviceId],
        set: {
          publicKey: input.publicKey,
          signature: input.signature,
          updatedAt: now,
        },
      });

    return {
      account: caller.account,
      deviceId: caller.deviceId,
      publicKey: input.publicKey,
      signature: input.signature,
    };
  });
}

export async function getDeviceNotifyKey(
  db: Database,
  caller: { account: string; deviceId: string },
): Promise<NotifyDeviceKey> {
  const rows = await db
    .select()
    .from(notifyDeviceKeys)
    .where(
      and(
        eq(notifyDeviceKeys.account, caller.account),
        eq(notifyDeviceKeys.deviceId, caller.deviceId),
      ),
    )
    .limit(1);
  if (!rows[0]) throw notFoundError();
  return {
    account: rows[0].account,
    deviceId: rows[0].deviceId,
    publicKey: rows[0].publicKey,
    signature: rows[0].signature,
  };
}

export async function hasUnsubscribeTombstone(
  db: Database,
  recipientAccount: string,
  dapp: { dappId: string; ownerAccount: string },
): Promise<boolean> {
  const rows = await db
    .select({ dappId: notifySubscriptions.dappId, state: notifySubscriptions.state })
    .from(notifySubscriptions)
    .where(
      and(
        eq(notifySubscriptions.recipientAccount, recipientAccount),
        eq(notifySubscriptions.dappOwnerAccount, dapp.ownerAccount),
      ),
    );
  // Explicit allow/mute on this specific dappId overrides an older owner-account tombstone
  const exact = rows.find((r) => r.dappId === dapp.dappId);
  if (exact) return exact.state === "unsubscribed";
  return rows.some((r) => r.state === "unsubscribed");
}

export async function lookupRecipientDevices(
  db: Database,
  runtime: ApiRuntime,
  dapp: AuthenticatedDapp,
  recipientAccount: string,
): Promise<NotifyRecipientLookupResponse> {
  // Identical 404 if unsubscribed OR unknown / no eligible devices (B12, B24)
  if (await hasUnsubscribeTombstone(db, recipientAccount, dapp)) {
    throw notFoundError();
  }

  const activeDevices = await db
    .select({ deviceId: devices.deviceId })
    .from(devices)
    .where(and(eq(devices.account, recipientAccount), eq(devices.status, "active")));
  if (activeDevices.length === 0) throw notFoundError();

  const activeIds = activeDevices.map((d) => d.deviceId);
  const keyRows = await db
    .select()
    .from(notifyDeviceKeys)
    .where(
      and(
        eq(notifyDeviceKeys.account, recipientAccount),
        inArray(notifyDeviceKeys.deviceId, activeIds),
      ),
    );
  if (keyRows.length === 0) throw notFoundError();

  const dir = await directoryForAccount(db, runtime, recipientAccount, undefined);
  // Strip deviceLabel from directory response (B16)
  const sanitizedDir = {
    devices: dir.devices.map(({ deviceLabel: _ignored, ...rest }) => rest),
    inboxTopics: dir.inboxTopics,
  };

  return {
    account: recipientAccount,
    devices: keyRows.map((row) => ({
      account: row.account,
      deviceId: row.deviceId,
      publicKey: row.publicKey,
      signature: row.signature,
    })),
    directory: sanitizedDir,
  };
}
