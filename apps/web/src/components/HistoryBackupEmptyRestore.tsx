import { useState } from "react";
import { openHashPackApp } from "../adapters/wallet-connect.js";
import { useRuntime } from "./RuntimeProvider.js";
import { useSession } from "../state/session.js";

/** Restore action beside the pre-link notice. Does not change the notice text or condition. */
export function HistoryBackupEmptyRestore({ threadKey }: { threadKey: string }) {
  const runtime = useRuntime();
  const mergeThread = useSession((state) => state.mergeThread);
  const session = useSession((state) => state.session);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [needsSecondTap, setNeedsSecondTap] = useState(false);

  if (!session || !runtime.chat.restoreHistoryBackup) return null;

  return (
    <div className="history-backup-empty" data-testid="restore-from-backup">
      <button
        type="button"
        className="btn"
        disabled={busy}
        onClick={() => {
          openHashPackApp(session.accountId);
          setBusy(true);
          setError("");
          void runtime.chat
            .restoreHistoryBackup?.()
            .then((history) => {
              const rows = history[threadKey] ?? [];
              if (rows.length > 0) mergeThread(threadKey, rows);
            })
            .catch((cause: unknown) => {
              const message = cause instanceof Error ? cause.message : "Could not restore chat history.";
              setError(message);
              if (/second|again|tap/i.test(message)) setNeedsSecondTap(true);
            })
            .finally(() => setBusy(false));
        }}
      >
        {busy ? "Restoring…" : needsSecondTap ? "Tap again to finish restore" : "Restore from backup"}
      </button>
      {error ? (
        <p className="hint err" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
