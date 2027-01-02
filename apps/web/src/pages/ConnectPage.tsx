import { confirmIfFramed } from "../components/FramedConfirm.js";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { assertMainnetSession, connectWallet } from "../adapters/chain-wallet.js";
import type { WalletSession } from "../adapters/interfaces.js";
import { openHashPackApp } from "../adapters/wallet-connect.js";
import { useRuntime } from "../components/RuntimeProvider.js";
import { DeviceCapPanel } from "../components/DeviceCapPanel.js";
import { DEVICE_LINK_RESPONSE_WAIT_MS } from "../components/DeviceLinkRetryBanner.js";
import { DEVICE_LIMIT_NOTICE, MISSING_API_NOTICE, MISSING_PROJECT_ID_NOTICE } from "../lib/config.js";
import {
  CONNECTION_INTERRUPTED_MESSAGE,
  isTransientNetworkError,
} from "../lib/chat-service.js";
import {
  DeviceCapReachedError,
  WalletLoginNoResponseError,
  WalletLoginRejectedError,
  type DeviceCapListItem,
} from "../lib/wallet-signin-v2.js";
import { MANUAL_REFRESH_EVENT } from "../components/AppShell.js";
import { resolveWalletProfile } from "../lib/profile.js";
import { useSession } from "../state/session.js";

export function ConnectPage() {
  const runtime = useRuntime();
  const navigate = useNavigate();
  const session = useSession((state) => state.session);
  const setSession = useSession((state) => state.setSession);
  const setProfile = useSession((state) => state.setProfile);
  const reset = useSession((state) => state.reset);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [waitingWallet, setWaitingWallet] = useState<WalletSession | null>(null);
  const [noResponse, setNoResponse] = useState(false);
  const [capWallet, setCapWallet] = useState<WalletSession | null>(null);
  const [capDevices, setCapDevices] = useState<DeviceCapListItem[] | undefined>(undefined);
  const waitTimer = useRef<number | null>(null);
  const signAbort = useRef<AbortController | null>(null);
  const configured = Boolean(runtime.projectId);

  const clearWait = () => {
    if (waitTimer.current !== null) window.clearTimeout(waitTimer.current);
    waitTimer.current = null;
  };

  useEffect(() => {
    const clear = () => setError("");
    window.addEventListener(MANUAL_REFRESH_EVENT, clear);
    return () => {
      window.removeEventListener(MANUAL_REFRESH_EVENT, clear);
      clearWait();
      signAbort.current?.abort();
    };
  }, []);

  const startWait = () => {
    clearWait();
    const schedule = () => {
      waitTimer.current = window.setTimeout(() => {
        if (typeof document !== "undefined" && document.visibilityState === "hidden") {
          schedule();
          return;
        }
        setNoResponse(true);
      }, DEVICE_LINK_RESPONSE_WAIT_MS);
    };
    schedule();
  };

  async function finishSignIn(next: WalletSession, revokeDeviceId?: string) {
    const controller = new AbortController();
    signAbort.current = controller;
    setNoResponse(false);
    setCapWallet(null);
    setCapDevices(undefined);
    try {
      await runtime.chat.ensureReady(next, {
        explicitDeviceLink: true,
        ...(revokeDeviceId ? { revokeDeviceId } : {}),
        signal: controller.signal,
        onPhase: (phase) => {
          if (phase === "waiting") {
            setWaitingWallet(next);
            startWait();
          } else {
            clearWait();
          }
        },
      });
      await runtime.chat.openSelf();
      navigate(`/chats/${next.accountId}`);
    } catch (cause) {
      clearWait();
      if (cause instanceof DeviceCapReachedError) {
        setCapWallet(next);
        setCapDevices(cause.devices);
        setError(cause.message);
        return;
      }
      if (cause instanceof WalletLoginNoResponseError) {
        setWaitingWallet(next);
        setNoResponse(true);
        setError(cause.message);
        return;
      }
      if (cause instanceof WalletLoginRejectedError) {
        setError(cause.message);
        return;
      }
      const raw = cause instanceof Error ? cause.message : "Wallet connection failed.";
      if (raw === DEVICE_LIMIT_NOTICE || /5 active devices|device limit/i.test(raw)) {
        setCapWallet(next);
      }
      if (
        raw === CONNECTION_INTERRUPTED_MESSAGE ||
        isTransientNetworkError(cause) ||
        /^load failed$/i.test(raw)
      ) {
        setError(CONNECTION_INTERRUPTED_MESSAGE);
      } else {
        setError(raw);
      }
    } finally {
      clearWait();
      if (signAbort.current === controller) signAbort.current = null;
      setWaitingWallet((prev) => (noResponse ? prev : null));
    }
  }

  async function connect() {
    setPending(true);
    setError("");
    setNoResponse(false);
    setCapWallet(null);
    setCapDevices(undefined);
    try {
      const next = await connectWallet(runtime.connector);
      const previous = useSession.getState().session;
      if (previous && previous.accountId !== next.accountId) reset();
      setSession(next);
      // Profile lookup must not delay device link / chat startup.
      void resolveWalletProfile(next.accountId, runtime.profileProviders)
        .then((profile) => {
          if (useSession.getState().session?.accountId === next.accountId) {
            setProfile(next.accountId, profile);
          }
        })
        .catch(() => {});
      await finishSignIn(next);
    } catch (cause) {
      const raw = cause instanceof Error ? cause.message : "Wallet connection failed.";
      if (
        raw === CONNECTION_INTERRUPTED_MESSAGE ||
        isTransientNetworkError(cause) ||
        /^load failed$/i.test(raw)
      ) {
        setError(CONNECTION_INTERRUPTED_MESSAGE);
      } else {
        setError(raw);
      }
    } finally {
      setPending(false);
    }
  }

  async function reconnect() {
    const targetAccount = waitingWallet?.accountId ?? session?.accountId;
    signAbort.current?.abort();
    signAbort.current = null;
    setPending(true);
    setError("");
    setNoResponse(false);
    try {
      const next = runtime.connector.reconnect
        ? assertMainnetSession(await runtime.connector.reconnect(targetAccount))
        : await connectWallet(runtime.connector);
      setSession(next);
      await finishSignIn(next);
    } catch (cause) {
      const raw = cause instanceof Error ? cause.message : "Could not reconnect your wallet.";
      setError(raw);
    } finally {
      setPending(false);
    }
  }

  async function disconnect() {
    const activeSession = session;
    runtime.chat.disconnect();
    reset();
    try {
      // A WalletConnect relay/network error must never block logout.
      if (activeSession) await activeSession.disconnect();
    } catch {
      // Local state was already cleared above.
    }
  }

  return (
    <section className="card stack">
      <h2>Connect a Hedera wallet</h2>
      <p>
        Connect HashPack, Blade, or another standard Hedera wallet through WalletConnect.
        Gram accepts native <strong>0.0.x</strong> accounts on mainnet only. A <strong>0x</strong>{" "}
        EVM address is rejected and is not converted.
      </p>
      {!configured ? (
        <p className="hint err" role="alert">
          {MISSING_PROJECT_ID_NOTICE}
        </p>
      ) : null}
      {!runtime.apiUrl ? (
        <p className="hint" role="status">
          {MISSING_API_NOTICE}
        </p>
      ) : null}
      <div className="hero-actions">
        <button
          className="btn"
          type="button"
          disabled={pending || !configured}
          onClick={() => void connect()}
        >
          Connect wallet
        </button>
        {waitingWallet && pending && !noResponse ? (
          <button
            className="ghost"
            type="button"
            onClick={() => openHashPackApp(waitingWallet.accountId)}
          >
            Open HashPack
          </button>
        ) : null}
        {noResponse ? (
          <button
            className="ghost"
            type="button"
            onClick={() => {
              void (async () => {
                if (!(await confirmIfFramed("Reconnect your wallet?"))) return;
                void reconnect();
              })();
            }}
          >
            Reconnect wallet
          </button>
        ) : null}
        {session ? (
          <button
            className="ghost"
            type="button"
            onClick={() => {
              void (async () => {
                if (!(await confirmIfFramed("Disconnect this wallet?"))) return;
                void disconnect();
              })();
            }}
          >
            Disconnect
          </button>
        ) : null}
      </div>
      {capWallet ? (
        <DeviceCapPanel
          wallet={capWallet}
          onContinue={() => {
            setPending(true);
            void finishSignIn(capWallet).finally(() => setPending(false));
          }}
          onReplace={async (deviceId) => {
            setPending(true);
            try {
              await finishSignIn(capWallet, deviceId);
            } finally {
              setPending(false);
            }
          }}
          {...(capDevices ? { initialDevices: capDevices } : {})}
        />
      ) : waitingWallet && pending && !noResponse ? (
        <p className="hint" role="status">
          Approve sign-in in HashPack.
        </p>
      ) : error ? (
        <p
          className={
            error === DEVICE_LIMIT_NOTICE || /5 active devices|device limit/i.test(error)
              ? "hint err connect-device-cap-error"
              : "hint err"
          }
          role="alert"
        >
          {error}
        </p>
      ) : (
        <p className="hint" role="status">
          Your wallet will ask you to approve the connection. Gram never asks for a recovery phrase.
        </p>
      )}
    </section>
  );
}
