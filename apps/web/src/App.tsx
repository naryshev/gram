import { Navigate, Route, Routes } from "react-router";
import type { AppRuntime } from "./adapters/runtime.js";
import { AppShell } from "./components/AppShell.js";
import { RuntimeProvider } from "./components/RuntimeProvider.js";
import { ChatsPage } from "./pages/ChatsPage.js";
import { ConnectPage } from "./pages/ConnectPage.js";
import { HomePage } from "./pages/HomePage.js";
import { SettingsPage } from "./pages/SettingsPage.js";

export function App({ runtime }: { runtime: AppRuntime }) {
  return (
    <RuntimeProvider runtime={runtime}>
      <AppShell>
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/connect" element={<ConnectPage />} />
          <Route path="/chats" element={<ChatsPage />} />
          <Route path="/chats/:accountId" element={<ChatsPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </AppShell>
    </RuntimeProvider>
  );
}
