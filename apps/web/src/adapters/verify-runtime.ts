import { ed25519 } from "@noble/curves/ed25519.js";
import { encodeBase64Url } from "@gram/protocol";
import type { AppRuntime } from "./runtime.js";
import type { WalletConnector } from "./interfaces.js";
import type { HederaWalletSession } from "./hedera-session.js";
import { createChatService } from "../lib/chat-service.js";
import { gramApiUrl } from "../lib/config.js";
import { indexedDbKeyStore } from "../lib/keystore-idb.js";
import { createUnconfiguredBlobStore } from "./blob-store.js";
import type { MirrorAccount, MirrorClient } from "../lib/mirror.js";
import { formatTinybars } from "../lib/hbar.js";
import { parseAccountId } from "../lib/account.js";

export const VERIFY_WALLET_STORAGE_KEY = "gram-verify-wallet";

export interface VerifyWalletSeed {
  accountId: string;
  secretKeyHex: string;
}

/** True only in Vite DEV when the verification skill sets VITE_GRAM_VERIFY=1. */
export function isVerifyMode(): boolean {
  return Boolean(import.meta.env.DEV) && import.meta.env.VITE_GRAM_VERIFY === "1";
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function readVerifyWalletSeed(): VerifyWalletSeed | null {
  try {
    const raw = sessionStorage.getItem(VERIFY_WALLET_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<VerifyWalletSeed>;
    if (
      typeof parsed.accountId === "string" &&
      typeof parsed.secretKeyHex === "string" &&
      /^[0-9a-fA-F]{64}$/.test(parsed.secretKeyHex)
    ) {
      return { accountId: parsed.accountId, secretKeyHex: parsed.secretKeyHex.toLowerCase() };
    }
  } catch {
    return null;
  }
  return null;
}

function hederaPrefixed(text: string): Uint8Array {
  return new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
}

function createVerifySession(seed: VerifyWalletSeed): HederaWalletSession {
  const secretKey = hexToBytes(seed.secretKeyHex);
  return {
    accountId: seed.accountId,
    network: "mainnet",
    kind: "dev",
    walletName: "Gram verify fixture",
    async signMessage(ascii: string) {
      const signature = ed25519.sign(hederaPrefixed(ascii), secretKey);
      return { signatureMapB64url: encodeBase64Url(signature) };
    },
    async executeTransaction() {
      throw new Error("Gram verify fixture cannot sign HBAR transfers. HashPack is required for payments.");
    },
    async disconnect() {
      sessionStorage.removeItem(VERIFY_WALLET_STORAGE_KEY);
    },
  };
}

function createVerifyConnector(): WalletConnector {
  return {
    async connect() {
      const seed = readVerifyWalletSeed();
      if (!seed) {
        throw new Error("Gram verify fixture has no seeded wallet in sessionStorage.");
      }
      return createVerifySession(seed);
    },
    async restore() {
      const seed = readVerifyWalletSeed();
      return seed ? createVerifySession(seed) : null;
    },
  };
}

function createVerifyMirror(apiUrl: string): MirrorClient {
  const base = apiUrl.replace(/\/$/, "");
  return {
    async getAccount(accountId: string): Promise<MirrorAccount | null> {
      const parsed = parseAccountId(accountId);
      if (!parsed.ok) throw new Error(parsed.message);
      const response = await fetch(`${base}/v1/verify/accounts/${parsed.accountId}`);
      if (response.status === 404) return null;
      if (!response.ok) {
        throw new Error(`Verify account lookup failed (${response.status})`);
      }
      const body = (await response.json()) as {
        accountId: string;
        tinybars: string;
        keyType: "ED25519" | "ECDSA_SECP256K1" | "UNSUPPORTED";
        keyHex: string | null;
      };
      const tinybars = BigInt(body.tinybars);
      return {
        accountId: body.accountId,
        tinybars,
        hbar: formatTinybars(tinybars),
        keyType: body.keyType,
        keyHex: body.keyHex,
      };
    },
    async getMessages() {
      return [];
    },
    async getTransaction() {
      return null;
    },
  };
}

/**
 * Local verification runtime. Talks to the loopback Gram API and a seeded
 * in-browser wallet. Never selected unless isVerifyMode() is true.
 */
export function createVerifyRuntime(): AppRuntime {
  if (!isVerifyMode()) {
    throw new Error("createVerifyRuntime() is only available in Vite DEV with VITE_GRAM_VERIFY=1");
  }
  const apiUrl = gramApiUrl();
  if (!apiUrl) {
    throw new Error("VITE_GRAM_API_URL must point at the local verify API");
  }
  const mirror = createVerifyMirror(apiUrl);
  const blobs = createUnconfiguredBlobStore();
  return {
    projectId: "gram-verify",
    directoryTopic: null,
    blobEndpoint: null,
    apiUrl,
    connector: createVerifyConnector(),
    mirror,
    chat: createChatService(mirror, null, indexedDbKeyStore, blobs, { apiUrl }),
    blobs,
    profileProviders: [],
  };
}
