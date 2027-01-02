import { useEffect, useMemo, useState } from "react";
import { isFramedWindow } from "../lib/framed-window.js";
import { MISSING_PROJECT_ID_NOTICE, reownProjectId } from "../lib/config.js";
import {
  detectEmbeddingOrigin,
  embeddingOriginLabel,
} from "./parent-origin.js";
import { pinnedEmbedParentOrigin } from "./iframe-guard.js";
import { GRAM_TOP_LEVEL_APP, openGramTopLevel, pairEmbedWallet } from "./pair-wallet.js";

type Phase = "consent" | "pairing" | "paired" | "error";

export function EmbedApp() {
  const framed = isFramedWindow();
  const detectedOrigin = useMemo(() => detectEmbeddingOrigin(), []);
  const [phase, setPhase] = useState<Phase>("consent");
  const [accountId, setAccountId] = useState("");
  const [error, setError] = useState("");
  const [handoffBlocked, setHandoffBlocked] = useState(false);
  const configured = Boolean(reownProjectId());
  const [pinnedOrigin, setPinnedOrigin] = useState<string | null>(null);
  const parentLabel = embeddingOriginLabel(pinnedOrigin ?? detectedOrigin);

  useEffect(() => {
    document.title = "Connect HashPack · Gram";
  }, []);

  async function connect() {
    setPhase("pairing");
    setError("");
    try {
      const result = await pairEmbedWallet();
      setPinnedOrigin(pinnedEmbedParentOrigin());
      setAccountId(result.accountId);
      setPhase("paired");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Wallet connection failed.");
      setPhase("error");
    }
  }

  function handoff() {
    const opened = openGramTopLevel();
    setHandoffBlocked(!opened);
  }

  return (
    <div className="embed-shell">
      {framed ? (
        <div className="embed-banner" role="status">
          Embedded by <strong>{parentLabel}</strong>
        </div>
      ) : null}
      <main className="embed-card">
        <p className="embed-kicker">Gram</p>
        <h1>Connect HashPack</h1>
        {!framed ? (
          <>
            <p>
              This page is only for pairing HashPack inside its app browser. Open Gram in a
              normal tab to chat.
            </p>
            <a className="embed-btn" href={GRAM_TOP_LEVEL_APP} target="_blank" rel="noopener noreferrer">
              Open Gram
            </a>
          </>
        ) : phase === "paired" ? (
          <>
            <p>
              HashPack paired account <strong>{accountId}</strong>. Gram chats, payments, and
              settings stay in the full app, outside this frame.
            </p>
            <button className="embed-btn" type="button" onClick={handoff}>
              Open Gram
            </button>
            <p className="embed-hint">
              <a href={GRAM_TOP_LEVEL_APP} target="_blank" rel="noopener noreferrer">
                {GRAM_TOP_LEVEL_APP}
              </a>
            </p>
            {handoffBlocked ? (
              <p className="embed-hint" role="status">
                The embedding app blocked a new tab. Copy the link above and open it in your browser.
              </p>
            ) : (
              <p className="embed-hint">
                If Gram asks you to connect again, approve HashPack in that tab. Browser storage
                inside this frame may not carry over.
              </p>
            )}
          </>
        ) : (
          <>
            <p>
              {parentLabel === "unknown app"
                ? "An unknown app wants to connect a HashPack wallet to Gram."
                : `${parentLabel} wants to connect a HashPack wallet to Gram.`}
            </p>
            <p>
              Pairing starts only after you tap Connect. This page cannot open chats, send
              payments, or change account settings.
            </p>
            {!configured ? (
              <p className="embed-error" role="alert">
                {MISSING_PROJECT_ID_NOTICE}
              </p>
            ) : null}
            {error ? (
              <p className="embed-error" role="alert">
                {error}
              </p>
            ) : null}
            <button
              className="embed-btn"
              type="button"
              disabled={!configured || phase === "pairing"}
              onClick={() => void connect()}
            >
              {phase === "pairing" ? "Waiting for HashPack…" : "Connect"}
            </button>
          </>
        )}
      </main>
    </div>
  );
}
