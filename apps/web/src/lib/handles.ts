/** Display wallet handles with the Gram `.ħ` suffix when the source used `.hbar`. */
import { sanitizeDisplayName } from "./display-name.js";

export function formatHandle(name: string): string {
  return sanitizeDisplayName(name).replace(/\.hbar$/i, ".ħ");
}
