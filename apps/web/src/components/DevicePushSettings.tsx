import { useEffect, useState } from "react";
import {
  disablePush,
  enablePushFromTap,
  IOS_INSTALL_HINT,
  notificationPermission,
  onPushChange,
  pushEnabledOnDevice,
  pushEnvironment,
  webPushCapability,
} from "../lib/web-push.js";

export function DevicePushSettings() {
  const [capable, setCapable] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const environment = pushEnvironment();

  useEffect(() => {
    let cancelled = false;
    void webPushCapability().then((on) => {
      if (!cancelled) setCapable(on);
    });
    const update = () => setEnabled(pushEnabledOnDevice());
    update();
    const off = onPushChange(update);
    return () => {
      cancelled = true;
      off();
    };
  }, []);

  if (!capable || environment === "framed") return null;

  if (environment === "ios-install") {
    return (
      <section className="ios-group-wrap" id="device-push">
        <div className="ios-group">
          <div className="ios-row ios-row-static">
            <span className="ios-row-text">
              <span className="ios-row-label">Notifications on this device</span>
            </span>
          </div>
        </div>
        <p className="ios-group-footer">{IOS_INSTALL_HINT}</p>
      </section>
    );
  }

  if (environment === "unsupported") return null;

  async function toggle(next: boolean) {
    if (busy) return;
    setBusy(true);
    setNote("");
    try {
      if (!next) {
        await disablePush();
        return;
      }
      const result = await enablePushFromTap();
      if (result === "denied") {
        setNote(
          notificationPermission() === "denied"
            ? "Notifications are blocked for Gram. Allow them in your browser or system settings, then try again."
            : "Notifications were not allowed.",
        );
      } else if (result !== "enabled") {
        setNote("Couldn't turn on notifications on this device. Try again.");
      }
    } finally {
      setEnabled(pushEnabledOnDevice());
      setBusy(false);
    }
  }

  const blocked = notificationPermission() === "denied" && !enabled;

  return (
    <section className="ios-group-wrap" id="device-push">
      <div className="ios-group">
        <div className="ios-row ios-row-static">
          <span className="ios-row-text">
            <span className="ios-row-label">Notifications on this device</span>
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label="Notifications on this device"
            className={"ios-toggle" + (enabled ? " is-on" : "")}
            disabled={busy}
            onClick={() => void toggle(!enabled)}
          >
            <span className="ios-toggle-knob" aria-hidden="true" />
          </button>
        </div>
      </div>
      <p className="ios-group-footer" role={note ? "status" : undefined}>
        {note ||
          (blocked
            ? "Notifications are blocked for Gram. Allow them in your browser or system settings."
            : "Shows \"New message in Gram\" when a message arrives while Gram is closed. The notification never includes the sender or the message.")}
      </p>
    </section>
  );
}
