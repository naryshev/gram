import { useState, type ReactNode } from "react";
import { useShell } from "../state/shell.js";
import { VerifiedMark } from "./VerifiedMark.js";

export function ThreadHeader({
  avatar,
  title,
  subtitle,
  verified = false,
  showInspector = true,
}: {
  avatar: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  verified?: boolean;
  showInspector?: boolean;
}) {
  const inspectorOpen = useShell((state) => state.inspectorOpen);
  const toggleInspector = useShell((state) => state.toggleInspector);
  const threadQuery = useShell((state) => state.threadQuery);
  const setThreadQuery = useShell((state) => state.setThreadQuery);
  const [searchOpen, setSearchOpen] = useState(false);

  return (
    <header className="thread-header">
      <div className="thread-header-id">
        {avatar}
        <div>
          <div className="thread-header-title">
            <strong>{title}</strong>
            {verified ? <VerifiedMark /> : null}
          </div>
          {subtitle ? <p className="note">{subtitle}</p> : null}
        </div>
      </div>
      <div className="thread-header-actions">
        {searchOpen ? (
          <input
            className="thread-search"
            value={threadQuery}
            onChange={(event) => setThreadQuery(event.target.value)}
            aria-label="Search messages"
            placeholder="Search messages"
          />
        ) : null}
        <button
          className="icon-btn"
          type="button"
          aria-label={searchOpen ? "Hide message search" : "Search messages"}
          aria-pressed={searchOpen}
          onClick={() => {
            setSearchOpen((open) => {
              if (open) setThreadQuery("");
              return !open;
            });
          }}
        >
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <path
              fill="currentColor"
              d="M10.5 4a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13Zm0 2a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9Zm8.2 12.3-3.2-3.2 1.4-1.4 3.2 3.2-1.4 1.4Z"
            />
          </svg>
        </button>
        {showInspector ? (
          <button
            className="icon-btn"
            type="button"
            aria-label="Open inspector"
            aria-expanded={inspectorOpen}
            aria-controls="conversation-inspector"
            onClick={() => toggleInspector()}
          >
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
              <path
                fill="currentColor"
                d="M11 7h2v2h-2V7Zm0 4h2v6h-2v-6Zm1-9a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z"
              />
            </svg>
          </button>
        ) : null}
      </div>
    </header>
  );
}
