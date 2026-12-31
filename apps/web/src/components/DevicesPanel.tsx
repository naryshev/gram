import { MAX_DEVICES_PER_ACCOUNT } from "@gram/protocol";
import { useEffect, useState } from "react";
import { GramIcon } from "./GramIcons.js";
import { useRuntime } from "./RuntimeProvider.js";
import {
  deviceDisplayName,
  formatLinkedDate,
  shortenDeviceId,
  type DeviceRow,
} from "../lib/devices.js";
import { MISSING_DIRECTORY_NOTICE } from "../lib/config.js";
import { useSession } from "../state/session.js";

export function DevicesPanel() {
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [message, setMessage] = useState("");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);

  async function refresh() {
    if (!session) return;
    const rows = await runtime.chat.listDevices();
    setDevices(rows);
  }

  useEffect(() => {
    void refresh().catch((cause) => {
      setError(true);
      setMessage(cause instanceof Error ? cause.message : "Could not load devices.");
    });
  }, [runtime.chat, session]);

  if (!session) {
    return (
      <section className="card stack">
        <h2>Devices</h2>
        <p>Connect a wallet to see the devices bound to your 0.0.x account.</p>
      </section>
    );
  }

  return (
    <section className="card stack">
      <h2>Devices</h2>
      <p>
        {session.accountId} can link up to {MAX_DEVICES_PER_ACCOUNT} devices. {devices.length}{" "}
        active
        {devices.length === 1 ? " device" : " devices"}.
      </p>
      {!runtime.directoryTopic && !runtime.apiUrl ? (
        <p className="hint err" role="alert">
          {MISSING_DIRECTORY_NOTICE}
        </p>
      ) : null}
      <ul className="device-list">
        {devices.map((device) => {
          const name = deviceDisplayName({
            current: device.current,
            deviceId: device.deviceId,
            deviceLabel: device.deviceLabel,
          });
          return (
            <li key={device.deviceId} className="device-row">
              <span className="ios-row-icon device-row-icon" aria-hidden="true">
                <GramIcon name="devices" size={22} />
              </span>
              <div className="device-meta">
                <strong className="device-name">{name}</strong>
                {device.current ? <span className="badge">This device</span> : null}
                <span className="device-id-badge" title={device.deviceId}>
                  {shortenDeviceId(device.deviceId)}
                </span>
                <small className="device-linked">{formatLinkedDate(device.linkedAt)}</small>
              </div>
              <button
                className="ghost"
                type="button"
                disabled={busy}
                onClick={() => {
                  void (async () => {
                    if (device.current) {
                      const confirmed = window.confirm(
                        "Revoke this device? You will lose access to current encrypted conversations until you link a new device.",
                      );
                      if (!confirmed) return;
                    }
                    setBusy(true);
                    setError(false);
                    try {
                      await runtime.chat.revokeDevice(device.deviceId);
                      await refresh();
                      setMessage(`Revoked device ${device.deviceId}.`);
                    } catch (cause) {
                      setError(true);
                      setMessage(
                        cause instanceof Error ? cause.message : "Revocation was not published.",
                      );
                    } finally {
                      setBusy(false);
                    }
                  })();
                }}
              >
                Revoke
              </button>
            </li>
          );
        })}
      </ul>
      {devices.length >= MAX_DEVICES_PER_ACCOUNT ? (
        <p className="hint" role="status">
          This account is at the 5-device cap. Revoke a device before linking another.
        </p>
      ) : null}
      {message ? (
        <p className={error ? "hint err" : "hint"} role={error ? "alert" : "status"}>
          {message}
        </p>
      ) : null}
    </section>
  );
}
