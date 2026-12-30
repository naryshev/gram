import { useEffect, useState } from "react";
import { useSession } from "../state/session.js";
import { isHederaWalletSession } from "../adapters/hedera-session.js";
import { useRuntime } from "./RuntimeProvider.js";

export const DEVICE_LINK_RETRY_MESSAGE =
  "This device isn't linked yet. Sign the device link request in HashPack to finish linking.";

/**
 * Shown while the active account still needs its device-link signature (for example after
 * the user rejected it in HashPack or the request timed out). Background work never
 * re-prompts (#43 cooldown); only this explicit "Try again" tap asks HashPack again.
 */
export function DeviceLinkRetryBanner() {
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const [pending, setPending] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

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

  if (!session || !pending) return null;

  const retry = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (!isHederaWalletSession(session)) throw new Error("Connected wallet cannot sign Hedera transactions.");
      await runtime.chat.ensureReady(session, { explicitDeviceLink: true });
      await runtime.chat.openSelf?.();
      setPending(Boolean(runtime.chat.deviceLinkPending?.()));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not link this device. Tap Try again.");
      setPending(Boolean(runtime.chat.deviceLinkPending?.()));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="device-link-retry" role="status" data-testid="device-link-retry">
      <span>{error || DEVICE_LINK_RETRY_MESSAGE}</span>
      <button type="button" onClick={() => void retry()} disabled={busy}>
        {busy ? "Waiting for HashPack…" : "Try again"}
      </button>
    </div>
  );
}
