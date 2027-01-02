import { runAfterFramedConfirmation } from "./FramedConfirm.js";
import { useEffect, useRef, useState } from "react";
import { useSession } from "../state/session.js";
import { isHederaWalletSession } from "../adapters/hedera-session.js";
import { assertMainnetSession, connectWallet } from "../adapters/chain-wallet.js";
import { createWalletGesture, openHashPackApp, walletSessionIsLive } from "../adapters/wallet-connect.js";
import { useRuntime } from "./RuntimeProvider.js";
import { DEVICE_LIMIT_NOTICE } from "../lib/config.js";
import { DeviceCapPanel } from "./DeviceCapPanel.js";

export const DEVICE_LINK_RETRY_MESSAGE =
  "This device isn't linked yet. Sign in HashPack to link it.";
export const DEVICE_LINK_WAITING_MESSAGE = "Approve the device link in HashPack.";
export const DEVICE_LINK_RESUMED_MESSAGE =
  "Waiting for HashPack… Open HashPack to finish, or tap Retry to send again.";
export const DEVICE_LINK_NO_RESPONSE_MESSAGE =
  "HashPack hasn't responded. Reconnect your wallet to retry.";
/** No wallet response within this window: offer a fresh pairing. */
export const DEVICE_LINK_RESPONSE_WAIT_MS = 25_000;

/** Background work never re-prompts (#43 cooldown); only an explicit tap asks HashPack again. */
export function DeviceLinkRetryBanner() {
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const setSession = useSession((state) => state.setSession);
  const [pending, setPending] = useState(false);
  const [hasPendingBind, setHasPendingBind] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pairing, setPairing] = useState(false);
  const [noResponse, setNoResponse] = useState(false);
  const [error, setError] = useState("");
  // Synchronous guard against double taps before React re-renders.
  const inFlight = useRef(false);
  const reconnecting = useRef(false);
  const attempt = useRef(0);
  const lastOpen = useRef(0);
  const waitTimer = useRef<number | null>(null);

  useEffect(() => {
    if (!session) {
      setPending(false);
      setHasPendingBind(false);
      return;
    }
    const check = () => {
      setPending(Boolean(runtime.chat.deviceLinkPending?.()));
    setHasPendingBind(Boolean(runtime.chat.hasPendingDeviceBind?.()));
      setHasPendingBind(Boolean(runtime.chat.hasPendingDeviceBind?.()));
    };
    check();
    const timer = window.setInterval(check, 1000);
    return () => window.clearInterval(timer);
  }, [runtime, session]);

  const clearWait = () => {
    if (waitTimer.current !== null) window.clearTimeout(waitTimer.current);
    waitTimer.current = null;
  };

  useEffect(
    () => () => {
      if (waitTimer.current !== null) window.clearTimeout(waitTimer.current);
    },
    [],
  );

  if (!session || !pending) return null;

  const startWait = () => {
    clearWait();
    const schedule = () => {
      waitTimer.current = window.setTimeout(() => {
        // iOS backgrounds Gram while HashPack is open. Do not declare "no response"
        // or offer Reconnect (which cancels the pending signature) until the page
        // is visible and the in-flight login request has actually failed.
        if (typeof document !== "undefined" && document.visibilityState === "hidden") {
          schedule();
          return;
        }
        if (inFlight.current) {
          schedule();
          return;
        }
        setNoResponse(true);
      }, DEVICE_LINK_RESPONSE_WAIT_MS);
    };
    schedule();
  };

  const finish = (current: number) => {
    if (attempt.current !== current) return;
    clearWait();
    inFlight.current = false;
    reconnecting.current = false;
    setBusy(false);
    setPairing(false);
    setNoResponse(false);
    setPending(Boolean(runtime.chat.deviceLinkPending?.()));
  };

  const retry = () => {
    if (inFlight.current) return;
    setError("");
    // A sign request cannot reach the wallet without a live session.
    if (!walletSessionIsLive(session.accountId)) {
      setNoResponse(true);
      return;
    }
    // Create a single-use binding gesture and open HashPack synchronously inside the tap handler.
    try {
      createWalletGesture?.(session.accountId, "binding");
    } catch {
      // Synthetic test environments without navigator.userActivation still allow v1 binding.
    }
    openHashPackApp(session.accountId);
    lastOpen.current = Date.now();
    inFlight.current = true;
    const current = ++attempt.current;
    setBusy(true);
    setNoResponse(false);
    startWait();
    void (async () => {
      try {
        if (!isHederaWalletSession(session)) throw new Error("Connected wallet cannot sign Hedera transactions.");
        await runtime.chat.ensureReady(session, { explicitDeviceLink: true });
        if (attempt.current !== current) return;
        await runtime.chat.openSelf?.();
      } catch (cause) {
        if (attempt.current === current) {
          setError(cause instanceof Error ? cause.message : "Could not link this device. Tap Try again.");
        }
      } finally {
        finish(current);
      }
    })();
  };

  // Re-fires only the deep link. Never sends another sign request.
  const openWallet = () => {
    // The second tap of a double tap lands on this button, which replaced "Try again".
    if (Date.now() - lastOpen.current < 500) return;
    lastOpen.current = Date.now();
    openHashPackApp(session.accountId);
  };

  const reconnect = () => {
    if (reconnecting.current) return;
    reconnecting.current = true;
    inFlight.current = true;
    const current = ++attempt.current;
    clearWait();
    setBusy(true);
    setPairing(true);
    setError("");
    void (async () => {
      try {
        const next = runtime.connector.reconnect
          ? assertMainnetSession(await runtime.connector.reconnect())
          : await connectWallet(runtime.connector);
        if (useSession.getState().session?.accountId !== session.accountId) return;
        if (next.accountId !== session.accountId) {
          throw new Error("You connected " + next.accountId + ". Reconnect with " + session.accountId + ".");
        }
        setSession(next);
        if (!isHederaWalletSession(next)) throw new Error("Connected wallet cannot sign Hedera transactions.");
        reconnecting.current = false;
        setPairing(false);
        setNoResponse(false);
        startWait();
        await runtime.chat.ensureReady(next, { explicitDeviceLink: true });
        if (attempt.current !== current) return;
        await runtime.chat.openSelf?.();
      } catch (cause) {
        if (attempt.current === current) {
          setError(cause instanceof Error ? cause.message : "Could not reconnect your wallet.");
        }
      } finally {
        finish(current);
      }
    })();
  };

  const message = error
    ? error
    : pairing
      ? "Connect your wallet to link this device."
      : noResponse
        ? DEVICE_LINK_NO_RESPONSE_MESSAGE
        : busy
          ? DEVICE_LINK_WAITING_MESSAGE
          : hasPendingBind
            ? DEVICE_LINK_RESUMED_MESSAGE
            : DEVICE_LINK_RETRY_MESSAGE;

  const capBlocked =
    error === DEVICE_LIMIT_NOTICE || /5 active devices|device limit/i.test(error);

  // The cap sheet already explains the limit in full, so the retry toast would only repeat it.
  if (capBlocked) {
    return (
      <div className="device-link-retry device-link-retry-cap" role="status" data-testid="device-cap-sheet">
        <DeviceCapPanel wallet={session} onContinue={retry} />
      </div>
    );
  }

  return (
    <div className="device-link-retry" role="status" data-testid="device-link-retry">
      <span className="device-link-retry-text">{message}</span>
      <div className="device-link-retry-actions">
        {pairing ? (
          <button type="button" disabled>
            Connecting…
          </button>
        ) : noResponse ? (
          <button type="button" onClick={() => runAfterFramedConfirmation("Reconnect your wallet?", reconnect)}>
            Reconnect wallet
          </button>
        ) : busy ? (
          <button type="button" onClick={openWallet}>
            Open HashPack
          </button>
        ) : hasPendingBind ? (
          <>
            <button type="button" onClick={openWallet}>
              Open HashPack
            </button>
            <button type="button" onClick={retry}>
              Retry
            </button>
          </>
        ) : (
          <button type="button" onClick={retry}>
            {error ? "Try again" : "Link this device"}
          </button>
        )}
      </div>
    </div>
  );
}
