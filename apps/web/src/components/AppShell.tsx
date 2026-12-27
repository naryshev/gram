import { NavLink } from "react-router";
import type { ReactNode } from "react";
import { isSimulatedSession } from "../adapters/simulated-wallet.js";
import { useSession } from "../state/session.js";
import { BetaBanner } from "./BetaBanner.js";
import { ThemeToggle } from "./ThemeToggle.js";

export function AppShell({ children }: { children: ReactNode }) {
  const session = useSession((state) => state.session);

  return (
    <>
      <BetaBanner />
      <header className="topbar">
        <NavLink className="logo" to="/">
          Gram
        </NavLink>
        <span className="badge">mainnet • beta</span>
        {isSimulatedSession(session) ? <span className="badge">simulated • local</span> : null}
        <nav className="nav-links" aria-label="App">
          <NavLink to="/" end>
            Home
          </NavLink>
          <NavLink to="/connect">Connect</NavLink>
          <NavLink to="/chats">Chats</NavLink>
          <NavLink to="/groups">Groups</NavLink>
          <NavLink to="/servers">Servers</NavLink>
          <NavLink to="/settings">Settings</NavLink>
        </nav>
        <span className="spacer" />
        {session ? <span className="badge">{session.accountId}</span> : null}
        <ThemeToggle />
      </header>
      <main className="workspace">{children}</main>
    </>
  );
}
