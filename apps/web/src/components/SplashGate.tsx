import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { holdForSplash, releaseSplash } from "../state/splash-release.js";
import { useLocation, useNavigate } from "react-router";
import { useRuntime } from "./RuntimeProvider.js";
import { useSession } from "../state/session.js";
import "./splash-gate.css";

function isMobileViewport(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(max-width: 767px)").matches;
}

const SPLASH_KEY = "gram-splash-shown";
const SKIP_PREFIXES = ["/connect", "/i/"];
const EXIT_MS = 260;

/** Module flag: survives in-app navigation and bfcache restores within this page load. */
let splashConsumed = false;

/** Test helper: pretend the splash was already shown (or reset it). */
export function setSplashShownForTests(shown: boolean): void {
  splashConsumed = shown;
  try {
    if (shown) sessionStorage.setItem(SPLASH_KEY, "1");
    else sessionStorage.removeItem(SPLASH_KEY);
  } catch {
    // ignore
  }
}

function alreadyShown(): boolean {
  if (splashConsumed) return true;
  try {
    return sessionStorage.getItem(SPLASH_KEY) === "1";
  } catch {
    return false;
  }
}

function markShown(): void {
  splashConsumed = true;
  try {
    sessionStorage.setItem(SPLASH_KEY, "1");
  } catch {
    // Storage may be unavailable; the module flag still gates this page load.
  }
}

function isSkippedRoute(pathname: string): boolean {
  return SKIP_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(prefix));
}

function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

type CheckState = "pending" | "signed-in" | "signed-out";

/**
 * Cold-launch title screen. It observes the session that App's existing restore
 * (cached session, then ensureReady) writes into the session store, and only calls
 * the same connector.restore() to learn when that check has settled for a signed-out user.
 */
export function SplashGate({ children }: { children: ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const [visible, setVisible] = useState(() => !alreadyShown() && !isSkippedRoute(location.pathname));
  const [leaving, setLeaving] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [check, setCheck] = useState<CheckState>(session ? "signed-in" : "pending");
  const tappedRef = useRef(false);
  const exitTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
    };
  }, []);

  const initialVisible = useRef(visible);
  useLayoutEffect(() => {
    // Layout effects finish before any passive effect, including App's restore.
    if (initialVisible.current && !tappedRef.current) holdForSplash();
    else releaseSplash();
  }, []);

  useEffect(() => {
    // Mark on first paint so reloads within the tab and later mounts skip it.
    if (visible) markShown();
    else markShown();
  }, []);

  useEffect(() => {
    if (!visible) return;
    if (session) {
      setCheck("signed-in");
      return;
    }
    let cancelled = false;
    void runtime.connector
      .restore()
      .then((restored) => {
        if (cancelled) return;
        setCheck((prev) => (prev === "signed-in" ? prev : restored ? "signed-in" : "signed-out"));
      })
      .catch(() => {
        if (!cancelled) setCheck((prev) => (prev === "signed-in" ? prev : "signed-out"));
      });
    return () => {
      cancelled = true;
    };
  }, [visible, session, runtime]);

  const enter = useCallback(
    (state: CheckState) => {
      tappedRef.current = true;
      const here = location.pathname;
      const deepLink = here !== "/" && here !== "/chats";
      if (state === "signed-out" && !deepLink) navigate("/connect", { replace: true });
      else if (state === "signed-in" && here === "/" && isMobileViewport()) navigate("/chats", { replace: true });
      releaseSplash();
      const finish = () => {
        exitTimerRef.current = null;
        if (!mountedRef.current) return;
        setVisible(false);
      };
      if (prefersReducedMotion()) {
        finish();
        return;
      }
      setLeaving(true);
      if (exitTimerRef.current !== null) window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = window.setTimeout(finish, EXIT_MS);
    },
    [location.pathname, navigate],
  );

  useEffect(() => {
    if (waiting && check !== "pending") {
      setWaiting(false);
      enter(check);
    }
  }, [waiting, check, enter]);

  const onTap = () => {
    if (tappedRef.current || leaving) return;
    if (check === "pending") {
      setWaiting(true);
      return;
    }
    tappedRef.current = true;
    enter(check);
  };

  return (
    <>
      {children}
      {visible ? (
        <div
          className={`splash-screen${leaving ? " splash-leaving" : ""}`}
          data-testid="splash-screen"
          role="dialog"
          aria-modal="true"
          aria-label="Gram"
        >
          <button type="button" className="splash-tap" onClick={onTap} aria-label="Tap to enter Gram">
            <span className="splash-brand">
              <img className="splash-logo" src="/icon-512-v2.png" alt="" width={112} height={112} />
              <span className="splash-wordmark">Gram</span>
            </span>
            <span className="splash-prompt">
              {waiting ? (
                <span className="splash-spinner" role="status" aria-label="Checking your session" />
              ) : (
                <span className="splash-prompt-text">Tap to enter</span>
              )}
            </span>
          </button>
        </div>
      ) : null}
    </>
  );
}
