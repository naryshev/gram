import { parseAccountId } from "../lib/account.js";
import { MISSING_PROJECT_ID_NOTICE, reownProjectId } from "../lib/config.js";
import { normalizeWalletSignature } from "../lib/signature.js";
import type { WalletConnector } from "./interfaces.js";
import type { HederaWalletSession } from "./hedera-session.js";

type ConnectorHandle = {
  openModal(): Promise<unknown>;
  disconnectAll(): Promise<void>;
  signers: Array<{
    getAccountId(): { toString(): string };
    signMessage?(params: { message: string }): Promise<{ signatureMap?: string } | string>;
  }>;
  signMessage(params: { signerAccountId: string; message: string }): Promise<{ signatureMap?: string } | string>;
  signAndExecuteTransaction(params: {
    signerAccountId: string;
    transactionList: string;
  }): Promise<{ transactionId?: string }>;
};

let connectorPromise: Promise<ConnectorHandle> | null = null;

async function loadConnector(projectId: string): Promise<ConnectorHandle> {
  if (!connectorPromise) {
    connectorPromise = (async () => {
      await import("../polyfills.js");
      const [{ DAppConnector, HederaChainId, HederaJsonRpcMethod, HederaSessionEvent }, { LedgerId }] =
        await Promise.all([
          import("@hashgraph/hedera-wallet-connect"),
          import("@hiero-ledger/sdk"),
        ]);
      const metadata = {
        name: "Gram",
        description: "Wallet-to-wallet chat on Hedera mainnet",
        url: typeof window === "undefined" ? "https://app.usegram.app" : window.location.origin,
        icons: ["https://app.usegram.app/favicon.ico"],
      };
      const connector = new DAppConnector(
        metadata,
        LedgerId.MAINNET,
        projectId,
        Object.values(HederaJsonRpcMethod),
        [HederaSessionEvent.ChainChanged, HederaSessionEvent.AccountsChanged],
        [HederaChainId.Mainnet],
      );
      await connector.init({ logger: "error" });
      return connector as unknown as ConnectorHandle;
    })();
  }
  return connectorPromise;
}

/** HIP-30 / §4.2: accept only `hedera:mainnet:0.0.x` or a bare mainnet `0.0.x`. */
export function parseSignerAccountId(raw: string): { ok: true; accountId: string } | { ok: false; message: string } {
  const value = raw.trim();
  const hip30 = /^hedera:([a-z0-9]+):(.+)$/.exec(value);
  if (hip30) {
    const network = hip30[1];
    const account = hip30[2] ?? "";
    if (network !== "mainnet") {
      return { ok: false, message: "Gram runs on Hedera mainnet. This wallet session is on another network." };
    }
    const parsed = parseAccountId(account);
    return parsed.ok ? { ok: true, accountId: parsed.accountId } : { ok: false, message: parsed.message };
  }
  const parsed = parseAccountId(value);
  return parsed.ok ? { ok: true, accountId: parsed.accountId } : { ok: false, message: parsed.message };
}

export function hip30SignerAccountId(accountId: string): string {
  return `hedera:mainnet:${accountId}`;
}

function sessionFromConnector(connector: ConnectorHandle, accountId: string): HederaWalletSession {
  const signerAccountId = hip30SignerAccountId(accountId);
  return {
    accountId,
    network: "mainnet",
    walletName: "Hedera wallet",
    async signMessage(ascii: string) {
      const result = await connector.signMessage({
        signerAccountId,
        message: ascii,
      });
      const native = typeof result === "string" ? result : (result.signatureMap ?? "");
      const signatureMapB64url = normalizeWalletSignature(native);
      if (!signatureMapB64url) throw new Error("Wallet returned a signature Gram could not normalize");
      return { signatureMapB64url };
    },
    async executeTransaction(transactionBytes: Uint8Array) {
      let binary = "";
      for (const byte of transactionBytes) binary += String.fromCharCode(byte);
      const result = await connector.signAndExecuteTransaction({
        signerAccountId,
        transactionList: btoa(binary),
      });
      if (!result.transactionId) throw new Error("Wallet did not return a transaction ID");
      return { transactionId: result.transactionId };
    },
    async disconnect() {
      await connector.disconnectAll();
    },
  };
}

export function createWalletConnectConnector(
  projectId: string | null = reownProjectId(),
): WalletConnector {
  return {
    async connect() {
      if (!projectId) throw new Error(MISSING_PROJECT_ID_NOTICE);
      const connector = await loadConnector(projectId);
      await connector.openModal();
      const signer = connector.signers[0];
      if (!signer) throw new Error("WalletConnect did not return a Hedera account");
      const parsed = parseSignerAccountId(signer.getAccountId().toString());
      if (!parsed.ok) throw new Error(parsed.message);
      return sessionFromConnector(connector, parsed.accountId);
    },
    async restore() {
      if (!projectId) return null;
      const connector = await loadConnector(projectId);
      const signer = connector.signers[0];
      if (!signer) return null;
      const parsed = parseSignerAccountId(signer.getAccountId().toString());
      if (!parsed.ok) return null;
      return sessionFromConnector(connector, parsed.accountId);
    },
  };
}
