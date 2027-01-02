import { Link } from "react-router";
import "../styles/static-pages.css";

export function TermsPage() {
  return (
    <div className="static-page" data-testid="terms-page">
      <div className="static-page-nav">
        <Link className="ghost" to="/settings">
          ← Back to Settings
        </Link>
        <Link className="ghost" to="/chats">
          Chats
        </Link>
      </div>

      <article className="static-page-card" aria-labelledby="terms-heading">
        <h1 id="terms-heading">Terms &amp; Conditions</h1>
        <p className="static-page-meta">Last updated: January 1, 2027</p>
        <p>
          By accessing or using Gram at <strong>usegram.app</strong> or{" "}
          <strong>app.usegram.app</strong>, you agree to these Terms &amp; Conditions.
        </p>

        <h2>1. Beta &amp; Unaudited Software</h2>
        <p>
          Gram is provided in beta and has not been independently audited. Do not use it for sensitive, confidential, or
          mission-critical information. Gram does not use advertising pixels or third-party
          analytics.
        </p>

        <h2>2. Non-Custodial Wallet Use</h2>
        <p>
          You sign in with your Hedera wallet. Gram is non-custodial: it never takes custody of
          your funds, wallet private keys, or recovery phrase. Every wallet connection and HBAR
          transfer requires your explicit approval inside your Hedera wallet.
        </p>

        <h2>3. Finality of Hedera Mainnet Transfers</h2>
        <p>
          HBAR transfers execute directly on Hedera mainnet and cannot be reversed. Always double-
          check the recipient’s <strong>0.0.x</strong> account ID and amount in your wallet before
          approving.
        </p>

        <h2>4. Wallet Identity &amp; Display Profiles</h2>
        <p>
          An account ID (<strong>0.0.x</strong>) proves which Hedera wallet signed a binding—not
          the real-world identity of its owner. Profile names and avatars are display-only metadata.
        </p>

        <h2>5. Acceptable Use</h2>
        <p>
          You agree not to abuse Gram’s zero-fee relay infrastructure, disrupt service availability,
          or send spam or unlawful content. Abusive traffic may be rate-limited or blocked.
        </p>

        <h2>6. Disclaimer &amp; Limitation of Liability</h2>
        <p>
          Gram is provided “as is” without warranties of any kind. To the fullest extent permitted by
          law, Gram and its contributors are not liable for any indirect, incidental, or
          consequential damages, including lost funds or lost local device keys.
        </p>

        <div className="static-page-actions">
          <Link className="btn" to="/chats">
            Back to Chats
          </Link>
          <Link className="ghost" to="/privacy">
            Privacy Policy
          </Link>
        </div>
      </article>
    </div>
  );
}
