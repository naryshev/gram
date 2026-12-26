import { useEffect, useState } from "react";
import { viewProfile, type WalletProfile } from "../lib/profile.js";

export function IdentityChip({
  accountId,
  profile,
}: {
  accountId: string;
  profile: WalletProfile | null;
}) {
  const view = viewProfile(accountId, profile);
  const [imageFailed, setImageFailed] = useState(false);
  useEffect(() => {
    setImageFailed(false);
  }, [view.avatarUrl]);
  const showImage = Boolean(view.avatarUrl) && !imageFailed;
  const initial = view.displayName.slice(0, 1).toUpperCase();

  return (
    <div className="identity" data-testid="identity-chip">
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
        <b>{view.displayName}</b>
        <small>Verified account {view.accountId}</small>
        {view.source === "wallet" ? (
          <span className="hp">
            {view.sourceWallet} profile · display only
          </span>
        ) : (
          <span className="hp">No wallet profile · showing account ID</span>
        )}
      </div>
    </div>
  );
}
