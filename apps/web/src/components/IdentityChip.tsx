import { useEffect, useState } from "react";
import { viewProfile, type WalletProfile } from "../lib/profile.js";

export function IdentityChip({
  accountId,
  profile,
  compact = false,
}: {
  accountId: string;
  profile: WalletProfile | null;
  compact?: boolean;
}) {
  const view = viewProfile(accountId, profile);
  const [imageFailed, setImageFailed] = useState(false);
  useEffect(() => {
    setImageFailed(false);
  }, [view.avatarUrl]);
  const showImage = Boolean(view.avatarUrl) && !imageFailed;
  const initial = view.displayName.slice(0, 1).toUpperCase();
  const handle = view.source === "wallet" ? view.displayName : null;

  return (
    <div
      className={compact ? "identity identity-compact" : "identity"}
      data-testid={compact ? "header-profile-chip" : "identity-chip"}
    >
      {showImage ? (
        <img
          className="avatar"
          src={view.avatarUrl ?? undefined}
          alt=""
          onError={() => setImageFailed(true)}
        />
      ) : (
        <div className="avatar" aria-hidden="true">
          {initial}
        </div>
      )}
      <div>
        {handle ? <b>{handle}</b> : compact ? null : <b>{view.displayName}</b>}
        <small>Verified account {view.accountId}</small>
        {view.source === "wallet" ? (
          <span className="hp">
            {view.sourceWallet} profile · display only
          </span>
        ) : compact ? null : (
          <span className="hp">No wallet profile · showing account ID</span>
        )}
      </div>
    </div>
  );
}
