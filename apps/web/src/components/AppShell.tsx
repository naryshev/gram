import { NavLink } from "react-router";
import type { ReactNode } from "react";
import { useSession } from "../state/session.js";
import { BetaBanner } from "./BetaBanner.js";
import { ThemeToggle } from "./ThemeToggle.js";

export function AppShell({ children }: { children: ReactNode }) {
  const session = useSession((state) => state.session);
  const demo = useSession((state) => state.demo);

  return (
    <>
      <BetaBanner />
      <header className="topbar">
        <NavLink className="logo" to="/">
          Gram
        </NavLink>
        <span className="badge">{demo ? "Mainnet · Demo" : "Hedera mainnet"}</span>
        <nav className="nav-links" aria-label="App">
          <NavLink to="/" end>
            Home
          </NavLink>
          <NavLink to="/connect">Connect</NavLink>
          <NavLink to="/chats">Chats</NavLink>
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
