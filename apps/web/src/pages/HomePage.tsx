import { Link } from "react-router";
import { useSession } from "../state/session.js";

export function HomePage() {
  const session = useSession((state) => state.session);

  return (
    <section className="card stack">
      <h1>Chat from one Hedera wallet to another</h1>
      <p>
        Gram uses native Hedera <strong>0.0.x</strong> account IDs on mainnet. Connect HashPack,
        Kabila, Blade, or another WalletConnect wallet. If that wallet has a display name or avatar
        set, Gram shows it beside the verified account ID.
      </p>
      <div className="hero-actions">
        <Link className="btn" to={session ? "/chats" : "/connect"}>
          {session ? "Open chats" : "Connect a wallet"}
        </Link>
        <Link className="ghost" to="/settings">
          Theme and network
        </Link>
      </div>
    </section>
  );
}
