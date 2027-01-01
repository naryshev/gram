import { MAX_DEVICES_PER_ACCOUNT } from "@gram/protocol";
import { useEffect, useId, useState } from "react";
import { GramIcon, type GramIconName } from "./GramIcons.js";
import { useRuntime } from "./RuntimeProvider.js";
import {
  detectBrowserOsLabel,
  deviceDisplayName,
  formatLinkedDate,
  type DeviceRow,
} from "../lib/devices.js";
import { MISSING_DIRECTORY_NOTICE } from "../lib/config.js";
import { useSession } from "../state/session.js";
import "./devices-panel.css";

/** Device list data has no presence or last-seen field; never infer online status. */
export function describeDevice(
  device: DeviceRow,
  userAgent?: string,
): { icon: GramIconName; subtitle: string } {
  const label = device.current
    ? detectBrowserOsLabel(userAgent ?? globalThis.navigator?.userAgent ?? "")
    : (device.deviceLabel ?? "").split(" · ")[0]!.trim();
  let icon: GramIconName = "devices";
  const parts: string[] = [];
  const match = label.match(/^(Chrome|Edge|Firefox|Safari) on (.+)$/);
  if (match) {
    const browser = match[1]!;
    const os = match[2]!;
    const mobile = /iPhone|iPad|Android/i.test(os);
    icon = mobile ? "phone" : "monitor";
    parts.push(os === "iPhone" ? "iOS" : os === "iPad" ? "iPadOS" : os, browser);
  } else if (label === "Desktop browser") {
    icon = "monitor";
    parts.push("Computer");
  } else if (/iphone|ipad|android|mobile|phone|pixel|galaxy/i.test(label)) {
    icon = "phone";
    parts.push(
      /iphone/i.test(label)
        ? "iOS"
        : /ipad/i.test(label)
          ? "iPadOS"
          : /android|pixel|galaxy/i.test(label)
            ? "Android"
            : "Mobile",
    );
  } else if (/macbook|imac|mac mini|laptop|desktop|computer|windows|chromebook/i.test(label)) {
    icon = "monitor";
    parts.push("Computer");
  }
  if (device.current) parts.unshift("This device");
  if (device.linkedAt) parts.push(formatLinkedDate(device.linkedAt));
  return { icon, subtitle: parts.join(" · ") };
}

export function DevicesPanel() {
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [message, setMessage] = useState("");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const panelId = useId();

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

  async function revoke(device: DeviceRow, name: string) {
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
      setExpanded(null);
      await refresh();
      setMessage("Revoked " + name + ".");
    } catch (cause) {
      setError(true);
      setMessage(cause instanceof Error ? cause.message : "Revocation was not published.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="linked-devices">
      <h2 className="linked-devices-title">Devices</h2>
      {!runtime.directoryTopic && !runtime.apiUrl ? (
        <p className="hint err" role="alert">
          {MISSING_DIRECTORY_NOTICE}
        </p>
      ) : null}
      <ul className="linked-devices-list">
        {devices.map((device, index) => {
          const name = deviceDisplayName({
            current: device.current,
            deviceId: device.deviceId,
            deviceLabel: device.deviceLabel,
          });
          const detail = describeDevice(device);
          const open = expanded === device.deviceId;
          const actionsId = panelId + "-" + index;
          return (
            <li key={device.deviceId} className="linked-device">
              <button
                type="button"
                className="linked-device-row"
                aria-expanded={open}
                aria-controls={open ? actionsId : undefined}
                onClick={() => setExpanded(open ? null : device.deviceId)}
              >
                <GramIcon name={detail.icon} size={18} className="linked-device-icon" />
                <span className="linked-device-meta">
                  <strong className="linked-device-name">{name}</strong>
                  <span className="linked-device-subtitle">{detail.subtitle}</span>
                </span>
                <GramIcon
                  name="chevron"
                  size={16}
                  className={open ? "linked-device-chevron is-open" : "linked-device-chevron"}
                />
              </button>
              {open ? (
                <div id={actionsId} className="linked-device-actions">
                  <button
                    type="button"
                    className="linked-device-revoke"
                    disabled={busy}
                    onClick={() => void revoke(device, name)}
                  >
                    Revoke
                  </button>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
      <p className="linked-devices-footer">
        {devices.length} of {MAX_DEVICES_PER_ACCOUNT} devices linked
      </p>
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
