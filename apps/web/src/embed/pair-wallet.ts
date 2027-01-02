import { MISSING_PROJECT_ID_NOTICE, reownProjectId } from "../lib/config.js";
import { parseAccountId } from "../lib/account.js";
import {
  embedParentOriginChanged,
  grantEmbedConsent,
  installEmbedIframeGuard,
  markEmbedLibraryListening,
  pinnedEmbedParentOrigin,
  replayEmbedParentAnswer,
  revokeEmbedConsent,
  waitForEmbedParentAnswer,
} from "./iframe-guard.js";
import { displayedEmbeddingLabel, isHttpOrigin, isOpaqueOrigin } from "./parent-origin.js";
import { clearEmbedWalletConnectStorage, useEmbedWalletConnectStorage } from "./wc-storage.js";

export const GRAM_TOP_LEVEL_APP = "https://app.usegram.app/";
export const EMBED_PARENT_TIMEOUT_MS = 4_000;
export const EMBED_PAIR_TIMEOUT_MS = 120_000;

type ConnectorLike = {
  init(options?: { logger?: string }): Promise<void>;
  checkIframeConnect?: () => Promise<void>;
  extensions?: Array<{ id: string; available?: boolean; availableInIframe?: boolean }>;
  connectExtension?(extensionId: string): Promise<unknown>;
  disconnectAll?(): Promise<void>;
  signers: Array<{ getAccountId(): { toString(): string } }>;
  walletConnectClient?: unknown;
};

export type EmbedPairResult = { accountId: string; parentOrigin: string | null };

function parseSignerAccountId(raw: string): string {
  const value = raw.trim();
  const hip30 = /^hedera:([a-z0-9]+):(.+)$/.exec(value);
  const account = hip30 ? (hip30[2] ?? "") : value;
  if (hip30 && hip30[1] !== "mainnet") {
    throw new Error("Gram runs on Hedera mainnet. This wallet session is on another network.");
  }
  const parsed = parseAccountId(account);
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.accountId;
}

function currentAccount(connector: ConnectorLike): string | null {
  const signer = connector.signers?.[0];
  if (!signer) return null;
  return parseSignerAccountId(signer.getAccountId().toString());
}

async function loadConnector(projectId: string): Promise<ConnectorLike> {
  await import("../polyfills.js");
  useEmbedWalletConnectStorage();
  installEmbedIframeGuard();
  const [{ DAppConnector, HederaChainId, HederaJsonRpcMethod, HederaSessionEvent }, { LedgerId }] =
    await Promise.all([import("@hashgraph/hedera-wallet-connect"), import("@hiero-ledger/sdk")]);
  const origin =
    typeof window !== "undefined" && /^https?:\/\/[^/]+/.test(window.location.origin)
      ? window.location.origin
      : GRAM_TOP_LEVEL_APP.replace(/\/$/, "");
  const connector = new DAppConnector(
    {
      name: "Gram",
      description: "Wallet-to-wallet chat on Hedera mainnet",
      url: origin,
      icons: ["https://app.usegram.app/icon-512-v2.png"],
    },
    LedgerId.MAINNET,
    projectId,
    Object.values(HederaJsonRpcMethod),
    [HederaSessionEvent.ChainChanged, HederaSessionEvent.AccountsChanged],
    [HederaChainId.Mainnet],
  ) as unknown as ConnectorLike;
  // findExtensions registers the iframe listener in the constructor.
  markEmbedLibraryListening();
  // DAppConnector.init auto-connects when an iframe wallet answers. The embed
  // page pairs only after the consent click, so that init path is disabled.
  connector.checkIframeConnect = async () => undefined;
  await connector.init({ logger: "error" });
  if (!connector.walletConnectClient) {
    throw new Error("WalletConnect failed to initialize. Check your connection and try again.");
  }
  return connector;
}

async function waitForIframeExtension(connector: ConnectorLike): Promise<string> {
  const deadline = Date.now() + EMBED_PARENT_TIMEOUT_MS;
  let extension = connector.extensions?.find(
    (item) => item.availableInIframe && item.available !== false,
  );
  while (!extension && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    extension = connector.extensions?.find(
      (item) => item.availableInIframe && item.available !== false,
    );
  }
  if (!extension) {
    throw new Error("The embedding app did not answer. Close this page and try again.");
  }
  return extension.id;
}

/**
 * Pair from the embed page. Call only after the user confirms.
 * Uses a WalletConnect storage prefix the full app never reads.
 */
export async function pairEmbedWallet(
  options: {
    projectId?: string | null;
    timeoutMs?: number;
    expectedOriginLabel?: string;
    onParentPinned?: (origin: string) => void;
  } = {},
): Promise<EmbedPairResult> {
  grantEmbedConsent();
  installEmbedIframeGuard();
  useEmbedWalletConnectStorage();
  const projectId = options.projectId === undefined ? reownProjectId() : options.projectId;
  if (!projectId) {
    revokeEmbedConsent();
    throw new Error(MISSING_PROJECT_ID_NOTICE);
  }

  try {
    // Load the wallet library before the single discovery query so its listener
    // is registered when a parent answers only once.
    const connector = await loadConnector(projectId);
    replayEmbedParentAnswer();
    const answered = await waitForEmbedParentAnswer(EMBED_PARENT_TIMEOUT_MS);
    if (embedParentOriginChanged()) {
      throw new Error("The embedding app changed during pairing. Reload and try again.");
    }
    if (!answered) {
      throw new Error("The embedding app did not answer. Close this page and try again.");
    }
    const parentOrigin = pinnedEmbedParentOrigin();
    if (parentOrigin) options.onParentPinned?.(parentOrigin);
    const pinnedLabel =
      parentOrigin && !isOpaqueOrigin(parentOrigin) && isHttpOrigin(parentOrigin)
        ? displayedEmbeddingLabel(parentOrigin, parentOrigin)
        : (options.expectedOriginLabel ?? displayedEmbeddingLabel(parentOrigin, parentOrigin));
    if (
      options.expectedOriginLabel &&
      parentOrigin &&
      !isOpaqueOrigin(parentOrigin) &&
      pinnedLabel !== options.expectedOriginLabel
    ) {
      throw new Error(`The connecting app is ${pinnedLabel}. Confirm that origin before pairing.`);
    }

    if (embedParentOriginChanged()) {
      throw new Error("The embedding app changed during pairing. Reload and try again.");
    }
    // Never adopt a session the full app created. The embed namespace starts empty
    // unless this page already paired; still require a fresh iframe approval.
    if (!connector.connectExtension) {
      throw new Error("This wallet library cannot connect inside this browser.");
    }
    const extensionId = await waitForIframeExtension(connector);
    const timeoutMs = options.timeoutMs ?? EMBED_PAIR_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        connector.connectExtension(extensionId),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error("Wallet connection timed out. Approve the request and try again."));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (embedParentOriginChanged()) {
      throw new Error("The embedding app changed during pairing. Reload and try again.");
    }
    const accountId = currentAccount(connector);
    if (!accountId) throw new Error("WalletConnect did not return a Hedera account");
    return { accountId, parentOrigin: pinnedEmbedParentOrigin() };
  } catch (cause) {
    revokeEmbedConsent();
    throw cause;
  }
}

/** Drop the embed-only WalletConnect session so a later top-level visit cannot see it. */
export async function clearEmbedPairingState(): Promise<void> {
  revokeEmbedConsent();
  await clearEmbedWalletConnectStorage();
}
