import { encodeBase64Url } from "@gram/protocol";
import { parseAccountId } from "../lib/account.js";
import type { BrowserFakeLedger } from "../lib/simulated-ledger.js";
import type { WalletConnector, WalletSession } from "./interfaces.js";
import type { HederaWalletSession } from "./hedera-session.js";

export const SIMULATED_WALLET_NAME = "Simulated local";
export const SIMULATED_PRESET_ACCOUNTS = ["0.0.1001", "0.0.1002", "0.0.1003"] as const;
export const SIMULATED_SESSION_KEY = "gram-sim-session";
export const SIMULATED_KEYS_KEY = "gram-sim-wallet-keys";

export interface SimulatedWalletConnector extends WalletConnector {
  connectAccount(rawAccountId: string): Promise<HederaWalletSession>;
}

export function isSimulatedSession(session: WalletSession | null | undefined): boolean {
  return session?.walletName === SIMULATED_WALLET_NAME;
}

export function clearSimulatedSession(): void {
  try {
    sessionStorage.removeItem(SIMULATED_SESSION_KEY);
  } catch {
    // sessionStorage can be unavailable in some environments.
  }
}

function readKeys(): Record<string, string> {
  try {
    const raw = localStorage.getItem(SIMULATED_KEYS_KEY);
    return raw ? (JSON.parse(raw) as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function writeKeys(keys: Record<string, string>): void {
  localStorage.setItem(SIMULATED_KEYS_KEY, JSON.stringify(keys));
}

function hederaPrefixed(text: string): Uint8Array {
  return new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
}

async function loadOrCreateKey(accountId: string) {
  await import("../polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const keys = readKeys();
  const existing = keys[accountId];
  if (existing) return PrivateKey.fromStringED25519(existing);
  const created = PrivateKey.generateED25519();
  keys[accountId] = created.toStringRaw();
  writeKeys(keys);
  return created;
}

function sessionFor(
  accountId: string,
  ledger: BrowserFakeLedger,
  privateKey: { sign(message: Uint8Array): Uint8Array; publicKey: { toStringRaw(): string } },
): HederaWalletSession {
  return {
    accountId,
    network: "mainnet",
    walletName: SIMULATED_WALLET_NAME,
    async signMessage(ascii: string) {
      return { signatureMapB64url: encodeBase64Url(privateKey.sign(hederaPrefixed(ascii))) };
    },
    async executeTransaction(transactionBytes: Uint8Array) {
      return ledger.execute(accountId, transactionBytes);
    },
    async disconnect() {
      sessionStorage.removeItem(SIMULATED_SESSION_KEY);
    },
  };
}

export function createSimulatedWalletConnector(ledger: BrowserFakeLedger): SimulatedWalletConnector {
  async function connectAccount(rawAccountId: string): Promise<HederaWalletSession> {
    const parsed = parseAccountId(rawAccountId);
    if (!parsed.ok) throw new Error(parsed.message);
    await ledger.ensureReady();
    const key = await loadOrCreateKey(parsed.accountId);
    await ledger.registerAccount(parsed.accountId, key.publicKey.toStringRaw());
    sessionStorage.setItem(SIMULATED_SESSION_KEY, parsed.accountId);
    return sessionFor(parsed.accountId, ledger, key);
  }

  return {
    connectAccount,
    async connect() {
      throw new Error("Enter a native 0.0.x account ID to connect a simulated local wallet.");
    },
    async restore() {
      const stored = sessionStorage.getItem(SIMULATED_SESSION_KEY);
      if (!stored) return null;
      try {
        return await connectAccount(stored);
      } catch {
        return null;
      }
    },
  };
}
