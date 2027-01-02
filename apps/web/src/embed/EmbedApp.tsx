import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { isFramedWindow } from "../lib/framed-window.js";
import { MISSING_PROJECT_ID_NOTICE, reownProjectId } from "../lib/config.js";
import {
  ancestorOriginChain,
  detectEmbeddingOrigin,
  displayedEmbeddingLabel,
  unidentifiedParent,
} from "./parent-origin.js";
import { onEmbedParentPinned, pinnedEmbedParentOrigin } from "./iframe-guard.js";
import { clickLooksHuman, createConsentDwell } from "./consent-gate.js";
import { GRAM_TOP_LEVEL_APP, clearEmbedPairingState, pairEmbedWallet } from "./pair-wallet.js";

type Phase = "consent" | "confirm" | "pairing" | "paired" | "error";

export function EmbedApp() {
  const framed = isFramedWindow();
  const detectedOrigin = useMemo(() => detectEmbeddingOrigin(), []);
  const chain = useMemo(() => ancestorOriginChain(), []);
  const [phase, setPhase] = useState<Phase>("consent");
  const [accountId, setAccountId] = useState("");
  const [error, setError] = useState("");
  const [dwellReady, setDwellReady] = useState(false);
  const configured = Boolean(reownProjectId());
  const [pinnedOrigin, setPinnedOrigin] = useState<string | null>(null);
  const parentLabel = displayedEmbeddingLabel(pinnedOrigin, detectedOrigin);
  const unknown = unidentifiedParent(
    pinnedOrigin && pinnedOrigin !== "null" ? pinnedOrigin : detectedOrigin,
  );
  const bannerRef = useRef<HTMLDivElement>(null);
  const connectTargetRef = useRef<HTMLDivElement>(null);
  const confirmTargetRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    document.title = "Connect wallet · Gram";
  }, []);

  useEffect(() => {
    if (!framed) return;
    const dwell = createConsentDwell({
      onChange: (state) => setDwellReady(state.ready),
    });
    // Observe wrappers that stay fully opaque. Disabled buttons must not be the
    // observed nodes: IntersectionObserver v2 treats opacity below 1 as hidden.
    const targets = [bannerRef.current, connectTargetRef.current, confirmTargetRef.current].filter(
      (node) => node !== null,
    );
    dwell.start(targets);
    return () => dwell.stop();
  }, [framed, phase]);

  useEffect(() => onEmbedParentPinned((origin) => setPinnedOrigin(origin)), []);

  async function connect() {
    setPhase("pairing");
    setError("");
    try {
      const result = await pairEmbedWallet({
        expectedOriginLabel: parentLabel,
        onParentPinned: (origin) => setPinnedOrigin(origin),
      });
      setPinnedOrigin(result.parentOrigin ?? pinnedEmbedParentOrigin());
      setAccountId(result.accountId);
      setPhase("paired");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Wallet connection failed.";
      setError(message);
      if (message.includes("Confirm that origin")) {
        setPhase("confirm");
        return;
      }
      setPhase("error");
    }
  }

  function onConnectClick(event: MouseEvent<HTMLButtonElement>) {
    if (!clickLooksHuman(event.nativeEvent) || !dwellReady) return;
    setPhase("confirm");
  }

  function onConfirmClick(event: MouseEvent<HTMLButtonElement>) {
    if (!clickLooksHuman(event.nativeEvent) || !dwellReady) return;
    void connect();
  }

  async function onHandoffClick() {
    await clearEmbedPairingState();
  }

  return (
    <div className="embed-shell">
      {framed ? (
        <div className="embed-banner" role="status" ref={bannerRef}>
          Embedded by <strong>{parentLabel}</strong>
          {chain.length > 1 ? <span className="embed-chain"> ({chain.join(" ← ")})</span> : null}
        </div>
      ) : null}
      <main className="embed-card">
        <p className="embed-kicker">Gram</p>
        <h1>Connect a wallet</h1>
        {!framed ? (
          <>
            <p>
              This page is only for pairing inside an app browser. Open Gram in a normal tab to
              chat.
            </p>
            <a
              className="embed-btn"
              href={GRAM_TOP_LEVEL_APP}
              target="_blank"
              rel="noopener noreferrer"
            >
              Open Gram
            </a>
          </>
        ) : phase === "paired" ? (
          <>
            <p>
              {parentLabel} paired account <strong>{accountId}</strong>. Gram chats, payments, and
              settings stay in the full app, outside this frame.
            </p>
            <a
              className="embed-btn"
              href={GRAM_TOP_LEVEL_APP}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => void onHandoffClick()}
            >
              Open Gram
            </a>
            <p className="embed-hint">
              <a href={GRAM_TOP_LEVEL_APP} target="_blank" rel="noopener noreferrer">
                {GRAM_TOP_LEVEL_APP}
              </a>
            </p>
            <p className="embed-hint">
              Open that link in a normal browser tab. This frame does not sign Gram in. If Gram asks
              you to connect, use the QR code or wallet deep link there.
            </p>
          </>
        ) : phase === "confirm" ? (
          <>
            <p>
              Confirm pairing with <strong>{parentLabel}</strong>.
            </p>
            {unknown ? (
              <p className="embed-error" role="alert">
                This connecting app cannot be identified. Prefer opening Gram in a normal tab and
                using the QR code or wallet deep link.
              </p>
            ) : null}
            <div className="embed-confirm-slot embed-consent-target" ref={confirmTargetRef}>
              <button
                className="embed-btn"
                type="button"
                disabled={!configured || !dwellReady}
                aria-disabled={!configured || !dwellReady}
                onClick={onConfirmClick}
              >
                Confirm pairing
              </button>
            </div>
          </>
        ) : (
          <>
            <p>
              {unknown
                ? "The connecting app cannot be identified."
                : `${parentLabel} wants to connect a wallet to Gram.`}
            </p>
            {unknown ? (
              <p className="embed-error" role="alert">
                Gram cannot verify who embedded this page. Prefer the normal QR or deep-link connect
                flow in a top-level Gram tab.
              </p>
            ) : null}
            <p>
              Pairing starts only after you tap Connect and confirm. This page cannot open chats,
              send payments, or change account settings.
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
            <div className="embed-consent-target" ref={connectTargetRef}>
              <button
                className="embed-btn"
                type="button"
                disabled={!configured || phase === "pairing" || !dwellReady}
                aria-disabled={!configured || phase === "pairing" || !dwellReady}
                onClick={onConnectClick}
              >
                {phase === "pairing" ? "Waiting for the wallet…" : "Connect"}
              </button>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
