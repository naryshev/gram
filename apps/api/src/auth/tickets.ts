import { and, eq, gt, isNull } from "drizzle-orm";
import { ErrorCode } from "@gram/api-client";
import type { Database } from "../db/client.js";
import { wsTickets } from "../db/schema.js";
import { HttpError } from "../errors.js";
import { hashToken, randomNonce } from "./crypto.js";
import { requireActiveDevice } from "./service.js";

const TICKET_TTL_MS = 60_000;

export async function issueWsTicket(
  db: Database,
  claims: { account: string; deviceId: string; devicePk: string },
) {
  const ticket = randomNonce();
  const expiresAt = new Date(Date.now() + TICKET_TTL_MS);
  await db.insert(wsTickets).values({
    ticketHash: hashToken(ticket),
    account: claims.account,
    deviceId: claims.deviceId,
    devicePk: claims.devicePk,
    expiresAt,
  });
  return { ticket, expires: expiresAt.toISOString() };
}

export async function consumeWsTicket(db: Database, ticket: string) {
  const consumed = await db
    .update(wsTickets)
    .set({ consumedAt: new Date() })
    .where(
      and(
        eq(wsTickets.ticketHash, hashToken(ticket)),
        isNull(wsTickets.consumedAt),
        gt(wsTickets.expiresAt, new Date()),
      ),
    )
    .returning();
  const row = consumed[0];
  if (!row) {
    throw new HttpError(401, ErrorCode.UNAUTHORIZED, "websocket ticket is invalid");
  }
  await requireActiveDevice(db, row.account, row.devicePk);
  return { account: row.account, deviceId: row.deviceId, devicePk: row.devicePk };
}
