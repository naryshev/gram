/** A–Z grouping for the New chat sheet contact list. */

export interface ContactEntry {
  accountId: string;
  /** Sort/display label: nickname, name.hbar handle, or 0.0.x when unnamed. */
  label: string;
}

export interface ContactSection<T extends ContactEntry = ContactEntry> {
  letter: string;
  contacts: T[];
}

export const NON_LETTER = "#";
export const INDEX_LETTERS = [
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split(""),
  NON_LETTER,
];

/** Section letter for a label: A–Z (accent-insensitive), or "#" for anything else. */
export function sectionLetter(label: string): string {
  const first = label.trim().charAt(0);
  if (!first) return NON_LETTER;
  const base = first.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase();
  return /^[A-Z]$/.test(base) ? base : NON_LETTER;
}

function compareLabels(a: string, b: string): number {
  return a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
}

/** Sort contacts by label and group them under letter headers; "#" comes last. */
export function groupContacts<T extends ContactEntry>(contacts: T[]): ContactSection<T>[] {
  const sorted = contacts.toSorted(
    (a, b) => compareLabels(a.label, b.label) || a.accountId.localeCompare(b.accountId),
  );
  const sections = new Map<string, T[]>();
  for (const contact of sorted) {
    const letter = sectionLetter(contact.label);
    const list = sections.get(letter);
    if (list) list.push(contact);
    else sections.set(letter, [contact]);
  }
  const letters = [...sections.keys()].toSorted((a, b) => {
    if (a === NON_LETTER) return 1;
    if (b === NON_LETTER) return -1;
    return a.localeCompare(b);
  });
  return letters.map((letter) => ({ letter, contacts: sections.get(letter) ?? [] }));
}

/** Case-insensitive match on the label, the raw handle, or the 0.0.x account. */
export function contactMatches(
  query: string,
  ...parts: Array<string | null | undefined>
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return parts.some((part) => (part ?? "").toLowerCase().includes(needle));
}
