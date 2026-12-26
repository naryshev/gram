import { encodeBase64Url } from "@gram/protocol";
import { parseAccountId } from "../lib/account.js";
import type { WalletProfile } from "../lib/profile.js";
import { normalizeWalletSignature } from "../lib/signature.js";
import type { ProfileAwareConnector, WalletSession } from "./interfaces.js";

export const DEMO_ACCOUNT_ID = "0.0.99120481";
export const DEMO_PEER_ACCOUNT_ID = "0.0.99347715";

const SESSION_KEY = "gram-demo-wallet";

export const DEMO_PROFILES: Record<string, WalletProfile> = {
  [DEMO_ACCOUNT_ID]: {
    accountId: DEMO_ACCOUNT_ID,
    displayName: "maya.hbar",
    avatarUrl: null,
    bio: "Sample HashPack customization",
    sourceWallet: "HashPack",
  },
  [DEMO_PEER_ACCOUNT_ID]: {
    accountId: DEMO_PEER_ACCOUNT_ID,
    displayName: "Theo",
    avatarUrl: null,
    bio: "Sample Kabila customization",
    sourceWallet: "Kabila",
  },
};

export interface DemoWalletOptions {
  accountId?: string;
  walletName?: string;
  /** When set, connect() returns this account so tests can prove 0x rejection. */
  forceAccountId?: string;
  profiles?: Record<string, WalletProfile | null>;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function sessionFromAccount(accountId: string, walletName: string): WalletSession {
  return {
    accountId,
    network: "mainnet",
    walletName,
    async signMessage(ascii: string) {
      if (!/^[\x20-\x7e\n]*$/.test(ascii)) {
        throw new Error("signMessage accepts ASCII text only");
      }
      const bytes = new TextEncoder().encode(`gram-demo-sig:${ascii}`);
      const signatureMapB64url = normalizeWalletSignature(bytesToBase64(bytes));
      if (!signatureMapB64url) {
        throw new Error("demo wallet failed to normalize its signature");
      }
      return { signatureMapB64url };
    },
    async disconnect() {
      try {
        sessionStorage.removeItem(SESSION_KEY);
      } catch {
        // Ignore storage failures in restricted environments.
      }
    },
  };
}

/**
 * Local stand-in for Eng's `TestWallet` (§11.3). Implements `WalletSession`
 * with a mainnet `0.0.x` account and `signMessage` that returns unpadded b64url.
 * Profile customizations are exposed through the additive `readProfile` hook.
 */
export function createDemoWalletConnector(options: DemoWalletOptions = {}): ProfileAwareConnector {
  const accountId = options.accountId ?? DEMO_ACCOUNT_ID;
  const walletName = options.walletName ?? "Demo wallet";
  const profiles = options.profiles ?? DEMO_PROFILES;

  return {
    async connect() {
      const raw = options.forceAccountId ?? accountId;
      const session = sessionFromAccount(raw, walletName);
      try {
        sessionStorage.setItem(
          SESSION_KEY,
          JSON.stringify({ accountId: session.accountId, walletName }),
        );
      } catch {
        // Session restore is best-effort in demo mode.
      }
      return session;
    },
    async restore() {
      try {
        const raw = sessionStorage.getItem(SESSION_KEY);
        if (!raw) return null;
        const stored = JSON.parse(raw) as { accountId?: string; walletName?: string };
        if (!stored.accountId) return null;
        return sessionFromAccount(stored.accountId, stored.walletName ?? walletName);
      } catch {
        return null;
      }
    },
    async readProfile(account) {
      const parsed = parseAccountId(account);
      if (!parsed.ok) return null;
      return profiles[parsed.accountId] ?? null;
    },
  };
}

/** Exported so tests can assert the adapter emits protocol b64url, not padded base64. */
export function demoSignatureAlphabetSample(): string {
  return encodeBase64Url(new Uint8Array([1, 2, 3, 4]));
}
