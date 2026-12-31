import type { HTMLAttributes, ReactNode, RefObject } from "react";
import { ScrollDownCaret } from "./ScrollDownCaret.js";

/**
 * Message log plus the floating scroll-to-latest caret. The shell takes the
 * log's place in the pane's flex column so the caret sits just above the composer.
 */
export function ThreadLog({
  logRef,
  showScrollDown,
  unreadBelow,
  onJumpToLatest,
  children,
  ...logProps
}: HTMLAttributes<HTMLDivElement> & {
  logRef: RefObject<HTMLDivElement | null>;
  showScrollDown: boolean;
  unreadBelow: number;
  onJumpToLatest: () => void;
  children: ReactNode;
}) {
  return (
    <div className="log-shell">
      <div ref={logRef} {...logProps}>
        {children}
      </div>
      <ScrollDownCaret visible={showScrollDown} unread={unreadBelow} onClick={onJumpToLatest} />
    </div>
  );
}
