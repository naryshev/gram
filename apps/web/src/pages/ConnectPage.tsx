import { useState } from "react";
import { useNavigate } from "react-router";
import { connectWallet } from "../adapters/chain-wallet.js";
import type { WalletSession } from "../adapters/interfaces.js";
import {
  clearSimulatedSession,
  isSimulatedSession,
  SIMULATED_PRESET_ACCOUNTS,
} from "../adapters/simulated-wallet.js";
import { IdentityChip } from "../components/IdentityChip.js";
import { useRuntime } from "../components/RuntimeProvider.js";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { parseAccountId } from "../lib/account.js";
import { MISSING_PROJECT_ID_NOTICE } from "../lib/config.js";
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
  const [simulatedError, setSimulatedError] = useState("");
  const [simulatedAccount, setSimulatedAccount] = useState("");
  const [pending, setPending] = useState(false);
  const profileQuery = useWalletProfile(session?.accountId);
  const configured = Boolean(runtime.projectId);

  async function finishConnect(next: WalletSession) {
    const previous = useSession.getState().session;
    if (previous && previous.accountId !== next.accountId) reset();
    setSession(next);
    const profile = await resolveWalletProfile(next.accountId, runtime.profileProviders);
    setProfile(next.accountId, profile);
    await runtime.chat.ensureReady(next);
    navigate("/chats");
  }

  async function connect() {
    const resumeSimulated = runtime.mode === "simulated" || isSimulatedSession(session);
    setPending(true);
    setError("");
    try {
      runtime.activateLive?.();
      const next = await connectWallet(runtime.connector);
      clearSimulatedSession();
      await finishConnect(next);
    } catch (cause) {
      if (resumeSimulated) await runtime.activateSimulated?.();
      setError(cause instanceof Error ? cause.message : "Wallet connection failed.");
    } finally {
      setPending(false);
    }
  }

  async function connectSimulated(raw: string) {
    setPending(true);
    setSimulatedError("");
    try {
      const parsed = parseAccountId(raw);
      if (!parsed.ok) throw new Error(parsed.message);
      if (!runtime.activateSimulated || !runtime.simulatedConnector) {
        throw new Error("Simulated local wallet is not available in this runtime.");
      }
      await runtime.activateSimulated();
      const next = await runtime.simulatedConnector.connectAccount(parsed.accountId);
      await finishConnect(next);
    } catch (cause) {
      setSimulatedError(cause instanceof Error ? cause.message : "Simulated wallet connection failed.");
    } finally {
      setPending(false);
    }
  }

  async function disconnect() {
    if (session) await session.disconnect();
    runtime.activateLive?.();
    reset();
  }

  return (
    <>
      <section className="card stack">
        <h2>Connect a Hedera wallet</h2>
        <p>
          Connect HashPack, Kabila, Blade, or another standard Hedera wallet through WalletConnect.
          Gram accepts native <strong>0.0.x</strong> accounts on mainnet only. A <strong>0x</strong>{" "}
          EVM address is rejected and is not converted.
        </p>
        {!configured ? (
          <p className="hint err" role="alert">
            {MISSING_PROJECT_ID_NOTICE}
          </p>
        ) : null}
        <div className="hero-actions">
          <button className="btn" type="button" disabled={pending || !configured} onClick={() => void connect()}>
            Connect wallet
          </button>
          {session ? (
            <button className="ghost" type="button" onClick={() => void disconnect()}>
              Disconnect
            </button>
          ) : null}
        </div>
        {error ? (
          <p className="hint err" role="alert">
            {error}
          </p>
        ) : (
          <p className="hint" role="status">
            Your wallet will ask you to approve the connection. Gram never asks for a recovery phrase.
          </p>
        )}
        {session && !isSimulatedSession(session) ? (
          <IdentityChip accountId={session.accountId} profile={profileQuery.data ?? null} />
        ) : null}
      </section>

      <section className="card stack">
        <h2>Connect simulated wallet (local)</h2>
        <p>
          Use a browser-generated Ed25519 key for any native <strong>0.0.x</strong> account while
          Reown is unavailable. Bindings, MLS messages, and Directory checks still run for real.
          Nothing is submitted to Hedera mainnet.
        </p>
        <p className="note">
          Simulated sessions share a local FakeLedger across tabs on this browser. They are labeled{" "}
          <strong>simulated • local</strong> and never stand in for live mainnet HCS.
        </p>
        <form
          className="row"
          onSubmit={(event) => {
            event.preventDefault();
            void connectSimulated(simulatedAccount);
          }}
        >
          <input
            value={simulatedAccount}
            onChange={(event) => setSimulatedAccount(event.target.value)}
            inputMode="text"
            autoComplete="off"
            spellCheck={false}
            aria-label="Simulated Hedera account ID"
            placeholder="0.0.1001"
          />
          <button className="btn" type="submit" disabled={pending}>
            Connect simulated wallet
          </button>
        </form>
        <div className="hero-actions">
          {SIMULATED_PRESET_ACCOUNTS.map((accountId) => (
            <button
              key={accountId}
              className="ghost"
              type="button"
              disabled={pending}
              onClick={() => void connectSimulated(accountId)}
            >
              {accountId}
            </button>
          ))}
        </div>
        {simulatedError ? (
          <p className="hint err" role="alert">
            {simulatedError}
          </p>
        ) : (
          <p className="hint" role="status">
            Presets 0.0.1001, 0.0.1002, and 0.0.1003 make two-tab testing fast. A 0x EVM address is
            rejected.
          </p>
        )}
        {session && isSimulatedSession(session) ? (
          <IdentityChip accountId={session.accountId} profile={null} />
        ) : null}
      </section>
    </>
  );
}
