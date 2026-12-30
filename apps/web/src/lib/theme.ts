export type ThemePreference = "light" | "dark" | "system";

export const THEME_STORAGE_KEY = "gram-theme";

export function readStoredTheme(): ThemePreference {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === "light" || stored === "dark" || stored === "system") return stored;
  } catch {
    // Private mode or blocked storage: fall through to light.
  }
  return "light";
}

let stopSystemWatch: (() => void) | null = null;

function updateMetadata(preference: ThemePreference): void {
  const root = document.documentElement;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (meta) meta.content = preference === "system" ? "light dark" : preference;
  const dark =
    preference === "dark" ||
    (preference === "system" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches);
  const color = dark ? "#190820" : "#fff4cc";
  root.style.backgroundColor = color;
  const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (themeColor) themeColor.content = color;
}

export function applyTheme(preference: ThemePreference): void {
  const root = document.documentElement;
  stopSystemWatch?.();
  stopSystemWatch = null;
  if (preference === "light" || preference === "dark") {
    root.setAttribute("data-theme", preference);
    root.removeAttribute("data-theme-system");
  } else {
    root.removeAttribute("data-theme");
    root.setAttribute("data-theme-system", "");
    if (typeof window.matchMedia === "function") {
      const media = window.matchMedia("(prefers-color-scheme: dark)");
      const onChange = () => updateMetadata("system");
      media.addEventListener?.("change", onChange);
      stopSystemWatch = () => media.removeEventListener?.("change", onChange);
    }
  }
  updateMetadata(preference);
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
