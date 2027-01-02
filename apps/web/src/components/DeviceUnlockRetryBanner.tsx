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

function displayTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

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
  const [choicesError, setChoicesError] = useState(false);
  const [choicesRevision, setChoicesRevision] = useState(0);
  const inFlight = useRef(false);

  useEffect(() => {
    setChoices([]);
    setPreviousDeviceId("");
    setChoicesError(false);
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
        if (!cancelled) setChoicesError(true);
      })
      .finally(() => {
        if (!cancelled) setLoadingChoices(false);
      });
    return () => {
      cancelled = true;
    };
  }, [confirmAccount, failed, runtime, session, choicesRevision]);

  if (!session || !failed) return null;

  const confirming = confirmAccount === session.accountId;

  const retry = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setResetError(null);
    try {
      await runtime.chat.ensureReady(session, { interactiveDeviceLink: false });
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
    if (
      inFlight.current ||
      !confirming ||
      !runtime.chat.resetDevice ||
      loadingChoices ||
      choicesError ||
      (choices.length > 0 && !previousDeviceId)
    ) return;
    inFlight.current = true;
    setBusy(true);
    setResetError(null);
    const isCurrent = () => useSession.getState().session?.accountId === session.accountId;
    try {
      await runtime.chat.resetDevice(session, {
        confirmed: true,
        isCurrent,
        ...(choices.length > 0 && previousDeviceId
          ? { previousDeviceId: previousDeviceId === "none" ? null : previousDeviceId }
          : {}),
      });
      if (!isCurrent()) return;
      await runtime.chat.openSelf?.();
    } catch (cause) {
      if (isCurrent()) {
        setResetError({
          accountId: session.accountId,
          message: cause instanceof Error ? cause.message : "Couldn't reset this device. Try again.",
        });
        if (cause instanceof Error && /Choose the previous device|selected previous device/.test(cause.message)) {
          setChoicesRevision((value) => value + 1);
        }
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
          {choicesError ? (
            <p>
              Couldn't load your account's devices.{" "}
              <button type="button" disabled={busy} onClick={() => setChoicesRevision((value) => value + 1)}>
                Try loading devices again
              </button>
            </p>
          ) : null}
          {choices.length > 0 ? (
            <fieldset disabled={busy}>
              <legend>
                Gram couldn't tell which previous device belongs to this browser. Choose which
                device this browser was. The device you choose will be revoked.
              </legend>
              {choices.map((choice) => (
                <label key={choice.deviceId} style={{ display: "block" }}>
                  <input
                    type="radio"
                    name="previous-device"
                    value={choice.deviceId}
                    checked={previousDeviceId === choice.deviceId}
                    onChange={() => setPreviousDeviceId(choice.deviceId)}
                  />{" "}
                  {[
                    (choice.label || "Unlabeled device") + " (" + choice.deviceId + ")",
                    choice.sameInstallation ? "Same installation as this browser" : null,
                    choice.inboxTopic ? "Inbox " + choice.inboxTopic : null,
                    choice.linkedAt ? "Linked " + displayTime(choice.linkedAt) : null,
                    choice.lastSeen ? "Last seen " + displayTime(choice.lastSeen) : null,
                  ]
                    .filter(Boolean)
                    .join(" — ")}
                </label>
              ))}
              <label style={{ display: "block" }}>
                <input
                  type="radio"
                  name="previous-device"
                  value="none"
                  checked={previousDeviceId === "none"}
                  onChange={() => setPreviousDeviceId("none")}
                />{" "}
                None / register a new device without revoking
              </label>
            </fieldset>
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
              disabled={busy || loadingChoices || choicesError || (choices.length > 0 && !previousDeviceId)}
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
