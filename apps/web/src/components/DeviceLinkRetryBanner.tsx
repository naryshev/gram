import { runAfterFramedConfirmation } from "./FramedConfirm.js";
import { useEffect, useRef, useState } from "react";
import { useSession } from "../state/session.js";
import { isHederaWalletSession } from "../adapters/hedera-session.js";
import { assertMainnetSession, connectWallet } from "../adapters/chain-wallet.js";
import { openHashPackApp, walletSessionIsLive } from "../adapters/wallet-connect.js";
import { useRuntime } from "./RuntimeProvider.js";
import { DEVICE_LIMIT_NOTICE } from "../lib/config.js";
import {
  DeviceCapReachedError,
  WalletLoginNoResponseError,
  WalletLoginRejectedError,
  type DeviceCapListItem,
} from "../lib/wallet-signin-v2.js";
import { DeviceCapPanel } from "./DeviceCapPanel.js";

export const DEVICE_LINK_RETRY_MESSAGE =
  "This device isn't linked yet. Sign in HashPack to link it.";
export const DEVICE_LINK_WAITING_MESSAGE = "Approve the device link in HashPack.";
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
  const [busy, setBusy] = useState(false);
  const [pairing, setPairing] = useState(false);
  const [noResponse, setNoResponse] = useState(false);
  const [capDevices, setCapDevices] = useState<DeviceCapListItem[] | undefined>(undefined);
  const [error, setError] = useState("");
  // Synchronous guard against double taps before React re-renders.
  const inFlight = useRef(false);
  const reconnecting = useRef(false);
  const attempt = useRef(0);
  const lastOpen = useRef(0);
  const waitTimer = useRef<number | null>(null);
  const signAbort = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!session) {
      setPending(false);
      return;
    }
    const check = () => setPending(Boolean(runtime.chat.deviceLinkPending?.()));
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
      signAbort.current?.abort();
    },
    [],
  );

  if (!session || !pending) return null;

  const startWait = (current: number) => {
    clearWait();
    const schedule = () => {
      waitTimer.current = window.setTimeout(() => {
        if (attempt.current !== current || !inFlight.current) return;
        // iOS backgrounds Gram while HashPack is open. Keep waiting while hidden,
        // then surface the explicit Reconnect option once visible for the wait window.
        // Do NOT abort the pending signature here so a late signature still succeeds.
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

  const finish = (current: number, keepNoResponse = false) => {
    if (attempt.current !== current) return;
    clearWait();
    inFlight.current = false;
    reconnecting.current = false;
    setBusy(false);
    setPairing(false);
    if (!keepNoResponse) setNoResponse(false);
    setPending(Boolean(runtime.chat.deviceLinkPending?.()));
  };

  const runLink = (revokeDeviceId?: string) => {
    if (inFlight.current) return;
    setError("");
    setCapDevices(undefined);
    // A sign request cannot reach the wallet without a live session.
    if (!walletSessionIsLive(session.accountId)) {
      setNoResponse(true);
      return;
    }
    // First action after the guards: open HashPack synchronously so iOS allows it.
    openHashPackApp(session.accountId);
    lastOpen.current = Date.now();
    inFlight.current = true;
    const current = ++attempt.current;
    const controller = new AbortController();
    signAbort.current = controller;
    setBusy(true);
    setNoResponse(false);
    startWait(current);
    return (async () => {
      let keepNoResponse = false;
      try {
        if (!isHederaWalletSession(session)) {
          throw new Error("Connected wallet cannot sign Hedera transactions.");
        }
        await runtime.chat.ensureReady(session, {
          explicitDeviceLink: true,
          ...(revokeDeviceId ? { revokeDeviceId } : {}),
          signal: controller.signal,
        });
        if (attempt.current !== current) return;
        await runtime.chat.openSelf?.();
      } catch (cause) {
        if (attempt.current === current) {
          if (cause instanceof DeviceCapReachedError) {
            setCapDevices(cause.devices);
            setError(cause.message);
          } else if (cause instanceof WalletLoginNoResponseError) {
            keepNoResponse = true;
            setNoResponse(true);
            setError("");
          } else if (cause instanceof WalletLoginRejectedError) {
            setError(cause.message);
          } else {
            setError(
              cause instanceof Error ? cause.message : "Could not link this device. Tap Try again.",
            );
          }
        }
        if (revokeDeviceId) throw cause;
      } finally {
        if (signAbort.current === controller) signAbort.current = null;
        finish(current, keepNoResponse);
      }
    })();
  };

  const retry = () => {
    void runLink();
  };

  const replaceDevice = async (deviceId: string) => {
    await runLink(deviceId);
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
    // Explicit user reconnect cancels any stuck sign attempt.
    signAbort.current?.abort();
    signAbort.current = null;
    reconnecting.current = true;
    inFlight.current = true;
    const current = ++attempt.current;
    clearWait();
    setBusy(true);
    setPairing(true);
    setError("");
    setCapDevices(undefined);
    void (async () => {
      let keepNoResponse = false;
      try {
        const next = runtime.connector.reconnect
          ? assertMainnetSession(await runtime.connector.reconnect(session.accountId))
          : await connectWallet(runtime.connector);
        if (useSession.getState().session?.accountId !== session.accountId) return;
        if (next.accountId !== session.accountId) {
          throw new Error(
            "You connected " + next.accountId + ". Reconnect with " + session.accountId + ".",
          );
        }
        setSession(next);
        if (!isHederaWalletSession(next)) {
          throw new Error("Connected wallet cannot sign Hedera transactions.");
        }
        reconnecting.current = false;
        setPairing(false);
        setNoResponse(false);
        const controller = new AbortController();
        signAbort.current = controller;
        startWait(current);
        await runtime.chat.ensureReady(next, {
          explicitDeviceLink: true,
          signal: controller.signal,
        });
        if (attempt.current !== current) return;
        await runtime.chat.openSelf?.();
      } catch (cause) {
        if (attempt.current === current) {
          if (cause instanceof DeviceCapReachedError) {
            setCapDevices(cause.devices);
            setError(cause.message);
          } else if (cause instanceof WalletLoginNoResponseError) {
            keepNoResponse = true;
            setNoResponse(true);
            setError("");
          } else {
            setError(cause instanceof Error ? cause.message : "Could not reconnect your wallet.");
          }
        }
      } finally {
        finish(current, keepNoResponse);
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
          : DEVICE_LINK_RETRY_MESSAGE;

  const capBlocked =
    error === DEVICE_LIMIT_NOTICE || /5 active devices|device limit/i.test(error);

  // The cap sheet already explains the limit in full, so the retry toast would only repeat it.
  if (capBlocked) {
    return (
      <div
        className="device-link-retry device-link-retry-cap"
        role="status"
        data-testid="device-cap-sheet"
      >
        <DeviceCapPanel
          wallet={session}
          onContinue={retry}
          onReplace={replaceDevice}
          {...(capDevices ? { initialDevices: capDevices } : {})}
        />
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
          <button
            type="button"
            onClick={() => runAfterFramedConfirmation("Reconnect your wallet?", reconnect)}
          >
            Reconnect wallet
          </button>
        ) : busy ? (
          <button type="button" onClick={openWallet}>
            Open HashPack
          </button>
        ) : (
          <button type="button" onClick={retry}>
            Try again
          </button>
        )}
      </div>
    </div>
  );
}
