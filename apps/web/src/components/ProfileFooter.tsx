import { NavLink } from "react-router";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { formatHandle } from "../lib/handles.js";
import { viewProfile } from "../lib/profile.js";
import { useSession } from "../state/session.js";
import { VerifiedMark } from "./VerifiedMark.js";
import { useEffect, useState } from "react";

function SettingsGear() {
  return (
    <NavLink className="icon-btn footer-gear" to="/settings" aria-label="Settings">
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
        <path
          fill="currentColor"
          d="M19.14 12.94c.04-.31.06-.63.06-.94s-.02-.63-.06-.94l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.03 7.03 0 0 0-1.63-.94l-.36-2.54A.49.49 0 0 0 13.9 2h-3.8a.49.49 0 0 0-.49.42l-.36 2.54c-.59.24-1.13.55-1.63.94l-2.39-.96a.5.5 0 0 0-.6.22L2.71 8.48a.5.5 0 0 0 .12.64l2.03 1.58c-.04.31-.06.63-.06.94s.02.63.06.94L2.83 14.58a.5.5 0 0 0-.12.64l1.92 3.32c.13.23.4.32.64.22l2.39-.96c.5.39 1.04.7 1.63.94l.36 2.54c.05.24.25.42.49.42h3.8c.24 0 .44-.18.49-.42l.36-2.54c.59-.24 1.13-.55 1.63-.94l2.39.96c.24.1.51 0 .64-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.03-1.58ZM12 15.5A3.5 3.5 0 1 1 12 8.5a3.5 3.5 0 0 1 0 7Z"
        />
      </svg>
    </NavLink>
  );
}

export function ProfileFooter() {
  const session = useSession((state) => state.session);
  const profile = useWalletProfile(session?.accountId);
  const [imageFailed, setImageFailed] = useState(false);
  const view = session ? viewProfile(session.accountId, profile.data ?? null) : null;

  useEffect(() => {
    setImageFailed(false);
  }, [view?.avatarUrl]);

  if (!session || !view) {
    return (
      <footer className="profile-footer" data-testid="profile-footer">
        <NavLink className="btn" to="/connect">
          Connect a wallet
        </NavLink>
        <SettingsGear />
      </footer>
    );
  }

  const handle = formatHandle(view.displayName);
  const showImage = Boolean(view.avatarUrl) && !imageFailed;
  const initial = handle.slice(0, 1).toUpperCase();

  return (
    <footer className="profile-footer" data-testid="profile-footer">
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
      <div className="profile-footer-id">
        <div className="profile-footer-handle">
          <b>{handle}</b>
          <VerifiedMark />
        </div>
        <small>{view.accountId}</small>
      </div>
      <SettingsGear />
    </footer>
  );
}
