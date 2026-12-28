export type ThemePreference = "light" | "dark" | "system";

export const THEME_STORAGE_KEY = "gram-theme";

export function readStoredTheme(): ThemePreference {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === "light" || stored === "dark" || stored === "system") return stored;
  } catch {
    // Private mode or blocked storage: fall through to system.
  }
  return "system";
}

export function applyTheme(preference: ThemePreference): void {
  const root = document.documentElement;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (preference === "light" || preference === "dark") {
    root.setAttribute("data-theme", preference);
    if (meta) meta.content = preference;
  } else {
    root.removeAttribute("data-theme");
    if (meta) meta.content = "light dark";
  }
}

export function resolvedTheme(preference: ThemePreference): "light" | "dark" {
  if (preference === "light" || preference === "dark") return preference;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function persistTheme(preference: ThemePreference): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // Ignore quota / privacy errors; the in-memory theme still applies.
  }
}
