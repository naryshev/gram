import { useEffect, useState } from "react";
import { Link } from "react-router";
import { useRuntime } from "./RuntimeProvider.js";
import { useSession } from "../state/session.js";
import { createMessagingApi } from "../lib/messaging-api.js";
import {
  configureAppConsent,
  isAppRequest,
  linkConversationApp,
  refreshAppConsent,
  refreshBusinessLabel,
  revokeChatConsent,
  unlinkConversationApp,
  useAppConsentState,
  type ThreadApp,
} from "../lib/app-consent-store.js";

export function ConnectedAppsSection() {
  const state = useAppConsentState();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  if (!state.consentEnabled || !state.accountId) return null;
  const account = state.accountId;
  const rows = state.apps.filter((a) => a.chat !== "none" || a.notify !== "none");
  return (
    <section className="ios-group-wrap" id="connected-apps" data-testid="connected-apps">
      <h2 className="ios-group-title">Connected Apps</h2>
      <div className="ios-group">
        {rows.length === 0 ? (
          <div className="ios-row ios-row-static">
            <span className="ios-row-text">
              <span className="ios-row-label">No connected apps</span>
            </span>
          </div>
        ) : (
          rows.map((app) => (
            <div className="ios-row ios-row-static" key={app.appId}>
              <span className="ios-row-text">
                <span className="ios-row-label">{app.verified ? app.verified.name : "Unavailable app"}</span>
                <span className="ios-row-detail">
                  {app.verified ? app.verified.domain + " · " : ""}
                  {app.chat === "allowed" ? "Chat allowed" : app.chat === "revoked" ? "Chat revoked" : "Chat not allowed"}
                </span>
              </span>
              {app.chat === "allowed" ? (
                <button
                  type="button"
                  className="ghost compact"
                  disabled={busy === app.appId}
                  onClick={() => {
                    setBusy(app.appId);
                    setError("");
                    void revokeChatConsent(account, app.appId)
                      .catch(() => setError("Couldn't revoke this app. Try again."))
                      .finally(() => setBusy(null));
                  }}
                >
                  Revoke
                </button>
              ) : null}
            </div>
          ))
        )}
      </div>
      <p className="ios-group-footer">
        Apps are allowed only from inside the app's Gram chat window. Revoking an app also revokes chat access for every
        app from the same owner.
      </p>
      {error ? (
        <p className="hint err" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}

function ContextLink({ app }: { app: ThreadApp }) {
  const [confirm, setConfirm] = useState(false);
  if (!app.href) return null;
  return (
    <>
      <button type="button" className="ghost compact" onClick={() => setConfirm(true)}>
        Open link
      </button>
      {confirm ? (
        <div className="app-link-confirm" role="dialog" aria-label="Open link?">
          <p>Open this link?</p>
          <p className="app-link-url">{app.href}</p>
          <a className="btn compact" href={app.href} target="_blank" rel="noopener noreferrer" onClick={() => setConfirm(false)}>
            Open
          </a>
          <button type="button" className="ghost compact" onClick={() => setConfirm(false)}>
            Cancel
          </button>
        </div>
      ) : null}
    </>
  );
}

export function AppThreadBanner({ threadKey }: { threadKey: string }) {
  const state = useAppConsentState();
  const apps = state.threads[threadKey] ?? [];
  const [busy, setBusy] = useState(false);
  if (!state.contextEnabled || !state.accountId) return null;
  const canLink =
    state.consentEnabled &&
    Boolean(state.conversations[threadKey]) &&
    apps.length < 5 &&
    state.apps.some((a) => a.chat === "allowed" && a.verified && !apps.some((t) => t.appId === a.appId && t.linked));
  if (apps.length === 0 && !canLink) return null;
  const account = state.accountId;
  const request = isAppRequest(apps);
  return (
    <div className="app-thread-banner" data-testid="app-thread-banner">
      {request ? (
        <p className="note" role="status">
          This chat was started by an app you haven't allowed. Allow it from inside that app's Gram chat window.
        </p>
      ) : null}
      {apps.map((app) => (
        <div className="app-thread-row" key={app.appId}>
          {app.via ? <span className="app-via">{app.via}</span> : null}
          {app.linked ? (
            <span className="app-context">
              {app.title ? <span className="app-context-title">{app.title}</span> : null}
              <span className="app-context-source">{app.providedBy}</span>
              <ContextLink app={app} />
            </span>
          ) : null}
          {state.consentEnabled && app.linked ? (
            <button
              type="button"
              className="ghost compact"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                void unlinkConversationApp(account, app.conversationId, app.appId).finally(() =>
                  setBusy(false),
                );
              }}
            >
              Unlink app
            </button>
          ) : null}
        </div>
      ))}
      <LinkableApps threadKey={threadKey} apps={apps} />
    </div>
  );
}

function LinkableApps({ threadKey, apps }: { threadKey: string; apps: ThreadApp[] }) {
  const state = useAppConsentState();
  const conversationId = state.conversations[threadKey];
  if (!state.consentEnabled || !state.accountId || !conversationId || apps.length >= 5) return null;
  const account = state.accountId;
  const candidates = state.apps.filter(
    (a) => a.chat === "allowed" && a.verified && !apps.some((t) => t.appId === a.appId && t.linked),
  );
  if (candidates.length === 0) return null;
  return (
    <details className="app-link-picker">
      <summary>Link to an app</summary>
      {candidates.map((a) => (
        <button
          key={a.appId}
          type="button"
          className="ghost compact"
          onClick={() => void linkConversationApp(account, conversationId, a.appId).catch(() => undefined)}
        >
          {a.verified!.name} ({a.verified!.domain})
        </button>
      ))}
    </details>
  );
}

export function AppViaLabel({ threadKey }: { threadKey: string }) {
  const state = useAppConsentState();
  if (!state.contextEnabled) return null;
  const via = (state.threads[threadKey] ?? []).map((a) => a.via).filter((v): v is string => v !== null);
  if (via.length === 0) return null;
  return <span className="app-via-label">{via.join(" · ")}</span>;
}

export function BusinessLabel({ accountId }: { accountId: string }) {
  const state = useAppConsentState();
  const account = state.accountId;
  useEffect(() => {
    if (account && (state.contextEnabled || state.consentEnabled)) void refreshBusinessLabel(account, accountId);
  }, [account, accountId, state.contextEnabled, state.consentEnabled]);
  if (!state.businessAccounts[accountId]) return null;
  return <span className="business-label">Business</span>;
}

export function AppRequestsSection() {
  const state = useAppConsentState();
  if (!state.contextEnabled || !state.accountId) return null;
  const requests = Object.entries(state.threads).filter(([, apps]) => isAppRequest(apps));
  if (requests.length === 0) return null;
  return (
    <section className="pending-requests-section app-requests-section" aria-label="App chat requests">
      {requests.map(([threadKey, apps]) => {
        const via = apps.find((a) => a.via)?.via ?? "";
        const to = threadKey.startsWith("group:") ? `/groups/${threadKey.slice(6)}` : `/chats/${threadKey}`;
        return (
          <Link key={threadKey} className="thread-row" to={to}>
            <span className="thread-row-copy">
              <span className="thread-row-title">
                <b>{via}</b>
              </span>
              <small>App chat request</small>
            </span>
          </Link>
        );
      })}
    </section>
  );
}

export function useAppConsentSync() {
  const runtime = useRuntime();
  const session = useSession((s) => s.session);
  const accountId = session?.accountId ?? null;
  useEffect(() => {
    configureAppConsent({ api: createMessagingApi({ baseUrl: runtime.apiUrl }), mirror: runtime.mirror });
  }, [runtime]);
  useEffect(() => {
    if (!accountId) return;
    void refreshAppConsent(accountId);
    const off = runtime.chat.onRealtime(() => {
      if (useSession.getState().session?.accountId === accountId) void refreshAppConsent(accountId);
    });
    return off;
  }, [accountId, runtime]);
}
