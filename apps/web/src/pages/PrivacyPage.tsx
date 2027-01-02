import { Link } from "react-router";
import "../styles/static-pages.css";

export function PrivacyPage() {
  return (
    <div className="static-page" data-testid="privacy-page">
      <div className="static-page-nav">
        <Link className="ghost" to="/settings">
          ← Back to Settings
        </Link>
        <Link className="ghost" to="/chats">
          Chats
        </Link>
      </div>

      <article className="static-page-card" aria-labelledby="privacy-heading">
        <h1 id="privacy-heading">Privacy Policy</h1>
        <p className="static-page-meta">Last updated: January 1, 2027</p>
        <p>
          Gram (<strong>usegram.app</strong> and <strong>app.usegram.app</strong>) is a
          wallet-to-wallet messenger for native Hedera mainnet accounts (<strong>0.0.x</strong>).
        </p>

        <h2>1. Wallet Sign-In and Non-Custodial Use</h2>
        <p>
          You sign in with your Hedera wallet by signing a message that authorizes a device. Gram is
          non-custodial and never holds your funds. You approve every HBAR transfer in your own
          wallet. Gram’s zero-fee relay servers deliver your direct messages, group chats, and file
          attachments.
        </p>

        <h2>2. No Cookies, Ads, or Trackers</h2>
        <p>
          Gram does not set advertising cookies, tracking pixels, or third-party behavioral
          analytics. Gram never requests or collects your wallet private keys or recovery phrase.
        </p>

        <h2>3. Data Processed to Deliver Messages</h2>
        <ul>
          <li>
            <strong>Public Hedera account IDs (0.0.x):</strong> Used as your chat address and for
            signed device directory bindings.
          </li>
          <li>
            <strong>Message and attachment data:</strong> Message data, device key packages, and
            attachment files relayed for delivery of direct messages, group chats, and attachments.
          </li>
          <li>
            <strong>Device session metadata:</strong> Ed25519 device public keys, optional device
            labels you choose, and short-lived authentication tokens for active devices.
          </li>
          <li>
            <strong>Local browser storage:</strong> Device keys, MLS
            state, and local history live in your browser’s IndexedDB and localStorage. Use{" "}
            <strong>Settings → Clear local Gram data</strong> to wipe them anytime.
          </li>
        </ul>

        <h2>4. Public Hedera Mainnet &amp; Third-Party Services</h2>
        <p>
          Hedera mainnet is a public ledger. Account IDs, balances, and user-initiated HBAR
          transfers are public on Hedera and read via the Hedera Mirror Node. Optional display-only
          wallet names and avatars may be fetched from public providers (such as HashPack), and
          wallet pairing uses WalletConnect / Reown.
        </p>

        <h2>5. Beta Notice</h2>
        <p>
          Gram is beta software and has not been independently audited. Do not use it for sensitive or regulated information.
        </p>

        <div className="static-page-actions">
          <Link className="btn" to="/chats">
            Back to Chats
          </Link>
          <Link className="ghost" to="/terms">
            Terms &amp; Conditions
          </Link>
        </div>
      </article>
    </div>
  );
}
