import { useState } from "react";
import type { WalletSession } from "../adapters/interfaces.js";
import { openHashPackApp } from "../adapters/wallet-connect.js";
import { walletSigninV2Enabled } from "../lib/config.js";
import type { DeviceCapListItem } from "../lib/wallet-signin-v2.js";
import { useRuntime } from "./RuntimeProvider.js";

export interface ManagedDeviceItem {
  deviceId: string;
  name: string;
  linkedAt: string;
  lastSeen: string;
}

function formatLastSeen(iso: string): string {
  if (!iso) return "Unknown";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function toManagedItems(items?: DeviceCapListItem[]): ManagedDeviceItem[] | null {
  if (!items || items.length === 0) return null;
  return items.map((item) => ({
    deviceId: item.deviceId,
    name: item.name || "Gram device",
    linkedAt: item.linkedAt,
    lastSeen: item.lastSeen || item.linkedAt,
  }));
}

export function DeviceCapPanel({
  wallet,
  onContinue,
  onReplace,
  initialDevices,
}: {
  wallet: WalletSession;
  onContinue: () => void;
  /** v2 atomic revoke-and-sign-in: replaces `deviceId` in a single wallet signature. */
  onReplace?: (deviceId: string) => Promise<void> | void;
  /** Optional device list returned by /v1/auth/wallet/verify 409 DEVICE_CAP (race). */
  initialDevices?: DeviceCapListItem[];
}) {
  const runtime = useRuntime();
  const useAtomicReplace = Boolean(onReplace) && walletSigninV2Enabled();
  const [devices, setDevices] = useState<ManagedDeviceItem[] | null>(() =>
    toManagedItems(initialDevices),
  );
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [revokedCount, setRevokedCount] = useState(0);
  const [error, setError] = useState("");

  const loadDevices = () => {
    if (loading || !runtime.chat.listDevicesWithWallet) return;
    setError("");
    setLoading(true);
    openHashPackApp(wallet.accountId);
    void (async () => {
      try {
        const list = await runtime.chat.listDevicesWithWallet!(wallet);
        setDevices(list);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Could not load linked devices.");
      } finally {
        setLoading(false);
      }
    })();
  };

  const handleRowAction = (deviceId: string) => {
    if (busyId) return;
    setError("");
    setBusyId(deviceId);
    openHashPackApp(wallet.accountId);
    void (async () => {
      try {
        if (useAtomicReplace && onReplace) {
          await onReplace(deviceId);
        } else {
          if (!runtime.chat.revokeDeviceWithWallet) return;
          await runtime.chat.revokeDeviceWithWallet(wallet, deviceId);
          setDevices((prev) => (prev ? prev.filter((d) => d.deviceId !== deviceId) : prev));
          setRevokedCount((n) => n + 1);
        }
      } catch (cause) {
        setError(
          cause instanceof Error
            ? cause.message
            : useAtomicReplace
              ? "Could not replace that device."
              : "Could not revoke that device.",
        );
      } finally {
        setBusyId(null);
      }
    })();
  };

  return (
    <div
      className="device-cap-panel"
      data-testid="device-cap-panel"
      role="region"
      aria-label="Manage linked devices"
    >
      <div className="device-cap-head">
        <strong>Device limit reached (5 of 5)</strong>
        <p className="device-cap-copy">
          {useAtomicReplace
            ? "Choose an unused device to replace with this browser in one wallet signature."
            : "Revoke an unused device with a wallet signature to free a slot, then continue linking this device."}
        </p>
      </div>
      {error ? (
        <p className="device-cap-error" role="alert">
          {error}
        </p>
      ) : null}
      {devices === null ? (
        <div className="device-cap-actions">
          <button type="button" onClick={loadDevices} disabled={loading}>
            {loading ? "Approve in HashPack…" : "Show linked devices"}
          </button>
        </div>
      ) : (
        <>
          <ul className="device-cap-list">
            {devices.map((device) => (
              <li key={device.deviceId} className="device-cap-row" data-testid="device-cap-row">
                <div className="device-cap-info">
                  <span className="device-cap-name">{device.name || "Gram device"}</span>
                  <span className="device-cap-meta">
                    Last seen {formatLastSeen(device.lastSeen || device.linkedAt)}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => handleRowAction(device.deviceId)}
                  disabled={busyId !== null}
                >
                  {busyId === device.deviceId
                    ? useAtomicReplace
                      ? "Approve in HashPack…"
                      : "Revoking…"
                    : useAtomicReplace
                      ? "Replace & sign in"
                      : "Revoke"}
                </button>
              </li>
            ))}
          </ul>
          {!useAtomicReplace && (revokedCount > 0 || devices.length < 5) ? (
            <div className="device-cap-actions">
              <button type="button" onClick={onContinue} data-testid="device-cap-continue">
                Continue linking this device
              </button>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
