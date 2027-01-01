import { APP_ORIGIN, gramApiUrl } from "./config.js";

const SESSION_KEY = "gram-frame-diag-sent";
let sent = false;

function originOnly(value: string): string {
  if (!value) return "";
  try {
    const url = new URL(value);
    if (url.origin === "null") {
      const custom =
        url.host && value.toLowerCase().startsWith(url.protocol + "//")
          ? url.protocol + "//" + url.host
          : url.protocol;
      return custom.slice(0, 512);
    }
    return url.origin.slice(0, 512);
  } catch {
    return "";
  }
}

function present(name: string): boolean {
  try {
    return (window as unknown as Record<string, unknown>)[name] != null;
  } catch {
    return false;
  }
}

/** Send one diagnostic beacon per browser session for embedded or diagnostic loads. */
export function sendFrameDiagnostics(): void {
  try {
    if (sent) return;

    let framed: boolean;
    try {
      framed = window.top !== window.self;
    } catch {
      framed = true;
    }
    const userAgent = navigator.userAgent || "";
    const diagnostic =
      new URLSearchParams(window.location.search).get("gram_diag") === "1" ||
      window.location.pathname === "/frame-diag.html";
    if (!framed && !diagnostic) return;

    try {
      if (window.sessionStorage.getItem(SESSION_KEY) === "1") return;
    } catch {
      // Storage may be unavailable in a webview; the module flag still prevents repeats.
    }

    const production =
      window.location.origin === APP_ORIGIN ||
      window.location.origin === "https://www.app.usegram.app";
    const api = gramApiUrl() ?? (production ? "https://gram-api-production.up.railway.app" : null);
    if (!api || typeof navigator.sendBeacon !== "function") return;

    let ancestorOrigins: string[] = [];
    try {
      const ancestors = (window.location as Location & { ancestorOrigins?: DOMStringList })
        .ancestorOrigins;
      if (ancestors) ancestorOrigins = Array.from(ancestors).slice(0, 16).map(originOnly);
    } catch {
      // Ancestor origins are not available in every browser.
    }

    let referrerOrigin = "";
    try {
      referrerOrigin = originOnly(document.referrer);
    } catch {
      // Referrer may be unavailable.
    }

    const payload = {
      framed,
      ancestorOrigins,
      referrerOrigin,
      userAgent: userAgent.slice(0, 512),
      ethereum: present("ethereum"),
      hashconnect: [
        "hashconnect",
        "hashConnect",
        "HashConnect",
        "hashpack",
        "hashPack",
        "HashPack",
      ].some(present),
      origin: window.location.origin.slice(0, 512),
      timestamp: new Date().toISOString(),
    };
    // A string body uses text/plain, so a cross-origin beacon needs no CORS preflight.
    if (navigator.sendBeacon(api + "/v1/frame-diag", JSON.stringify(payload))) {
      sent = true;
      try {
        window.sessionStorage.setItem(SESSION_KEY, "1");
      } catch {
        // The module flag remains set.
      }
    }
  } catch {
    // Diagnostics must never prevent the app from loading.
  }
}
