import { useEffect, useState } from "react";
import {
  applyTheme,
  persistTheme,
  readStoredTheme,
  resolvedTheme,
  type ThemePreference,
} from "../lib/theme.js";

export function ThemeToggle() {
  const [preference, setPreference] = useState<ThemePreference>(() =>
    typeof window === "undefined" ? "light" : readStoredTheme(),
  );
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : false,
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    setSystemDark(media.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  const resolved =
    typeof window === "undefined"
      ? "light"
      : preference === "system"
        ? systemDark
          ? "dark"
          : "light"
        : resolvedTheme(preference);

  useEffect(() => {
    applyTheme(preference);
  }, [preference]);

  const next = resolved === "dark" ? "light" : "dark";

  return (
    <button
      className="theme"
      type="button"
      aria-pressed={resolved === "dark"}
      aria-label={resolved === "dark" ? "Switch to light theme" : "Switch to dark theme"}
      onClick={() => {
        persistTheme(next);
        setPreference(next);
      }}
    >
      {resolved === "dark" ? "Light" : "Dark"}
    </button>
  );
}
