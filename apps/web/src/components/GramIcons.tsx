import type { ReactNode } from "react";

/**
 * Shared inline stroke icons (SF Symbols-like): 24px grid, 1.75px stroke,
 * round caps and joins, `currentColor`. Used by the message context menu and
 * the Settings rows so both share one visual language.
 */
export type GramIconName =
  | "reply"
  | "forward"
  | "select"
  | "copy"
  | "edit"
  | "info"
  | "star"
  | "delete"
  | "more"
  | "moreVertical"
  | "smile"
  | "monitor"
  | "phone"
  | "search"
  | "qr"
  | "devices"
  | "account"
  | "chats"
  | "bell"
  | "storage"
  | "help"
  | "invite"
  | "logout"
  | "login"
  | "theme"
  | "keyboard"
  | "check"
  | "plus"
  | "chevron"
  | "back"
  | "share"
  | "doc"
  | "external"
  | "lock"
  | "typing"
  | "photo"
  | "hd";

const PATHS: Record<GramIconName, ReactNode> = {
  lock: (
    <>
      <rect x="5" y="10.5" width="14" height="9.5" rx="2.2" />
      <path d="M8.5 10.5V7.8a3.5 3.5 0 0 1 7 0v2.7" />
      <path d="M12 14.3v2" />
    </>
  ),
  typing: (
    <>
      <path d="M5.5 5h13A2.5 2.5 0 0 1 21 7.5v7a2.5 2.5 0 0 1-2.5 2.5H10l-4.5 3.5V17h0A2.5 2.5 0 0 1 3 14.5v-7A2.5 2.5 0 0 1 5.5 5Z" />
      <path d="M8 11h.01M12 11h.01M16 11h.01" />
    </>
  ),
  photo: (
    <>
      <rect x="3.5" y="5" width="17" height="14" rx="2.2" />
      <circle cx="9" cy="10" r="1.6" />
      <path d="m20.5 16-4.8-4.8L7 19" />
    </>
  ),
  hd: (
    <>
      <rect x="3" y="5.5" width="18" height="13" rx="2.2" />
      <path d="M7 9.5v5M10.5 9.5v5M7 12h3.5" />
      <path d="M13.5 9.5v5h1.3a2.5 2.5 0 0 0 0-5h-1.3Z" />
    </>
  ),
  reply: (
    <>
      <path d="M9 7 4 12l5 5" />
      <path d="M4 12h9.5a6.5 6.5 0 0 1 6.5 6.5V19" />
    </>
  ),
  forward: (
    <>
      <path d="m15 7 5 5-5 5" />
      <path d="M20 12h-9.5A6.5 6.5 0 0 0 4 18.5V19" />
    </>
  ),
  select: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="m8.3 12.3 2.5 2.5 4.9-5.2" />
    </>
  ),
  copy: (
    <>
      <rect x="8.5" y="8.5" width="11" height="11" rx="2.2" />
      <path d="M15.5 5.5A2 2 0 0 0 13.7 4.5H6.5a2 2 0 0 0-2 2v7.2a2 2 0 0 0 1 1.8" />
    </>
  ),
  edit: (
    <>
      <path d="M4.5 19.5h3.2L18.6 8.6a1.8 1.8 0 0 0 0-2.6l-.6-.6a1.8 1.8 0 0 0-2.6 0L4.5 16.3v3.2Z" />
      <path d="m14.2 6.6 3.2 3.2" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11v5" />
      <path d="M12 7.9h.01" />
    </>
  ),
  star: <path d="m12 3.8 2.5 5.1 5.6.8-4 3.9 1 5.6-5.1-2.7-5.1 2.7 1-5.6-4-3.9 5.6-.8L12 3.8Z" />,
  delete: (
    <>
      <path d="M4.5 7h15" />
      <path d="M9.5 7V5.2A1.2 1.2 0 0 1 10.7 4h2.6a1.2 1.2 0 0 1 1.2 1.2V7" />
      <path d="M6.5 7 7.3 19a1.6 1.6 0 0 0 1.6 1.5h6.2a1.6 1.6 0 0 0 1.6-1.5L17.5 7" />
      <path d="M10.2 10.8v6M13.8 10.8v6" />
    </>
  ),
  more: (
    <>
      <path d="M5.5 12h.01" />
      <path d="M12 12h.01" />
      <path d="M18.5 12h.01" />
    </>
  ),
  moreVertical: (
    <>
      <circle cx="12" cy="5.5" r="1" fill="currentColor" />
      <circle cx="12" cy="12" r="1" fill="currentColor" />
      <circle cx="12" cy="18.5" r="1" fill="currentColor" />
    </>
  ),
  smile: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M8.5 14.5a4.5 4.5 0 0 0 7 0" />
      <path d="M9 9.5h.01M15 9.5h.01" />
    </>
  ),
  monitor: (
    <>
      <rect x="3" y="4" width="18" height="12.5" rx="2" />
      <path d="M8.5 20h7M12 16.5V20" />
    </>
  ),
  phone: (
    <>
      <rect x="6.5" y="2.5" width="11" height="19" rx="2.2" />
      <path d="M11 18.5h2" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="m20 20-4.2-4.2" />
    </>
  ),
  qr: (
    <>
      <rect x="4" y="4" width="6" height="6" rx="1.2" />
      <rect x="14" y="4" width="6" height="6" rx="1.2" />
      <rect x="4" y="14" width="6" height="6" rx="1.2" />
      <path d="M14 14h2.5v2.5H14zM17.5 17.5H20V20h-2.5zM14 20h.5M20 14h.01" />
    </>
  ),
  devices: (
    <>
      <rect x="3.5" y="5" width="12" height="9" rx="1.6" />
      <path d="M2.5 17.5h11" />
      <rect x="16" y="9" width="4.5" height="10.5" rx="1.2" />
    </>
  ),
  account: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <circle cx="12" cy="10" r="3" />
      <path d="M6.3 18.2a6.2 6.2 0 0 1 11.4 0" />
    </>
  ),
  chats: (
    <path d="M12 4.5c-4.7 0-8.5 3.1-8.5 7 0 2.1 1.1 4 2.9 5.3-.2 1-.8 2-1.7 2.7 1.6.1 3.1-.4 4.3-1.3.9.3 1.9.4 3 .4 4.7 0 8.5-3.1 8.5-7s-3.8-7.1-8.5-7.1Z" />
  ),
  bell: (
    <>
      <path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 1.5h-15L6 16.5Z" />
      <path d="M10 20a2.1 2.1 0 0 0 4 0" />
    </>
  ),
  storage: (
    <>
      <path d="M4 7.5c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3Z" />
      <path d="M4 7.5v9c0 1.7 3.6 3 8 3s8-1.3 8-3v-9" />
      <path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3" />
    </>
  ),
  help: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M9.6 9.6a2.5 2.5 0 0 1 4.8.9c0 1.7-2.4 2-2.4 3.5" />
      <path d="M12 17h.01" />
    </>
  ),
  invite: (
    <>
      <circle cx="10" cy="8.5" r="3.5" />
      <path d="M3.8 19.5a6.2 6.2 0 0 1 12.4 0" />
      <path d="M18.5 8v6M15.5 11h6" />
    </>
  ),
  logout: (
    <>
      <path d="M10 4.5H6.5A1.5 1.5 0 0 0 5 6v12a1.5 1.5 0 0 0 1.5 1.5H10" />
      <path d="M15 8.5 18.5 12 15 15.5M18.5 12H9.5" />
    </>
  ),
  login: (
    <>
      <path d="M14 4.5h3.5A1.5 1.5 0 0 1 19 6v12a1.5 1.5 0 0 1-1.5 1.5H14" />
      <path d="m10.5 8.5 3.5 3.5-3.5 3.5M14 12H4.5" />
    </>
  ),
  theme: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 3.5v17a8.5 8.5 0 0 0 0-17Z" />
    </>
  ),
  keyboard: (
    <>
      <rect x="3" y="6.5" width="18" height="11" rx="2" />
      <path d="M7 10h.01M10.3 10h.01M13.7 10h.01M17 10h.01M8 14h8" />
    </>
  ),
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  plus: <path d="M12 5v14M5 12h14" />,
  chevron: <path d="m9.5 6 6 6-6 6" />,
  back: <path d="m14.5 6-6 6 6 6" />,
  share: (
    <>
      <path d="M12 15V4" />
      <path d="m8 7.5 4-4 4 4" />
      <path d="M6 11H5.5A1.5 1.5 0 0 0 4 12.5v6A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5v-6a1.5 1.5 0 0 0-1.5-1.5H18" />
    </>
  ),
  doc: (
    <>
      <path d="M7 3.5h6.5L18 8v12.5H7V3.5Z" />
      <path d="M13.5 3.5V8H18" />
    </>
  ),
  external: (
    <>
      <path d="M14 4.5h5.5V10" />
      <path d="M19.5 4.5 11 13" />
      <path d="M17 14v4.5A1.5 1.5 0 0 1 15.5 20h-9A1.5 1.5 0 0 1 5 18.5v-9A1.5 1.5 0 0 1 6.5 8H11" />
    </>
  ),
};

export function GramIcon({
  name,
  size = 20,
  className,
}: {
  name: GramIconName;
  size?: number;
  className?: string;
}) {
  return (
    <svg
      className={className ? `gram-icon ${className}` : "gram-icon"}
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {PATHS[name]}
    </svg>
  );
}
