import { Link } from "react-router";
import "../styles/static-pages.css";

export function NotFoundPage() {
  return (
    <div className="static-page" data-testid="not-found-page">
      <section className="static-page-card" aria-labelledby="not-found-heading">
        <span className="static-page-badge">404 · Not Found</span>
        <h1 id="not-found-heading">This wire doesn’t lead anywhere.</h1>
        <p>
          The page you requested doesn’t exist or may have moved. Head back to your chats or open
          Settings.
        </p>
        <div className="static-page-actions">
          <Link className="btn" to="/chats">
            Back to Chats
          </Link>
          <Link className="ghost" to="/settings">
            Settings
          </Link>
        </div>
      </section>
    </div>
  );
}
