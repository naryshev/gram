import { Link } from "react-router";
import { useSession } from "../state/session.js";

export function HomePage() {
  const session = useSession((state) => state.session);

  return (
    <section className="card stack">
      <h1>Chat from one Hedera wallet to another</h1>
      <p>
        Gram is a mainnet Beta. Connect HashPack, Kabila, Blade, or another Hedera WalletConnect
        wallet. Native <strong>0.0.x</strong> account IDs are the only addresses. Wallet profile
        names and pictures load by default and stay display-only beside the verified account ID.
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
