import { Link, NavLink, useLocation } from "react-router";
import type { ReactNode } from "react";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { useSession } from "../state/session.js";
import { BetaBanner } from "./BetaBanner.js";
import { IdentityChip } from "./IdentityChip.js";

function HeaderProfileChip() {
  const session = useSession((state) => state.session);
  const profile = useWalletProfile(session?.accountId);
  if (!session) return null;
  return <IdentityChip accountId={session.accountId} profile={profile.data ?? null} compact />;
}

function SettingsGear() {
  return (
    <NavLink className="icon-btn" to="/settings" aria-label="Settings">
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
        <path
          fill="currentColor"
          d="M19.14 12.94c.04-.31.06-.63.06-.94s-.02-.63-.06-.94l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.03 7.03 0 0 0-1.63-.94l-.36-2.54A.49.49 0 0 0 13.9 2h-3.8a.49.49 0 0 0-.49.42l-.36 2.54c-.59.24-1.13.55-1.63.94l-2.39-.96a.5.5 0 0 0-.6.22L2.71 8.48a.5.5 0 0 0 .12.64l2.03 1.58c-.04.31-.06.63-.06.94s.02.63.06.94L2.83 14.58a.5.5 0 0 0-.12.64l1.92 3.32c.13.23.4.32.64.22l2.39-.96c.5.39 1.04.7 1.63.94l.36 2.54c.05.24.25.42.49.42h3.8c.24 0 .44-.18.49-.42l.36-2.54c.59-.24 1.13-.55 1.63-.94l2.39.96c.24.1.51 0 .64-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.03-1.58ZM12 15.5A3.5 3.5 0 1 1 12 8.5a3.5 3.5 0 0 1 0 7Z"
        />
      </svg>
    </NavLink>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const session = useSession((state) => state.session);
  const location = useLocation();
  const homeActive =
    location.pathname === "/" ||
    location.pathname.startsWith("/chats") ||
    location.pathname.startsWith("/groups");
  const connectActive = location.pathname === "/connect" || location.pathname.startsWith("/network");
  const serversActive = location.pathname.startsWith("/servers") || location.pathname.startsWith("/i/");

  return (
    <>
      <BetaBanner />
      <header className="topbar">
        <NavLink className="logo" to="/">
          Gram
        </NavLink>
        <span className="badge">mainnet • beta</span>
        <nav className="nav-links" aria-label="App">
          <Link to="/" className={homeActive ? "active" : undefined} aria-current={homeActive ? "page" : undefined}>
            Home
          </Link>
          <Link
            to={session ? "/network" : "/connect"}
            className={connectActive ? "active" : undefined}
            aria-current={connectActive ? "page" : undefined}
          >
            Connect
          </Link>
          <Link
            to="/servers"
            className={serversActive ? "active" : undefined}
            aria-current={serversActive ? "page" : undefined}
          >
            Servers
          </Link>
        </nav>
        <span className="spacer" />
        <HeaderProfileChip />
        <SettingsGear />
      </header>
      <main className="workspace">{children}</main>
    </>
  );
}
