import { runAfterFramedConfirmation } from "./FramedConfirm.js";
import { useRef, useState } from "react";
import { openHashPackApp } from "../adapters/wallet-connect.js";
import { assertMainnetSession } from "../adapters/chain-wallet.js";
import { useRuntime } from "./RuntimeProvider.js";
import { useSession } from "../state/session.js";

export const WALLET_NOT_RESPONDING_COPY = "Wallet not responding, reopen HashPack";

export function WalletNotRespondingPanel({
  onRetry,
}: {
  onRetry: () => Promise<void> | void;
}) {
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const setSession = useSession((state) => state.setSession);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);

  async function reconnect() {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      if (session) openHashPackApp(session.accountId);
      const next = runtime.connector.reconnect
        ? assertMainnetSession(await runtime.connector.reconnect())
        : assertMainnetSession(await runtime.connector.connect());
      setSession(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not reconnect your wallet.");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="wallet-not-responding" role="alert" data-testid="wallet-not-responding">
      <p>{WALLET_NOT_RESPONDING_COPY}</p>
      <p className="note">HashPack is not acknowledging this WalletConnect session. Reopen the wallet or pair again, then retry.</p>
      <div className="pay-actions">
        <button className="btn" type="button" disabled={busy} onClick={() => session && openHashPackApp(session.accountId)}>
          Open HashPack
        </button>
        <button className="ghost" type="button" disabled={busy} onClick={() => runAfterFramedConfirmation("Reconnect your wallet?", () => void reconnect())}>
          Reconnect wallet
        </button>
        <button className="ghost" type="button" disabled={busy} onClick={() => void onRetry()}>
          Retry
        </button>
      </div>
      {error ? (
        <p className="hint err" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
