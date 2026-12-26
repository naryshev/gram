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
    typeof window === "undefined" ? "system" : readStoredTheme(),
  );
  const resolved = typeof window === "undefined" ? "light" : resolvedTheme(preference);

  useEffect(() => {
    applyTheme(preference);
    persistTheme(preference);
  }, [preference]);

  const next = resolved === "dark" ? "light" : "dark";

  return (
    <button
      className="theme"
      type="button"
      aria-pressed={resolved === "dark"}
      aria-label={resolved === "dark" ? "Switch to light theme" : "Switch to dark theme"}
      onClick={() => setPreference(next)}
    >
      {resolved === "dark" ? "Light" : "Dark"}
    </button>
  );
}
