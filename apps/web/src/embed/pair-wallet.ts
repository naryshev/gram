import { MISSING_PROJECT_ID_NOTICE, reownProjectId } from "../lib/config.js";
import { parseAccountId } from "../lib/account.js";
import {
  embedParentOriginChanged,
  grantEmbedConsent,
  installEmbedIframeGuard,
  requestEmbedParentQuery,
  waitForEmbedParentAnswer,
} from "./iframe-guard.js";

export const GRAM_TOP_LEVEL_APP = "https://app.usegram.app/";
export const EMBED_PARENT_TIMEOUT_MS = 4_000;
export const EMBED_PAIR_TIMEOUT_MS = 120_000;

type ConnectorLike = {
  init(options?: { logger?: string }): Promise<void>;
  checkIframeConnect?: () => Promise<void>;
  extensions?: Array<{ id: string; available?: boolean; availableInIframe?: boolean }>;
  connectExtension?(extensionId: string): Promise<unknown>;
  signers: Array<{ getAccountId(): { toString(): string } }>;
  walletConnectClient?: unknown;
};

export type EmbedPairResult = { accountId: string };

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
  installEmbedIframeGuard();
  const [{ DAppConnector, HederaChainId, HederaJsonRpcMethod, HederaSessionEvent }, { LedgerId }] =
    await Promise.all([
      import("@hashgraph/hedera-wallet-connect"),
      import("@hiero-ledger/sdk"),
    ]);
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
  let extension = connector.extensions?.find((item) => item.availableInIframe && item.available !== false);
  while (!extension && Date.now() < deadline) {
    // Discovery is async. Ask again in case the first reply arrived before the
    // library listener was installed, or the parent answers only once per query.
    requestEmbedParentQuery();
    await new Promise((resolve) => setTimeout(resolve, 100));
    extension = connector.extensions?.find((item) => item.availableInIframe && item.available !== false);
  }
  if (!extension) {
    throw new Error("The embedding app did not answer as a HashPack wallet. Close this page and try again.");
  }
  return extension.id;
}

/**
 * Pair HashPack from the embed page. Call only after the user clicks Connect.
 * Does not load Gram's signed-in session, chats, or account state.
 */
export async function pairEmbedWallet(
  options: { projectId?: string | null; timeoutMs?: number } = {},
): Promise<EmbedPairResult> {
  grantEmbedConsent();
  installEmbedIframeGuard();
  const projectId = options.projectId === undefined ? reownProjectId() : options.projectId;
  if (!projectId) throw new Error(MISSING_PROJECT_ID_NOTICE);

  // Construct the connector before waiting. findExtensions listens immediately,
  // and a parent that answers only once would otherwise be missed.
  const connector = await loadConnector(projectId);
  if (embedParentOriginChanged()) {
    throw new Error("The embedding app changed during pairing. Reload and try again.");
  }
  const answered = await waitForEmbedParentAnswer(EMBED_PARENT_TIMEOUT_MS);
  if (embedParentOriginChanged()) {
    throw new Error("The embedding app changed during pairing. Reload and try again.");
  }
  if (!answered) {
    throw new Error("The embedding app did not answer as a HashPack wallet. Close this page and try again.");
  }
  const existing = currentAccount(connector);
  if (existing) return { accountId: existing };

  if (!connector.connectExtension) {
    throw new Error("This wallet library cannot connect inside the HashPack browser.");
  }
  const extensionId = await waitForIframeExtension(connector);
  const timeoutMs = options.timeoutMs ?? EMBED_PAIR_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      connector.connectExtension(extensionId),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("Wallet connection timed out. Approve the request in HashPack and try again."));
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
  return { accountId };
}

/** Open the top-level Gram app. HashPack's iframe protocol has no handoff message. */
export function openGramTopLevel(win: Window = window): boolean {
  try {
    const opened = win.open(GRAM_TOP_LEVEL_APP, "_blank", "noopener,noreferrer");
    return Boolean(opened);
  } catch {
    return false;
  }
}
