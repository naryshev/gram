import { useRef, useState, useSyncExternalStore } from "react";
import { useSession } from "../state/session.js";
import { useRuntime } from "./RuntimeProvider.js";
import { isDeviceLoadFailed, subscribeDeviceLoadStatus } from "../lib/device-load-status.js";

export function DeviceUnlockRetryBanner() {
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const accountId = session?.accountId ?? "";
  const failed = useSyncExternalStore(
    subscribeDeviceLoadStatus,
    () => accountId !== "" && isDeviceLoadFailed(accountId),
    () => false,
  );
  const [busy, setBusy] = useState(false);
  const [confirmAccount, setConfirmAccount] = useState<string | null>(null);
  const [resetError, setResetError] = useState<{ accountId: string; message: string } | null>(null);
  const inFlight = useRef(false);

  if (!session || !failed) return null;

  const confirming = confirmAccount === session.accountId;

  const retry = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setResetError(null);
    try {
      await runtime.chat.ensureReady(session);
      if (useSession.getState().session?.accountId !== session.accountId) return;
      await runtime.chat.openSelf?.();
    } catch {
      // The banner stays visible while the stored device keys still cannot be unlocked.
      // Other startup errors are handled by the existing connection UI.
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const reset = async () => {
    if (inFlight.current || !confirming || !runtime.chat.resetDevice) return;
    inFlight.current = true;
    setBusy(true);
    setResetError(null);
    const isCurrent = () => useSession.getState().session?.accountId === session.accountId;
    try {
      await runtime.chat.resetDevice(session, { confirmed: true, isCurrent });
      if (!isCurrent()) return;
      await runtime.chat.openSelf?.();
    } catch (cause) {
      if (isCurrent()) {
        setResetError({
          accountId: session.accountId,
          message: cause instanceof Error ? cause.message : "Couldn't reset this device. Try again.",
        });
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  return (
    <div
      className={confirming ? "device-link-retry device-reset-confirm" : "device-link-retry device-unlock-retry"}
      role="alert"
      data-testid="device-unlock-retry"
    >
      <span className="device-link-retry-text">Couldn't unlock this device's keys. Try again.</span>
      {confirming ? (
        <div>
          <p>
            Resetting this device will replace its keys. This device will lose access to past
            encrypted messages, and you'll need to link it again. Your wallet will ask you to sign
            to confirm.
          </p>
          {resetError?.accountId === session.accountId ? <p>{resetError.message}</p> : null}
        </div>
      ) : resetError?.accountId === session.accountId ? (
        <span>{resetError.message}</span>
      ) : null}
      <div className="device-link-retry-actions">
        {confirming ? (
          <>
            <button
              type="button"
              className="device-link-retry-secondary"
              disabled={busy}
              onClick={() => {
                setConfirmAccount(null);
                setResetError(null);
              }}
            >
              Cancel
            </button>
            <button type="button" disabled={busy} onClick={() => void reset()}>
              {busy ? "Waiting for wallet…" : "Sign and reset"}
            </button>
          </>
        ) : (
          <>
            {runtime.chat.resetDevice ? (
              <button
                type="button"
                className="device-link-retry-secondary"
                disabled={busy}
                onClick={() => setConfirmAccount(session.accountId)}
              >
                Reset this device
              </button>
            ) : null}
            <button type="button" disabled={busy} onClick={() => void retry()}>
              Try again
            </button>
          </>
        )}
      </div>
    </div>
  );
}
