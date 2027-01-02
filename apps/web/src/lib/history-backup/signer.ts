import {
  assertHistoryBackupUnlockText,
  buildHistoryBackupUnlockText,
} from "@gram/crypto";
import * as walletConnect from "../../adapters/wallet-connect.js";

export const HISTORY_BACKUP_GESTURE_PURPOSE = "history-backup";
export const HISTORY_BACKUP_GESTURE_TTL_MS = 5000;

/** Opaque single-use token. Chain's createWalletGesture returns this shape. */
export type WalletGesture = {
  readonly createdAt: number;
};

/** @deprecated Use WalletGesture. */
export type BackupGesture = WalletGesture;

type GestureRecord = {
  accountId: string;
  purpose: string;
  createdAt: number;
};

const records = new WeakMap<WalletGesture, GestureRecord>();

export class HistoryBackupSignError extends Error {
  readonly code = "history_backup_sign_rejected";
  constructor(message = "History-backup signing was rejected.") {
    super(message);
    this.name = "HistoryBackupSignError";
  }
}

function userActivationActive(): boolean {
  const activation = (navigator as Navigator & { userActivation?: { isActive?: boolean } }).userActivation;
  return activation?.isActive === true;
}

/**
 * Create a gesture token synchronously inside a tap handler.
 * Prefer Chain's createWalletGesture when #107 has landed.
 * The fallback is bound to the account and purpose, requires an active user
 * gesture, and expires after 5 seconds.
 */
export function createWalletGesture(
  accountId: string,
  purpose: string = HISTORY_BACKUP_GESTURE_PURPOSE,
): WalletGesture {
  if (!userActivationActive()) {
    throw new HistoryBackupSignError("tap again");
  }
  const exported = walletConnect as typeof walletConnect & {
    createWalletGesture?: () => WalletGesture;
  };
  const gesture =
    typeof exported.createWalletGesture === "function"
      ? exported.createWalletGesture()
      : Object.freeze({ createdAt: Date.now() });
  records.set(gesture, { accountId, purpose, createdAt: gesture.createdAt });
  return gesture;
}

export function consumeBackupGesture(
  gesture: WalletGesture,
  accountId: string,
  purpose: string = HISTORY_BACKUP_GESTURE_PURPOSE,
): void {
  const record = records.get(gesture);
  if (!record) {
    throw new HistoryBackupSignError("backup gesture is missing or already used");
  }
  records.delete(gesture);
  if (Date.now() - record.createdAt > HISTORY_BACKUP_GESTURE_TTL_MS) {
    throw new HistoryBackupSignError("tap again");
  }
  if (record.accountId !== accountId || record.purpose !== purpose) {
    throw new HistoryBackupSignError("backup gesture is bound to another account or purpose");
  }
}

export function gestureExpired(gesture: WalletGesture, now = Date.now()): boolean {
  const record = records.get(gesture);
  if (!record) return true;
  return now - record.createdAt > HISTORY_BACKUP_GESTURE_TTL_MS;
}

/**
 * Chain implements this. The adapter signs only the fixed history-backup text.
 * A gesture allows exactly one signature request.
 */
export interface BackupSigner {
  signHistoryBackupMessage(
    accountId: string,
    gesture: WalletGesture,
    text: string,
  ): Promise<Uint8Array>;
}

export function backupUnlockText(accountId: string, generation: number, keyId: string): string {
  const text = buildHistoryBackupUnlockText({ account: accountId, network: "mainnet", generation, keyId });
  assertHistoryBackupUnlockText(text, { account: accountId, network: "mainnet", generation, keyId });
  return text;
}

export interface HistoryBackupSignedIn {
  accountId: string;
  network: "mainnet";
  deviceId: string;
  isNewDevice: boolean;
}

type Listener = (event: HistoryBackupSignedIn) => void;

const listeners = new Set<Listener>();
let lastSignedIn: HistoryBackupSignedIn | null = null;

/**
 * Login calls this after sign-in or silent device-key auth.
 * It only notifies. It never opens a wallet prompt.
 */
export function onSignedIn(event: HistoryBackupSignedIn): void {
  lastSignedIn = event;
  for (const listener of listeners) listener(event);
}

export function subscribeHistoryBackupSignedIn(listener: Listener): () => void {
  listeners.add(listener);
  if (lastSignedIn) listener(lastSignedIn);
  return () => {
    listeners.delete(listener);
  };
}

export function resetHistoryBackupSignedInForTests(): void {
  listeners.clear();
  lastSignedIn = null;
}
