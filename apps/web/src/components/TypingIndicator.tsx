import { useCallback, useSyncExternalStore, type ReactNode } from "react";
import { useRuntime } from "./RuntimeProvider.js";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { useSession } from "../state/session.js";
import { formatHandle } from "../lib/handles.js";
import { viewProfile } from "../lib/profile.js";
import { typingLabel } from "../lib/typing.js";

const noopSubscribe = () => () => {};
const noService = () => null;
const EMPTY: readonly string[] = [];

function useName(account: string | undefined): string {
  const profile = useWalletProfile(account);
  const cached = useSession((state) => (account ? state.profiles[account] : undefined));
  if (!account) return "";
  return formatHandle(viewProfile(account, profile.data ?? cached ?? null).displayName);
}

function Single({ account }: { account: string }) {
  const name = useName(account);
  return <>{typingLabel([account], () => name)}</>;
}

function Pair({ first, second }: { first: string; second: string }) {
  const a = useName(first);
  const b = useName(second);
  return <>{typingLabel([first, second], (account) => (account === first ? a : b))}</>;
}

export function useTypingIndicators() {
  const runtime = useRuntime();
  const chat = runtime.chat;
  const subscribe = useCallback(
    (listener: () => void) => chat.subscribeTypingSession?.(listener) ?? (() => {}),
    [chat],
  );
  const getSnapshot = useCallback(() => chat.getTypingIndicators?.() ?? null, [chat]);
  return useSyncExternalStore(
    chat.subscribeTypingSession ? subscribe : noopSubscribe,
    chat.getTypingIndicators ? getSnapshot : noService,
  );
}

export function TypingIndicator({
  threadKey,
  fallback = null,
  header = false,
}: {
  threadKey: string;
  fallback?: ReactNode;
  header?: boolean;
}) {
  const typing = useTypingIndicators();
  const subscribe = useCallback(
    (listener: () => void) => typing?.subscribe(listener) ?? (() => {}),
    [typing],
  );
  const snapshot = useCallback(() => typing?.get(threadKey) ?? EMPTY, [typing, threadKey]);
  const accounts = useSyncExternalStore(subscribe, snapshot);
  if (accounts.length === 0) return <>{fallback}</>;
  const content =
    accounts.length > 2 ? (
      typingLabel(accounts, (a) => a)
    ) : accounts.length === 2 ? (
      <Pair first={accounts[0]!} second={accounts[1]!} />
    ) : (
      <Single account={accounts[0]!} />
    );
  return header ? (
    <p className="note typing-indicator" role="status">
      {content}
    </p>
  ) : (
    <span className="typing-indicator">{content}</span>
  );
}
