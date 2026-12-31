
/** Round scroll-to-latest button floating above the composer, with an unread badge. */
export function ScrollDownCaret({
  visible,
  unread,
  onClick,
}: {
  visible: boolean;
  unread: number;
  onClick: () => void;
}) {
  if (!visible) return null;
  const label =
    unread > 0
      ? `Scroll to latest messages, ${unread} new`
      : "Scroll to latest messages";
  return (
    <button
      type="button"
      className="scroll-down-caret"
      data-testid="scroll-down-caret"
      aria-label={label}
      title="Scroll to latest messages"
      onClick={onClick}
    >
      <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
        <path
          d="m6 9.5 6 6 6-6"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      {unread > 0 ? (
        <span className="scroll-down-badge" data-testid="scroll-down-badge" aria-hidden="true">
          {unread > 99 ? "99+" : unread}
        </span>
      ) : null}
    </button>
  );
}
