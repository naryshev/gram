import { Link, useLocation } from "react-router";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { useSession } from "../state/session.js";
import { useShell } from "../state/shell.js";
import { BetaBanner } from "./BetaBanner.js";
import { ConversationSidebar } from "./ConversationSidebar.js";
import { ProfileFooter } from "./ProfileFooter.js";
import { inspectorAvailable, ThreadInspector } from "./ThreadInspector.js";

function SegmentedNav({ labelledBy }: { labelledBy: string }) {
  const session = useSession((state) => state.session);
  const location = useLocation();
  const homeActive =
    location.pathname === "/" ||
    location.pathname.startsWith("/chats") ||
    location.pathname.startsWith("/groups");
  const connectActive =
    location.pathname === "/connect" || location.pathname.startsWith("/network");
  const serversActive =
    location.pathname.startsWith("/servers") || location.pathname.startsWith("/i/");

  return (
    <nav className="seg-nav" aria-label={labelledBy}>
      <Link
        to="/"
        className={homeActive ? "active" : undefined}
        aria-current={homeActive ? "page" : undefined}
      >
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
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const location = useLocation();
  const search = useShell((state) => state.search);
  const setSearch = useShell((state) => state.setSearch);
  const inspectorOpen = useShell((state) => state.inspectorOpen);
  const setInspectorOpen = useShell((state) => state.setInspectorOpen);
  const setThreadQuery = useShell((state) => state.setThreadQuery);
  const canInspect = inspectorAvailable(location.pathname);
  const [mobile, setMobile] = useState(false);

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(max-width: 767px)");
    const sync = () => setMobile(media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    setThreadQuery("");
  }, [location.pathname, setThreadQuery]);

  useEffect(() => {
    if (!canInspect) setInspectorOpen(false);
    else setInspectorOpen(true);
  }, [canInspect, location.pathname, setInspectorOpen]);

  return (
    <div className="app-frame">
      <BetaBanner />
      <div className={`float-shell${canInspect && inspectorOpen ? " with-inspector" : ""}`}>
        <aside className="float-card sidebar-card">
          <SegmentedNav labelledBy="App" />
          <label className="sidebar-search">
            <span className="sr-only">Search conversations</span>
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              aria-label="Search conversations"
              placeholder="Search"
            />
          </label>
          <ConversationSidebar />
          <ProfileFooter />
        </aside>
        <div className="center-stage">{children}</div>
        {canInspect && inspectorOpen ? <ThreadInspector /> : null}
      </div>
      {mobile ? (
        <div className="mobile-dock">
          <SegmentedNav labelledBy="App dock" />
        </div>
      ) : null}
    </div>
  );
}
