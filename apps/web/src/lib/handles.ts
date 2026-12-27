/** Display wallet handles with the Gram `.ħ` suffix when the source used `.hbar`. */
export function formatHandle(name: string): string {
  return name.replace(/\.hbar$/i, ".ħ");
}
