import { isFramedWindow } from "../lib/framed-window.js";

export const GRAM_TOP_LEVEL_APP = "https://app.usegram.app/";
export const GRAM_EMBED_PATH = "/embed";

/** Defense in depth when framing headers are missing: never boot the signed-in app. */
export function FramedAppInterstitial() {
  return (
    <main
      data-testid="framed-app-interstitial"
      style={{
        minHeight: "100vh",
        margin: 0,
        padding: "32px 20px",
        background: "#fff4cc",
        color: "#2b1238",
        font: "400 17px/1.55 Figtree, system-ui, sans-serif",
      }}
    >
      <h1 style={{ fontFamily: "Gabarito, Figtree, sans-serif", lineHeight: 1.05 }}>
        Open Gram in a new tab
      </h1>
      <p>
        Gram cannot run inside another app. Open the full app in a new tab, or use the HashPack
        connect page to pair a wallet.
      </p>
      <p>
        <a href={GRAM_TOP_LEVEL_APP} target="_blank" rel="noopener noreferrer">
          Open Gram in a new tab
        </a>
      </p>
      <p>
        <a href={GRAM_EMBED_PATH}>Go to the connect page</a>
      </p>
    </main>
  );
}

export function shouldBlockFramedApp(win: Window = window): boolean {
  return isFramedWindow(win);
}
