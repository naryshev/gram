import { useEffect } from "react";
import { getUnverifiedDeviceRevocation, setUnverifiedDeviceRevocation } from "./lib/device-load-status.js";
import { Route, Routes } from "react-router";
import type { AppRuntime } from "./adapters/runtime.js";
import { assertMainnetSession } from "./adapters/chain-wallet.js";
import { AppShell } from "./components/AppShell.js";
import { FramedConfirmHost } from "./components/FramedConfirm.js";
import { SplashGate } from "./components/SplashGate.js";
import { RuntimeProvider } from "./components/RuntimeProvider.js";
import { ChatsPage } from "./pages/ChatsPage.js";
import { ConnectPage } from "./pages/ConnectPage.js";
import { DevicesPage } from "./pages/DevicesPage.js";
import { GroupsPage } from "./pages/GroupsPage.js";
import { InvitePage } from "./pages/InvitePage.js";
import { NetworkPage } from "./pages/NetworkPage.js";
import { ServersPage } from "./pages/ServersPage.js";
import { NotFoundPage } from "./pages/NotFoundPage.js";
import { PrivacyPage } from "./pages/PrivacyPage.js";
import { SettingsPage } from "./pages/SettingsPage.js";
import { TermsPage } from "./pages/TermsPage.js";
import { readStoredTokens } from "./lib/api-session.js";
import { UNVERIFIED_REVOCATION_MESSAGE } from "./lib/chat-service.js";
import {
  readActiveAccountId,
  readStoredAccounts,
  sessionForStoredAccount,
} from "./lib/multi-account.js";
import { resolveWalletProfile } from "./lib/profile.js";
import { applyTheme, readStoredTheme } from "./lib/theme.js";
import { scheduleThreadReadSync, setThreadStatePusher, useSession } from "./state/session.js";
import { CHAT_STATE_EVENT, dropClearedBubbles, setReadSyncRetry } from "./lib/chat-state-sync.js";
import { CHAT_CLEAR_RESTORED_EVENT, type ChatClearRestore } from "./lib/chat-state-retry.js";
import { mergeChatBubbles } from "./lib/bubbles.js";
import { flushAllReadSyncs, hasQueuedReadSync } from "./lib/read-sync.js";
import { ThreadReadTracker } from "./components/ThreadReadTracker.js";
import { setClientSettingsPusher } from "./hooks/useGramSettings.js";
import { readThreadPrefs } from "./lib/thread-prefs.js";
import { gateSessionUntilSplashRelease, isSplashReleased, waitForSplashRelease } from "./state/splash-release.js";
import { markStartupEnd, markStartupStart } from "./lib/startup-timing.js";
import { PUSH_WAKE_MESSAGE, syncPushRegistrations, webPushCapability } from "./lib/web-push.js";

export function App({ runtime }: { runtime: AppRuntime }) {
  useEffect(() => {
    applyTheme(readStoredTheme());
  }, []);
  const setSession = useSession((state) => state.setSession);
  const setProfile = useSession((state) => state.setProfile);
  const setGroups = useSession((state) => state.setGroups);
  const setCommunities = useSession((state) => state.setCommunities);
  const setThreadActivity = useSession((state) => state.setThreadActivity);
  const setFriendRequests = useSession((state) => state.setFriendRequests);

  const activeAccountId = useSession((state) => state.session?.accountId ?? null);

  useEffect(() => {
    if (!activeAccountId) return;
    void syncPushRegistrations().catch(() => {});
  }, [activeAccountId]);

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown } | null;
      if (!data || data.type !== PUSH_WAKE_MESSAGE) return;
      const current = useSession.getState().session;
      if (!current) return;
      void runtime.chat
        .ensureReady(current, { interactiveDeviceLink: false })
        .then(() => runtime.chat.pollInbox({ interactiveDeviceLink: false }))
        .catch(() => {});
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") void syncPushRegistrations().catch(() => {});
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    document.addEventListener("visibilitychange", onVisible);
    void webPushCapability();
    return () => {
      navigator.serviceWorker.removeEventListener("message", onMessage);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [runtime]);

  useEffect(() => {
    return runtime.chat.onFriendRequests((next) => {
      setFriendRequests(next);
    });
  }, [runtime, setFriendRequests]);

  useEffect(() => {
    return runtime.chat.onGroups((next) => {
      setGroups(next);
    });
  }, [runtime, setGroups]);

  useEffect(() => {
    setThreadStatePusher((threadKey, patch) => runtime.chat.syncThreadState?.(threadKey, patch));
    setReadSyncRetry((accountId) => {
      for (const [threadKey, pref] of Object.entries(readThreadPrefs(accountId))) {
        if (pref.readPending !== undefined && !hasQueuedReadSync(accountId, threadKey)) {
          scheduleThreadReadSync(accountId, threadKey);
        }
      }
    });
    const flushReads = () => flushAllReadSyncs();
    window.addEventListener("pagehide", flushReads);
    setClientSettingsPusher((patch) => {
      void runtime.chat.syncClientSettings?.(patch);
    });
    const apply = (event: Event) => {
      const accountId = useSession.getState().session?.accountId;
      if (!accountId) return;
      const detail = (event as CustomEvent<string>).detail;
      if (detail && detail !== accountId) return;
      const prefs = readThreadPrefs(accountId);
      useSession.setState({ threadPrefs: prefs });
      const state = useSession.getState();
      for (const [key, bubbles] of Object.entries(state.threads)) {
        const next = dropClearedBubbles(accountId, key, bubbles);
        if (next.length !== bubbles.length) state.setThread(key, next);
      }
    };
    const restoreClear = (event: Event) => {
      const detail = (event as CustomEvent<ChatClearRestore>).detail;
      const state = useSession.getState();
      if (!detail || state.session?.accountId !== detail.accountId) return;
      const current = state.threads[detail.threadKey] ?? [];
      state.setThread(
        detail.threadKey,
        dropClearedBubbles(detail.accountId, detail.threadKey, mergeChatBubbles(detail.messages, current)),
      );
    };
    window.addEventListener(CHAT_STATE_EVENT, apply);
    window.addEventListener(CHAT_CLEAR_RESTORED_EVENT, restoreClear);
    return () => {
      setReadSyncRetry(null);
      window.removeEventListener(CHAT_CLEAR_RESTORED_EVENT, restoreClear);
      window.removeEventListener("pagehide", flushReads);
      setThreadStatePusher(null);
      setClientSettingsPusher(null);
      window.removeEventListener(CHAT_STATE_EVENT, apply);
    };
  }, [runtime]);

  useEffect(() => {
    return runtime.chat.onCommunities?.((next) => {
      setCommunities(next);
    });
  }, [runtime, setCommunities]);

  useEffect(() => {
    return runtime.chat.onThreadActivity?.((next) => {
      setThreadActivity(next);
    });
  }, [runtime, setThreadActivity]);

  useEffect(() => {
    // Show locally cached DM conversations as soon as the chat service reports them,
    // without waiting for device link, auth, or the network.
    return runtime.chat.onThreadPeers((peers) => {
      const accountId = useSession.getState().session?.accountId;
      if (!accountId) return;
      for (const peer of peers) {
        // setThread (not openThread) so a thread the user deleted stays deleted.
        const state = useSession.getState();
        if (peer !== accountId && !state.threads[peer]) state.setThread(peer, []);
      }
      // Restore cached message history from before the reload (DMs and groups).
      const cached = runtime.chat.cachedThreadBubbles();
      for (const [key, bubbles] of Object.entries(cached)) {
        const latest = useSession.getState();
        if (latest.session?.accountId !== accountId) return;
        if (bubbles.length > 0 && (latest.threads[key]?.length ?? 0) === 0) {
          latest.setThread(key, bubbles);
        }
      }
    });
  }, [runtime]);

  useEffect(() => {
    let cancelled = false;
    markStartupStart("session-restore");
    void runtime.connector.restore().then(async (restored) => {
      if (cancelled) return;
      let candidate = restored;
      const activeId = readActiveAccountId();
      if (candidate && activeId && candidate.accountId !== activeId) {
        // WalletConnect can restore a different signer first when several wallets are
        // paired. Keep the account Gram last had active so its self chat stays "You".
        const entry = readStoredAccounts().find((item) => item.accountId === activeId);
        if (entry) {
          candidate = sessionForStoredAccount(entry, runtime.connector);
        }
      }
      if (!candidate) {
        const activeId = readActiveAccountId();
        const stored = readStoredAccounts();
        const entry = activeId ? stored.find((item) => item.accountId === activeId) : null;
        if (entry && readStoredTokens(entry.accountId)) {
          candidate = sessionForStoredAccount(entry, runtime.connector);
        }
      }
      markStartupEnd("session-restore", candidate?.accountId);
      if (!candidate || cancelled) return;
      try {
        const session = gateSessionUntilSplashRelease(assertMainnetSession(candidate));
        setSession(session);
        // Profile lookup (external HashPack API, no timeout) must not delay chat startup.
        void resolveWalletProfile(session.accountId, runtime.profileProviders)
          .then((profile) => {
            if (!cancelled && useSession.getState().session?.accountId === session.accountId) {
              setProfile(session.accountId, profile);
            }
          })
          .catch(() => {});
        if (!isSplashReleased()) {
          // Wait for "Tap to enter" before restore continues. Reload itself does not prompt.
          await waitForSplashRelease();
          if (cancelled || useSession.getState().session !== session) return;
        }
        // Reload restores the WalletConnect session. Device-link signing stays
        // on an explicit Connect / Try again tap, never on this passive path.
        await runtime.chat.ensureReady(session, { interactiveDeviceLink: false });
        await runtime.chat.openSelf();
      } catch (cause) {
        // Keep device recovery visible in the app shell, including after restoring a session.
        const accountId = useSession.getState().session?.accountId;
        if (
          !cancelled &&
          accountId &&
          cause instanceof Error &&
          cause.message === UNVERIFIED_REVOCATION_MESSAGE
        ) {
          const deviceId = runtime.chat.currentDeviceId?.() ?? getUnverifiedDeviceRevocation(accountId);
          if (deviceId) setUnverifiedDeviceRevocation(accountId, deviceId);
        }
        // Other errors: a stale or non-mainnet session stays disconnected.
      }
    });
    return () => {
      cancelled = true;
    };
  }, [runtime, setProfile, setSession]);

  return (
    <RuntimeProvider runtime={runtime}>
      <FramedConfirmHost />
      <SplashGate>
      <AppShell>
        <ThreadReadTracker />
        <Routes>
          <Route path="/" element={<ChatsPage />} />
          <Route path="/connect" element={<ConnectPage />} />
          <Route path="/network" element={<NetworkPage />} />
          <Route path="/chats" element={<ChatsPage />} />
          <Route path="/chats/request/:requestId" element={<ChatsPage />} />
          <Route path="/chats/:accountId" element={<ChatsPage />} />
          <Route path="/groups" element={<GroupsPage />} />
          <Route path="/groups/:groupId" element={<GroupsPage />} />
          <Route path="/servers" element={<ServersPage />} />
          <Route path="/servers/:serverId" element={<ServersPage />} />
          <Route path="/servers/:serverId/:channelId" element={<ServersPage />} />
          <Route path="/i/:code" element={<InvitePage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/settings/:section" element={<SettingsPage />} />
          <Route path="/settings/:section/:sub" element={<SettingsPage />} />
          <Route path="/devices" element={<DevicesPage />} />
          <Route path="/privacy" element={<PrivacyPage />} />
          <Route path="/terms" element={<TermsPage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </AppShell>
      </SplashGate>
    </RuntimeProvider>
  );
}
