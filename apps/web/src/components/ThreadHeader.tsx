import "../styles/thread-polish.css";
import { useState, type ReactNode } from "react";
import { Link } from "react-router";
import { parseAccountId } from "../lib/account.js";
import { useShell } from "../state/shell.js";
import { VerifiedMark } from "./VerifiedMark.js";
import { useMobileThreadBack } from "./MobileThreadContext.js";
import { TypingIndicator } from "./TypingIndicator.js";
import { GramIcon } from "./GramIcons.js";

export function ThreadHeader({
  avatar,
  title,
  subtitle,
  typingThreadKey,
  verified = false,
  showInspector = true,
  profileAccountId,
  profileLabel,
  selectionMode = false,
  onExitSelection,
  backTo = "/chats",
  actions,
}: {
  avatar: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  typingThreadKey?: string;
  verified?: boolean;
  showInspector?: boolean;
  profileAccountId?: string;
  profileLabel?: string;
  selectionMode?: boolean;
  onExitSelection?: () => void;
  backTo?: string;
  /** Extra header buttons rendered before search (e.g. community group share). */
  actions?: ReactNode;
}) {
  const inspectorOpen = useShell((state) => state.inspectorOpen);
  const toggleInspector = useShell((state) => state.toggleInspector);
  const threadQuery = useShell((state) => state.threadQuery);
  const setThreadQuery = useShell((state) => state.setThreadQuery);
  const openProfileCard = useShell((state) => state.openProfileCard);
  const mobileThreadBack = useMobileThreadBack();
  const [searchOpen, setSearchOpen] = useState(false);
  const typingHeader = typingThreadKey ? (
    <TypingIndicator
      threadKey={typingThreadKey}
      header
      fallback={subtitle ? <p className="note">{subtitle}</p> : null}
    />
  ) : subtitle ? (
    <p className="note">{subtitle}</p>
  ) : null;
  const parsedProfile = profileAccountId ? parseAccountId(profileAccountId) : null;
  const canOpenProfile = Boolean(parsedProfile?.ok) && !selectionMode;

  return (
    <header className="thread-header">
      {!selectionMode ? (
        <Link
          className="icon-btn thread-back"
          to={backTo}
          aria-label={backTo === "/chats" ? "Back to chats" : "Back"}
          onClick={(event) => {
            if (
              event.metaKey ||
              event.ctrlKey ||
              event.shiftKey ||
              event.altKey ||
              event.button !== 0
            ) {
              return;
            }
            mobileThreadBack?.(event);
          }}
        >
          <GramIcon name="back" size={18} />
        </Link>
      ) : null}
      <div className="thread-header-id">
        {canOpenProfile ? (
          <button
            className="thread-header-profile"
            type="button"
            aria-label={`Open profile for ${profileLabel ?? String(title)}`}
            onClick={() => {
              if (parsedProfile?.ok) openProfileCard(parsedProfile.accountId);
            }}
          >
            {avatar}
            <div className="thread-header-copy">
              <div className="thread-header-title">
                <strong>{title}</strong>
                {verified ? <VerifiedMark tone="gold" /> : null}
              </div>
              {typingHeader}
            </div>
          </button>
        ) : (
          <>
            {avatar}
            <div className="thread-header-copy">
              <div className="thread-header-title">
                <strong>{title}</strong>
                {verified ? <VerifiedMark tone="gold" /> : null}
              </div>
              {typingHeader}
            </div>
          </>
        )}
      </div>
      <div className="thread-header-actions">
        {selectionMode ? (
          <button
            type="button"
            className="icon-btn selection-exit-btn"
            aria-label="Exit selection mode"
            onClick={onExitSelection}
          >
            ✕
          </button>
        ) : (
          <>
            {actions}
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
              <GramIcon name="search" size={18} />
            </button>
            {showInspector ? (
              <button
                className="icon-btn"
                type="button"
                aria-label="Conversation details"
                aria-expanded={inspectorOpen}
                aria-controls="conversation-inspector"
                onClick={() => toggleInspector()}
              >
                <GramIcon name="info" size={18} />
              </button>
            ) : null}
          </>
        )}
      </div>
    </header>
  );
}
