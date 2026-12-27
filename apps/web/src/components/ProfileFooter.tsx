import { NavLink } from "react-router";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { formatHandle } from "../lib/handles.js";
import { viewProfile } from "../lib/profile.js";
import { useSession } from "../state/session.js";
import { useShell } from "../state/shell.js";
import { useEffect, useState } from "react";

export function ProfileFooter() {
  const session = useSession((state) => state.session);
  const profile = useWalletProfile(session?.accountId);
  const openProfileCard = useShell((state) => state.openProfileCard);
  const profileOpen = useShell((state) => state.profileAccountId);
  const [imageFailed, setImageFailed] = useState(false);
  const view = session ? viewProfile(session.accountId, profile.data ?? null) : null;

  useEffect(() => {
    setImageFailed(false);
  }, [view?.avatarUrl]);

  if (!session || !view) {
    return (
      <div className="rail-profile" data-testid="profile-footer">
        <NavLink className="rail-avatar-btn" to="/connect" aria-label="Connect a wallet">
          <span className="avatar rail-avatar" aria-hidden="true">
            ?
          </span>
        </NavLink>
      </div>
    );
  }

  const handle = formatHandle(view.displayName);
  const showImage = Boolean(view.avatarUrl) && !imageFailed;
  const initial = handle.slice(0, 1).toUpperCase();

  return (
    <div className="rail-profile" data-testid="profile-footer">
      <button
        className="rail-avatar-btn"
        type="button"
        aria-label="Your profile"
        aria-expanded={profileOpen === session.accountId}
        aria-haspopup="dialog"
        onClick={() => openProfileCard(session.accountId)}
      >
        {showImage ? (
          <img
            className="avatar rail-avatar"
            src={view.avatarUrl ?? undefined}
            alt=""
            onError={() => setImageFailed(true)}
          />
        ) : (
          <span className="avatar rail-avatar" aria-hidden="true">
            {initial}
          </span>
        )}
      </button>
    </div>
  );
}
