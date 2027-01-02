import { useRef, type ReactNode } from "react";
import { usePullToRefresh } from "../hooks/usePullToRefresh.js";

/** Mobile-only chat list scroller. The header above it stays fixed. */
export function MobileChatsList({
  children,
  refreshing,
  onRefresh,
}: {
  children: ReactNode;
  refreshing: boolean;
  onRefresh: () => Promise<unknown>;
}) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const pull = usePullToRefresh({ scrollerRef, enabled: true, refreshing, onRefresh });
  const active = pull.state !== "idle";

  return (
    <div
      ref={scrollerRef}
      className="chats-list-scroll"
      data-testid="chats-list-scroll"
      data-pull-state={pull.state}
    >
      {active ? (
        <div
          className="chats-pull-indicator"
          data-testid="chats-pull-indicator"
          aria-hidden="true"
          style={{
            translate: `0 ${pull.pull / 2 - 16}px`,
            opacity: pull.state === "refreshing" ? 1 : pull.progress,
          }}
        >
          <svg
            className={`chats-pull-spinner${pull.state === "refreshing" ? " is-spinning" : ""}`}
            viewBox="0 0 24 24"
            width="24"
            height="24"
            aria-hidden="true"
            focusable="false"
            style={
              pull.state === "pulling"
                ? { rotate: `${Math.round(pull.progress * 270)}deg` }
                : undefined
            }
          >
            <path
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M20 12a8 8 0 1 1-2.34-5.66M20 4v4.5h-4.5"
            />
          </svg>
        </div>
      ) : null}
      <div className="chats-list-content" style={{ translate: `0 ${pull.pull}px` }}>
        {children}
      </div>
    </div>
  );
}
