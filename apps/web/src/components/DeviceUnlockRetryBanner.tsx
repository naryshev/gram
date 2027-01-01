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
  const inFlight = useRef(false);

  if (!session || !failed) return null;

  const retry = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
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

  return (
    <div className="device-link-retry" role="alert" data-testid="device-unlock-retry">
      <span className="device-link-retry-text">Couldn't unlock this device's keys. Try again.</span>
      <div className="device-link-retry-actions">
        <button type="button" disabled={busy} onClick={() => void retry()}>
          Try again
        </button>
      </div>
    </div>
  );
}
