import { useEffect, useState } from "react";
import {
  HistoryBackupSignError,
  createWalletGesture,
  openHashPackApp,
} from "../adapters/wallet-connect.js";
import { useRuntime } from "./RuntimeProvider.js";
import { useSession } from "../state/session.js";

/** Restore action beside the pre-link notice. Does not change the notice text or condition. */
export function HistoryBackupEmptyRestore({ threadKey }: { threadKey: string }) {
  const runtime = useRuntime();
  const mergeThread = useSession((state) => state.mergeThread);
  const session = useSession((state) => state.session);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [needsWalletRestore, setNeedsWalletRestore] = useState(false);
  const [generation, setGeneration] = useState(1);
  const [lastBackupAt, setLastBackupAt] = useState<string | null>(null);

  useEffect(() => {
    void runtime.chat.historyBackupStatus?.().then((status) => {
      setGeneration(status.generation ?? 1);
      setLastBackupAt(status.lastBackupAt);
    }).catch(() => undefined);
  }, [runtime.chat]);

  if (!session || !runtime.chat.restoreHistoryBackup) return null;

  return (
    <div className="history-backup-empty" data-testid="restore-from-backup">
      <p className="hint">
        Generation {generation}. Last backup {lastBackupAt ? new Date(lastBackupAt).toLocaleString() : "none"}.
      </p>
      <button
        type="button"
        className="btn"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setError("");
          void runtime.chat
            .restoreHistoryBackup?.()
            .then((history) => {
              const rows = history[threadKey] ?? [];
              if (rows.length > 0) mergeThread(threadKey, rows);
              setNeedsWalletRestore(false);
            })
            .catch((cause: unknown) => {
              const message = cause instanceof Error ? cause.message : "Could not restore chat history.";
              if (/another linked device|tap again to restore/i.test(message)) {
                setNeedsWalletRestore(true);
                setError("");
                return;
              }
              setError(/tap again/i.test(message) ? "tap again" : message);
            })
            .finally(() => setBusy(false));
        }}
      >
        {busy ? "Restoring…" : "Restore from backup"}
      </button>
      {needsWalletRestore ? (
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => {
            const gesture = createWalletGesture(session.accountId, "history-backup");
            openHashPackApp(session.accountId);
            setBusy(true);
            setError("");
            void runtime.chat
              .restoreHistoryBackup?.(gesture)
              .then((history) => {
                const rows = history[threadKey] ?? [];
                if (rows.length > 0) mergeThread(threadKey, rows);
                setNeedsWalletRestore(false);
              })
              .catch((cause: unknown) => {
                const message = cause instanceof Error ? cause.message : "Could not restore chat history.";
                setError(
                  cause instanceof HistoryBackupSignError || /tap again|user tap|gesture/i.test(message)
                    ? "tap again"
                    : message,
                );
              })
              .finally(() => setBusy(false));
          }}
        >
          Restore with wallet
        </button>
      ) : null}
      {error ? (
        <p className="hint err" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
