import { useState } from "react";
import { useNavigate } from "react-router";
import { connectWallet, SUPPORTED_WALLETS } from "../adapters/chain-wallet.js";
import { IdentityChip } from "../components/IdentityChip.js";
import { useRuntime } from "../components/RuntimeProvider.js";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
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
  const profileQuery = useWalletProfile(session?.accountId);

  async function afterConnect(demo: boolean, next: Awaited<ReturnType<typeof connectWallet>>) {
    setSession(next, demo);
    const profile = await resolveWalletProfile(next.accountId, runtime.profileProviders);
    setProfile(next.accountId, profile);
    navigate("/chats");
  }

  async function connectDemo() {
    setPending(true);
    setError("");
    try {
      const next = await connectWallet(runtime.demoConnector);
      await afterConnect(true, next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not start demo mode.");
    } finally {
      setPending(false);
    }
  }

  async function connectLive(label: string, id: (typeof SUPPORTED_WALLETS)[number]["id"]) {
    setPending(true);
    setError("");
    try {
      const next = await connectWallet(runtime.liveConnector(id, label));
      await afterConnect(false, next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Wallet connection failed.");
    } finally {
      setPending(false);
    }
  }

  async function disconnect() {
    if (session) await session.disconnect();
    reset();
  }

  return (
    <section className="card stack">
      <h2>Connect a Hedera wallet</h2>
      <p>
        Any standard Hedera wallet that returns a <strong>0.0.x</strong> account on mainnet can
        connect. A <strong>0x</strong> EVM address is rejected and is not converted. Wallet profile
        customizations load by default when the connected wallet has them.
      </p>
      <div className="wallet-grid">
        {SUPPORTED_WALLETS.map((wallet) => (
          <button
            key={wallet.id}
            type="button"
            disabled={pending}
            onClick={() => void connectLive(wallet.label, wallet.id)}
          >
            {wallet.label}
          </button>
        ))}
      </div>
      <div className="hero-actions">
        <button className="btn" type="button" disabled={pending} onClick={() => void connectDemo()}>
          Try demo mode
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
          Demo mode uses a local TestWallet stand-in and FakeLedger so the app stays interactive
          before Chain and Backend land.
        </p>
      )}
      {session ? (
        <IdentityChip accountId={session.accountId} profile={profileQuery.data ?? null} />
      ) : null}
    </section>
  );
}
