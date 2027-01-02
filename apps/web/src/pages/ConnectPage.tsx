import { confirmIfFramed } from "../components/FramedConfirm.js";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { connectWallet } from "../adapters/chain-wallet.js";
import {
  connectNeedsPreparedUri,
  isConnectPairingReady,
  prepareConnectPairing,
  subscribeConnectPairingReady,
} from "../adapters/wallet-connect.js";
import { useRuntime } from "../components/RuntimeProvider.js";
import { DEVICE_LIMIT_NOTICE, MISSING_API_NOTICE, MISSING_PROJECT_ID_NOTICE } from "../lib/config.js";
import {
  CONNECTION_INTERRUPTED_MESSAGE,
  isTransientNetworkError,
} from "../lib/chat-service.js";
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
  const [pairingReady, setPairingReady] = useState(() => !connectNeedsPreparedUri() || isConnectPairingReady());
  const configured = Boolean(runtime.projectId);

  useEffect(() => {
    prepareConnectPairing();
    const syncPairing = () => setPairingReady(!connectNeedsPreparedUri() || isConnectPairingReady());
    syncPairing();
    const unsubscribe = subscribeConnectPairingReady(syncPairing);
    const clear = () => setError("");
    window.addEventListener(MANUAL_REFRESH_EVENT, clear);
    return () => {
      unsubscribe();
      window.removeEventListener(MANUAL_REFRESH_EVENT, clear);
    };
  }, []);

  async function connect() {
    setPending(true);
    setError("");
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
      await runtime.chat.ensureReady(next, { explicitDeviceLink: true });
      await runtime.chat.openSelf();
      navigate(`/chats/${next.accountId}`);
    } catch (cause) {
      const raw = cause instanceof Error ? cause.message : "Wallet connection failed.";
      if (raw === CONNECTION_INTERRUPTED_MESSAGE || isTransientNetworkError(cause) || /^load failed$/i.test(raw)) {
        setError(CONNECTION_INTERRUPTED_MESSAGE);
      } else {
        setError(raw);
      }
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
        Connect the HashPack extension, the HashPack iOS or Android app, Blade, or another
        standard Hedera wallet. The HashPack Web Wallet was sunset on 1 January 2027 and is
        not a connect option. Gram accepts native <strong>0.0.x</strong> accounts on mainnet
        only. A <strong>0x</strong> EVM address is rejected and is not converted.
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
          disabled={pending || !configured || !pairingReady}
          aria-busy={!pairingReady || undefined}
          onClick={() => void connect()}
        >
          {pairingReady ? "Connect wallet" : "Preparing wallet link"}
        </button>
        {!pairingReady ? <span className="community-spinner" role="status" aria-label="Preparing wallet link" /> : null}
        {session ? (
          <button className="ghost" type="button" onClick={() => {
            void (async () => {
              if (!(await confirmIfFramed("Disconnect this wallet?"))) return;
              void disconnect();
            })();
          }}>
            Disconnect
          </button>
        ) : null}
      </div>
      {error ? (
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
