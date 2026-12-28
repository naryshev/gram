import { MAX_DEVICES_PER_ACCOUNT, MAX_GROUP_ACCOUNTS } from "@gram/protocol";
import { useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { connectWallet } from "../adapters/chain-wallet.js";
import { DevicesPanel } from "../components/DevicesPanel.js";
import { ThemeToggle } from "../components/ThemeToggle.js";
import { useRuntime } from "../components/RuntimeProvider.js";
import {
  MISSING_API_NOTICE,
  MISSING_DIRECTORY_NOTICE,
  MISSING_PROJECT_ID_NOTICE,
} from "../lib/config.js";
import { clearGramLocalData } from "../lib/keystore-idb.js";
import { resolveWalletProfile } from "../lib/profile.js";
import { useSession } from "../state/session.js";
import "../styles/static-pages.css";

function BackChevron() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
      <path fill="currentColor" d="M14.7 6.3 9 12l5.7 5.7-1.4 1.4L6.2 12l7.1-7.1 1.4 1.4Z" />
    </svg>
  );
}

function messageOf(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? cause.message : fallback;
}

export function SettingsPage() {
  const runtime = useRuntime();
  const navigate = useNavigate();
  const session = useSession((state) => state.session);
  const profiles = useSession((state) => state.profiles);
  const setSession = useSession((state) => state.setSession);
  const setProfile = useSession((state) => state.setProfile);
  const reset = useSession((state) => state.reset);
  const [cleared, setCleared] = useState(false);
  const [loginPending, setLoginPending] = useState(false);
  const [loginError, setLoginError] = useState("");
  const [logoutPending, setLogoutPending] = useState(false);
  const [logoutError, setLogoutError] = useState("");
  const [accountStatus, setAccountStatus] = useState("");
  const loginRef = useRef<HTMLButtonElement | HTMLAnchorElement | null>(null);
  const configured = Boolean(runtime.projectId);

  const profile = session ? profiles[session.accountId] : null;
  const displayName = profile?.displayName?.trim() || null;

  async function logIn() {
    setLoginPending(true);
    setLoginError("");
    setAccountStatus("");
    try {
      const next = await connectWallet(runtime.connector);
      const previous = useSession.getState().session;
      if (previous && previous.accountId !== next.accountId) reset();
      setSession(next);
      const resolved = await resolveWalletProfile(next.accountId, runtime.profileProviders);
      setProfile(next.accountId, resolved);
      await runtime.chat.ensureReady(next, { explicitDeviceLink: true });
      await runtime.chat.openSelf();
      navigate(`/chats/${next.accountId}`);
    } catch (cause) {
      setLoginError(messageOf(cause, "Wallet connection failed."));
    } finally {
      setLoginPending(false);
    }
  }

  async function logOut() {
    const activeSession = session;
    if (!activeSession) return;
    setLogoutPending(true);
    setLogoutError("");
    setAccountStatus("");
    // Immediately clear every chat, group, pending request, token, and UI state so
    // nothing from the previous wallet remains visible while the relay disconnects.
    runtime.chat.disconnect();
    reset();
    try {
      // A WalletConnect relay/network error must never block logout.
      await activeSession.disconnect();
    } catch {
      // Local state was already cleared above.
    } finally {
      setCleared(false);
      setLogoutError("");
      setAccountStatus("You are logged out on this browser.");
      // Move focus to the Log in control that replaces Log out.
      requestAnimationFrame(() => loginRef.current?.focus());
      setLogoutPending(false);
    }
  }

  return (
    <div className="settings-page stage-stack">
      <header className="settings-header">
        <div className="settings-title-row">
          <Link className="icon-btn settings-back" to="/chats" aria-label="Back to chats">
            <BackChevron />
          </Link>
          <h1>Settings</h1>
        </div>
        <p className="settings-lede">
          Account, appearance, devices, and local data for Gram on Hedera mainnet.
        </p>
      </header>

      <section className="card stack settings-card" aria-labelledby="settings-account-heading">
        <h2 id="settings-account-heading">Account</h2>
        {session ? (
          <>
            <div className="settings-account">
              <div className="settings-account-id">
                {displayName ? <strong className="settings-account-name">{displayName}</strong> : null}
                <span className="settings-account-address">{session.accountId}</span>
                {session.walletName ? (
                  <small className="settings-account-wallet">Connected with {session.walletName}</small>
                ) : null}
              </div>
              <button
                className="ghost settings-logout"
                type="button"
                disabled={logoutPending}
                aria-busy={logoutPending || undefined}
                onClick={() => void logOut()}
              >
                {logoutPending ? "Logging out…" : "Log out"}
              </button>
            </div>
            {logoutError ? (
              <p className="hint err" role="alert">
                {logoutError}
              </p>
            ) : null}
          </>
        ) : (
          <>
            <p className="note">
              Log in with HashPack, Blade, or another Hedera wallet through WalletConnect.
              Gram accepts native <strong>0.0.x</strong> accounts on mainnet only.
            </p>
            {!configured ? (
              <p className="hint err" role="alert">
                {MISSING_PROJECT_ID_NOTICE}
              </p>
            ) : null}
            <div className="row settings-actions">
              {configured ? (
                <button
                  ref={(node) => {
                    loginRef.current = node;
                  }}
                  className="btn"
                  type="button"
                  disabled={loginPending}
                  aria-busy={loginPending || undefined}
                  onClick={() => void logIn()}
                >
                  {loginPending ? "Connecting…" : "Log in"}
                </button>
              ) : (
                <Link
                  ref={(node) => {
                    loginRef.current = node;
                  }}
                  className="btn"
                  to="/connect"
                >
                  Log in
                </Link>
              )}
            </div>
            {loginError ? (
              <p className="hint err" role="alert">
                {loginError}
              </p>
            ) : configured ? (
              <p className="hint">
                Your wallet will ask you to approve the connection. Gram never asks for a recovery
                phrase.
              </p>
            ) : (
              <p className="hint">
                WalletConnect is unavailable here. Open the Connect page for details.
              </p>
            )}
          </>
        )}
        {accountStatus ? (
          <p className="hint" role="status">
            {accountStatus}
          </p>
        ) : null}
      </section>

      <section className="card stack settings-card" aria-labelledby="settings-appearance-heading">
        <h2 id="settings-appearance-heading">Appearance</h2>
        <div className="settings-row">
          <p className="note">Switch between the light and dark Gram theme on this device.</p>
          <ThemeToggle />
        </div>
      </section>

      <DevicesPanel />

      <section className="card stack settings-card" aria-labelledby="settings-data-heading">
        <h2 id="settings-data-heading">Data &amp; Network</h2>
        <p>
          Gram is served at <strong>https://app.usegram.app</strong> and talks to Hedera mainnet.
          Account IDs are native <strong>0.0.x</strong> only.
        </p>
        <p>
          Groups hold up to {MAX_GROUP_ACCOUNTS} accounts. Each account can link up to{" "}
          {MAX_DEVICES_PER_ACCOUNT} devices.
        </p>
        <p className="note">
          Wallet profile names and pictures stay display-only and never replace the verified account
          ID.
        </p>
        <p>
          <Link className="btn" to="/devices">
            Manage Devices
          </Link>
        </p>
        {session && !runtime.projectId ? (
          <p className="hint err" role="alert">
            {MISSING_PROJECT_ID_NOTICE}
          </p>
        ) : null}
        <div className="row settings-actions">
          <button
            className="ghost"
            type="button"
            onClick={() => {
              runtime.chat.disconnect();
              void (runtime.clearLocalData ? runtime.clearLocalData() : clearGramLocalData()).then(
                () => {
                  reset();
                  setCleared(true);
                },
              );
            }}
          >
            Clear local Gram data
          </button>
        </div>
        {cleared ? (
          <p className="hint" role="status">
            Local Gram data was cleared on this browser.
          </p>
        ) : null}
        {!runtime.apiUrl ? (
          <p className="hint" role="status">
            {MISSING_API_NOTICE}
          </p>
        ) : (
          <p className="note">Zero-fee relay API {runtime.apiUrl}</p>
        )}
        {!runtime.directoryTopic && !runtime.apiUrl ? (
          <p className="hint err" role="alert">
            {MISSING_DIRECTORY_NOTICE}
          </p>
        ) : runtime.directoryTopic ? (
          <p className="note">Directory topic {runtime.directoryTopic}</p>
        ) : null}
      </section>
      <footer className="card stack settings-card" aria-label="Legal">
        <p className="note">
          Gram is beta, unaudited software. Zero cookies, zero trackers, and non-custodial Hedera
          mainnet wallet connections.
        </p>
        <div className="static-legal-links">
          <Link to="/privacy">Privacy Policy</Link>
          <Link to="/terms">Terms &amp; Conditions</Link>
          <a href="https://usegram.app" target="_blank" rel="noopener noreferrer">
            usegram.app
          </a>
        </div>
      </footer>
    </div>
  );
}
