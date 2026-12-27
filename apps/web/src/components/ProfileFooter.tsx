import { NavLink } from "react-router";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { formatHandle } from "../lib/handles.js";
import { viewProfile } from "../lib/profile.js";
import { useSession } from "../state/session.js";
import { VerifiedMark } from "./VerifiedMark.js";
import { useEffect, useRef, useState } from "react";

export function ProfileFooter() {
  const session = useSession((state) => state.session);
  const profile = useWalletProfile(session?.accountId);
  const [imageFailed, setImageFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const view = session ? viewProfile(session.accountId, profile.data ?? null) : null;

  useEffect(() => {
    setImageFailed(false);
  }, [view?.avatarUrl]);

  useEffect(() => {
    if (!open) return;
    function onPointer(event: PointerEvent) {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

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
    <div className="rail-profile" data-testid="profile-footer" ref={wrapRef}>
      <button
        className="rail-avatar-btn"
        type="button"
        aria-label="Your profile"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((value) => !value)}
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
      {open ? (
        <div className="profile-popover" role="dialog" aria-label="Your profile">
          <div className="profile-footer-handle">
            <b>{handle}</b>
            <VerifiedMark tone="gold" />
          </div>
          <small>{view.accountId}</small>
          <NavLink className="ghost compact" to="/settings" onClick={() => setOpen(false)}>
            Settings
          </NavLink>
        </div>
      ) : null}
    </div>
  );
}
