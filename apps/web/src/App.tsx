import { useEffect } from "react";
import { Navigate, Route, Routes } from "react-router";
import type { AppRuntime } from "./adapters/runtime.js";
import { assertMainnetSession } from "./adapters/chain-wallet.js";
import { AppShell } from "./components/AppShell.js";
import { RuntimeProvider } from "./components/RuntimeProvider.js";
import { ChatsPage } from "./pages/ChatsPage.js";
import { ConnectPage } from "./pages/ConnectPage.js";
import { GroupsPage } from "./pages/GroupsPage.js";
import { HomePage } from "./pages/HomePage.js";
import { InvitePage } from "./pages/InvitePage.js";
import { ServersPage } from "./pages/ServersPage.js";
import { SettingsPage } from "./pages/SettingsPage.js";
import { resolveWalletProfile } from "./lib/profile.js";
import { useSession } from "./state/session.js";

export function App({ runtime }: { runtime: AppRuntime }) {
  const setSession = useSession((state) => state.setSession);
  const setProfile = useSession((state) => state.setProfile);

  useEffect(() => {
    let cancelled = false;
    const restore = runtime.restoreSession
      ? runtime.restoreSession()
      : runtime.connector.restore();
    void restore.then(async (restored) => {
      if (!restored || cancelled) return;
      try {
        const session = assertMainnetSession(restored);
        setSession(session);
        const profile = await resolveWalletProfile(session.accountId, runtime.profileProviders);
        if (!cancelled) setProfile(session.accountId, profile);
        await runtime.chat.ensureReady(session);
      } catch {
        // A stale or non-mainnet session stays disconnected.
      }
    });
    return () => {
      cancelled = true;
    };
  }, [runtime, setProfile, setSession]);

  return (
    <RuntimeProvider runtime={runtime}>
      <AppShell>
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/connect" element={<ConnectPage />} />
          <Route path="/chats" element={<ChatsPage />} />
          <Route path="/chats/:accountId" element={<ChatsPage />} />
          <Route path="/groups" element={<GroupsPage />} />
          <Route path="/groups/:groupId" element={<GroupsPage />} />
          <Route path="/servers" element={<ServersPage />} />
          <Route path="/servers/:serverId" element={<ServersPage />} />
          <Route path="/servers/:serverId/:channelId" element={<ServersPage />} />
          <Route path="/i/:code" element={<InvitePage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </AppShell>
    </RuntimeProvider>
  );
}
