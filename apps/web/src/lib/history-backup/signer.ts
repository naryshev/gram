/** Chain will implement this on wallet-connect.ts. Do not take a WalletConnect session here. */
export interface BackupSigner {
  signMessage(
    accountId: string,
    bytes: Uint8Array,
    options?: { signal?: AbortSignal },
  ): Promise<Uint8Array>;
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
