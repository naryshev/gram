import { useEffect, useState } from "react";
import {
  HistoryBackupSignError,
  createWalletGesture,
  openHashPackApp,
} from "../adapters/wallet-connect.js";
import { abandonHistoryBackupConfirm } from "../lib/history-backup/client.js";
import { GramIcon } from "./GramIcons.js";
import { useRuntime } from "./RuntimeProvider.js";
import { useSession } from "../state/session.js";

export function HistoryBackupSettings() {
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const mergeThread = useSession((state) => state.mergeThread);
  const [enabled, setEnabled] = useState(true);
  const [lastBackupAt, setLastBackupAt] = useState<string | null>(null);
  const [generation, setGeneration] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmOff, setConfirmOff] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [needsConfirm, setNeedsConfirm] = useState(false);
  const [needsWalletRestore, setNeedsWalletRestore] = useState(false);

  useEffect(() => {
    if (!session || !runtime.chat.historyBackupStatus) return;
    void runtime.chat.historyBackupStatus().then((next) => {
      setEnabled(next.enabled);
      setLastBackupAt(next.lastBackupAt);
      setGeneration(next.generation ?? 1);
    }).catch(() => undefined);
    return () => {
      abandonHistoryBackupConfirm();
    };
  }, [runtime.chat, session]);

  if (!session) return null;

  return (
    <section className="ios-group-wrap" id="chat-backup">
      <h2 className="ios-group-title">Chat backup</h2>
      <div className="ios-group">
        <div className="ios-row ios-row-static">
          <span className="ios-row-icon ios-tone-blue" aria-hidden="true">
            <GramIcon name="storage" size={18} />
          </span>
          <span className="ios-row-text">
            <span className="ios-row-label">Chat backup</span>
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label="Chat backup"
            className={"ios-toggle" + (enabled ? " is-on" : "")}
            disabled={busy}
            onClick={() => {
              if (enabled) {
                setConfirmOff(true);
                return;
              }
              const gesture = createWalletGesture(session.accountId, "history-backup");
              if (!lastBackupAt) openHashPackApp(session.accountId);
              setBusy(true);
              setError("");
              void runtime.chat
                .setHistoryBackupEnabled?.(true, false, gesture)
                .then((result) => {
                  if (result?.recoveryCode) setRecoveryCode(result.recoveryCode);
                  if (result?.needsConfirm) setNeedsConfirm(true);
                  return runtime.chat.historyBackupStatus?.();
                })
                .then((next) => {
                  if (!next) return;
                  setEnabled(next.enabled);
                  setLastBackupAt(next.lastBackupAt);
                  setGeneration(next.generation ?? 1);
                })
                .catch((cause: unknown) => {
                  const message = cause instanceof Error ? cause.message : "Could not turn backup on.";
                  setError(
                    cause instanceof HistoryBackupSignError || /tap again|user tap|gesture/i.test(message)
                      ? "tap again"
                      : message,
                  );
                })
                .finally(() => setBusy(false));
            }}
          >
            <span className="ios-toggle-knob" aria-hidden="true" />
          </button>
        </div>
        <div className="ios-row ios-row-static">
          <span className="ios-row-icon ios-tone-blue" aria-hidden="true">
            <GramIcon name="storage" size={18} />
          </span>
          <span className="ios-row-text">
            <span className="ios-row-label">Last backup</span>
            <span className="ios-row-detail">
              {lastBackupAt ? new Date(lastBackupAt).toLocaleString() : "Not backed up yet"}
            </span>
          </span>
        </div>
        <button
          type="button"
          className="ios-row ios-row-button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setError("");
            void runtime.chat
              .restoreHistoryBackup?.()
              .then((history) => {
                for (const [threadKey, rows] of Object.entries(history)) {
                  if (rows.length > 0) mergeThread(threadKey, rows);
                }
                setNeedsWalletRestore(false);
                setStatus("History restored from backup.");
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
          <span className="ios-row-icon ios-tone-blue" aria-hidden="true">
            <GramIcon name="storage" size={18} />
          </span>
          <span className="ios-row-text">
            <span className="ios-row-label">Restore history</span>
            <span className="ios-row-detail">
              Generation {generation}. Last backup {lastBackupAt ? new Date(lastBackupAt).toLocaleString() : "none"}.
            </span>
          </span>
        </button>
      </div>
      {needsWalletRestore ? (
        <div className="ios-group" style={{ marginTop: 12 }}>
          <p className="ios-group-footer">No other device is available. Tap to restore with one wallet signature.</p>
          <button
            type="button"
            className="ios-row ios-row-button"
            disabled={busy}
            onClick={() => {
              const gesture = createWalletGesture(session.accountId, "history-backup");
              openHashPackApp(session.accountId);
              setBusy(true);
              setError("");
              void runtime.chat
                .restoreHistoryBackup?.(gesture)
                .then((history) => {
                  for (const [threadKey, rows] of Object.entries(history)) {
                    if (rows.length > 0) mergeThread(threadKey, rows);
                  }
                  setNeedsWalletRestore(false);
                  setStatus("History restored from backup.");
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
            <span className="ios-row-icon ios-tone-blue" aria-hidden="true">
              <GramIcon name="storage" size={18} />
            </span>
            <span className="ios-row-label">Restore with wallet</span>
          </button>
        </div>
      ) : null}
      {needsConfirm ? (
        <div className="ios-group" style={{ marginTop: 12 }}>
          <p className="ios-group-footer">Tap again to confirm. HashPack needs a second approval.</p>
          <button
            type="button"
            className="ios-row ios-row-button"
            onClick={() => {
              const gesture = createWalletGesture(session.accountId, "history-backup");
              openHashPackApp(session.accountId);
              setBusy(true);
              void runtime.chat
                .confirmHistoryBackupEnable?.(gesture)
                .then((result) => {
                  if (result?.recoveryCode) setRecoveryCode(result.recoveryCode);
                  setNeedsConfirm(false);
                })
                .catch((cause: unknown) => {
                  const message = cause instanceof Error ? cause.message : "Could not confirm backup.";
                  setError(
                    cause instanceof HistoryBackupSignError || /tap again|user tap|gesture/i.test(message)
                      ? "tap again"
                      : message,
                  );
                })
                .finally(() => setBusy(false));
            }}
          >
            <span className="ios-row-icon ios-tone-blue" aria-hidden="true">
              <GramIcon name="storage" size={18} />
            </span>
            <span className="ios-row-label">Tap again to confirm</span>
          </button>
          <button
            type="button"
            className="ios-row ios-row-button"
            onClick={() => {
              void runtime.chat.cancelHistoryBackupConfirm?.().then((result) => {
                setRecoveryCode(result.recoveryCode);
                setNeedsConfirm(false);
              });
            }}
          >
            <span className="ios-row-icon ios-tone-blue" aria-hidden="true">
              <GramIcon name="storage" size={18} />
            </span>
            <span className="ios-row-label">Cancel confirmation</span>
          </button>
        </div>
      ) : null}
      {confirmOff ? (
        <div className="ios-group" style={{ marginTop: 12 }}>
          <p className="ios-group-footer">Turn off chat backup? You can keep or delete the server copy.</p>
          <button
            type="button"
            className="ios-row ios-row-button"
            onClick={() => {
              void runtime.chat.setHistoryBackupEnabled?.(false, false).then(() => setEnabled(false));
              setConfirmOff(false);
            }}
          >
            <span className="ios-row-icon ios-tone-blue" aria-hidden="true">
              <GramIcon name="storage" size={18} />
            </span>
            <span className="ios-row-label">Turn off and keep server copy</span>
          </button>
          <button
            type="button"
            className="ios-row ios-row-button ios-row-danger"
            onClick={() => {
              void runtime.chat.setHistoryBackupEnabled?.(false, true).then(() => setEnabled(false));
              setConfirmOff(false);
            }}
          >
            <span className="ios-row-icon ios-tone-red" aria-hidden="true">
              <GramIcon name="delete" size={18} />
            </span>
            <span className="ios-row-label">Turn off and delete server copy</span>
          </button>
        </div>
      ) : null}
      <p className="ios-group-footer">
        Gram stores encrypted chat history. The backup key is random. The server cannot read it.
        Turning backup off stops new uploads. A recovery code, if shown, is the only copy.
      </p>
      {recoveryCode ? (
        <p className="ios-group-footer" role="status">
          Recovery code, shown once: {recoveryCode}. Store it offline. Gram cannot show it again.
        </p>
      ) : null}
      {status ? <p className="ios-group-footer" role="status">{status}</p> : null}
      {error ? (
        <p className="hint err" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
