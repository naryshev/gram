import { useState } from "react";
import type { WalletSession } from "../adapters/interfaces.js";
import { openHashPackApp } from "../adapters/wallet-connect.js";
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

export function DeviceCapPanel({
  wallet,
  onContinue,
}: {
  wallet: WalletSession;
  onContinue: () => void;
}) {
  const runtime = useRuntime();
  const [devices, setDevices] = useState<ManagedDeviceItem[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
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

  const revoke = (deviceId: string) => {
    if (revokingId || !runtime.chat.revokeDeviceWithWallet) return;
    setError("");
    setRevokingId(deviceId);
    openHashPackApp(wallet.accountId);
    void (async () => {
      try {
        await runtime.chat.revokeDeviceWithWallet!(wallet, deviceId);
        setDevices((prev) => (prev ? prev.filter((d) => d.deviceId !== deviceId) : prev));
        setRevokedCount((n) => n + 1);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Could not revoke that device.");
      } finally {
        setRevokingId(null);
      }
    })();
  };

  return (
    <div className="device-cap-panel" data-testid="device-cap-panel" role="region" aria-label="Manage linked devices">
      <div className="device-cap-head">
        <strong>Device limit reached (5 of 5)</strong>
        <p className="device-cap-copy">
          Revoke an unused device with a wallet signature to free a slot, then continue linking this device.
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
                  onClick={() => revoke(device.deviceId)}
                  disabled={revokingId !== null}
                >
                  {revokingId === device.deviceId ? "Revoking…" : "Revoke"}
                </button>
              </li>
            ))}
          </ul>
          {revokedCount > 0 || devices.length < 5 ? (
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
