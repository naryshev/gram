import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useSession } from "../state/session.js";
import { useRuntime } from "./RuntimeProvider.js";
import {
  getUnverifiedDeviceRevocation,
  isDeviceLoadFailed,
  subscribeDeviceLoadStatus,
} from "../lib/device-load-status.js";
import { UNVERIFIED_REVOCATION_MESSAGE, type DeviceResetChoice } from "../lib/chat-service.js";
import { DEVICE_LOAD_ERROR_MESSAGE } from "../lib/device-keys.js";

export function DeviceUnlockRetryBanner() {
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const accountId = session?.accountId ?? "";
  const failed = useSyncExternalStore(
    subscribeDeviceLoadStatus,
    () =>
      accountId !== "" &&
      (isDeviceLoadFailed(accountId) || getUnverifiedDeviceRevocation(accountId) !== null),
    () => false,
  );
  const revokedDevice = useSyncExternalStore(
    subscribeDeviceLoadStatus,
    () => (accountId !== "" ? getUnverifiedDeviceRevocation(accountId) : null),
    () => null,
  );
  const [busy, setBusy] = useState(false);
  const [confirmAccount, setConfirmAccount] = useState<string | null>(null);
  const [resetError, setResetError] = useState<{ accountId: string; message: string } | null>(null);
  const [choices, setChoices] = useState<DeviceResetChoice[]>([]);
  const [previousDeviceId, setPreviousDeviceId] = useState("");
  const [loadingChoices, setLoadingChoices] = useState(false);
  const inFlight = useRef(false);

  useEffect(() => {
    setChoices([]);
    setPreviousDeviceId("");
    if (!failed || !session || confirmAccount !== session.accountId || !runtime.chat.deviceResetChoices) {
      setLoadingChoices(false);
      return;
    }
    let cancelled = false;
    setLoadingChoices(true);
    void runtime.chat
      .deviceResetChoices(session)
      .then((rows) => {
        if (!cancelled) setChoices(rows);
      })
      .catch(() => {
        // The reset itself checks the previous device again and reports any error.
      })
      .finally(() => {
        if (!cancelled) setLoadingChoices(false);
      });
    return () => {
      cancelled = true;
    };
  }, [confirmAccount, failed, runtime, session]);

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
      await runtime.chat.resetDevice(session, {
        confirmed: true,
        isCurrent,
        ...(previousDeviceId ? { previousDeviceId } : {}),
      });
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
      className={
        confirming || revokedDevice
          ? "device-link-retry device-reset-confirm"
          : "device-link-retry device-unlock-retry"
      }
      role="alert"
      data-testid="device-unlock-retry"
    >
      <span className="device-link-retry-text">
        {revokedDevice ? UNVERIFIED_REVOCATION_MESSAGE : DEVICE_LOAD_ERROR_MESSAGE}
      </span>
      {confirming ? (
        <div>
          <p>
            Resetting this device will replace its keys and link it again. Past messages won't be
            readable on this device. You'll need to be re-added to your existing groups; this
            device won't rejoin them automatically. Your wallet will ask you to sign to confirm.
          </p>
          {choices.length > 0 ? (
            <label>
              Gram couldn't tell which previous device belongs to this browser. Choose the old
              device to revoke:
              <select
                aria-label="Previous device to revoke"
                value={previousDeviceId}
                disabled={busy}
                onChange={(event) => setPreviousDeviceId(event.target.value)}
              >
                <option value="">Choose a device</option>
                {choices.map((choice) => (
                  <option key={choice.deviceId} value={choice.deviceId}>
                    {choice.label ? choice.label + " (" + choice.deviceId + ")" : choice.deviceId}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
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
            <button
              type="button"
              disabled={busy || loadingChoices || (choices.length > 0 && !previousDeviceId)}
              onClick={() => void reset()}
            >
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
