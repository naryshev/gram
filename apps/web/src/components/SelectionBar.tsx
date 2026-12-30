export function SelectionBar({
  count,
  onDelete,
}: {
  count: number;
  onDelete(): void;
}) {
  return (
    <div className="selection-bar-wrap" data-testid="selection-bar">
      <div className="selection-bar" role="toolbar" aria-label="Selected messages actions">
        <button
          type="button"
          className="selection-bar-trash"
          aria-label={`Delete ${count} selected ${count === 1 ? "message" : "messages"}`}
          disabled={count === 0}
          onClick={onDelete}
        >
          <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
            <path
              fill="none"
              stroke="currentColor"
              strokeWidth="1.9"
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M4 7h16M9.5 7V5a1.5 1.5 0 0 1 1.5-1.5h2A1.5 1.5 0 0 1 14.5 5v2M6.5 7l1 12.5A1.5 1.5 0 0 0 9 21h6a1.5 1.5 0 0 0 1.5-1.5L17.5 7M10 11v6M14 11v6"
            />
          </svg>
        </button>
        <span className="selection-bar-count" aria-live="polite">
          {count} Selected
        </span>
      </div>
    </div>
  );
}
