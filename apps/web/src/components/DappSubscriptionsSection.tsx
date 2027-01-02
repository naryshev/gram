import { useState } from "react";
import type { NotifySubscription } from "../lib/notify-api.js";
import { formatDomainDisplay } from "../lib/notify-guards.js";

export interface DappSubscriptionsSectionProps {
  subscriptions: NotifySubscription[];
  onAllow: (dappId: string) => Promise<void>;
  onMute: (dappId: string) => Promise<void>;
  onUnsubscribe: (dappId: string) => Promise<void>;
}

export function DappSubscriptionsSection({
  subscriptions,
  onAllow,
  onMute,
  onUnsubscribe,
}: DappSubscriptionsSectionProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState("");

  async function run(dappId: string, fn: (id: string) => Promise<void>) {
    setBusyId(dappId);
    setError("");
    try {
      await fn(dappId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update subscription.");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="dapp-subs-list" data-testid="dapp-subscriptions-section">
      {subscriptions.length === 0 ? (
        <p className="note dapp-subs-empty">No dApp notification subscriptions yet.</p>
      ) : (
        subscriptions.map((sub) => {
          const approved = sub.dapp?.status === "approved";
          const pendingReapproval = sub.dapp?.status === "pending";
          const label = (approved || pendingReapproval) && sub.dapp ? sub.dapp.name : sub.dappId;
          const domain =
            approved && sub.dapp && sub.dapp.domains[0]
              ? formatDomainDisplay(sub.dapp.domains[0])
              : pendingReapproval
                ? "Pending re-approval"
                : sub.dapp?.status === "suspended"
                  ? "Suspended"
                  : null;
          const busy = busyId === sub.dappId;
          return (
            <div className="dapp-sub-row" key={sub.dappId} data-testid={`dapp-sub-${sub.dappId}`}>
              <div className="dapp-sub-meta">
                <strong className="dapp-sub-name">{label}</strong>
                {domain ? <span className="dapp-sub-domain">{domain}</span> : null}
                <span className="dapp-sub-state" data-state={sub.state}>
                  {sub.state}
                </span>
              </div>
              <div className="dapp-sub-actions">
                {approved && sub.state !== "allowed" ? (
                  <button
                    type="button"
                    className="ghost compact"
                    disabled={busy}
                    onClick={() => void run(sub.dappId, onAllow)}
                  >
                    Allow
                  </button>
                ) : null}
                {approved && sub.state === "allowed" ? (
                  <button
                    type="button"
                    className="ghost compact"
                    disabled={busy}
                    onClick={() => void run(sub.dappId, onMute)}
                  >
                    Mute
                  </button>
                ) : null}
                {sub.state !== "unsubscribed" ? (
                  <button
                    type="button"
                    className="ghost compact danger"
                    disabled={busy}
                    onClick={() => void run(sub.dappId, onUnsubscribe)}
                  >
                    Unsubscribe
                  </button>
                ) : null}
              </div>
            </div>
          );
        })
      )}
      {error ? (
        <p className="hint err" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
