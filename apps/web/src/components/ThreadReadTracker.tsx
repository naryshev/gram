import { useEffect, useLayoutEffect, useRef } from "react";
import { useLocation } from "react-router";
import { groupThreadKey, useSession } from "../state/session.js";
import { useSplashRelease } from "../state/splash-release.js";
import { CHAT_STATE_EVENT } from "../lib/chat-state-sync.js";

/** Persist reading for the conversation currently shown by the router. */
export function ThreadReadTracker() {
  const location = useLocation();
  const accountId = useSession((state) => state.session?.accountId ?? null);
  const groups = useSession((state) => state.groups);
  const communities = useSession((state) => state.communities);
  const released = useSplashRelease((state) => state.splashReleased);

  let threadKey = "";
  const parts = location.pathname
    .split("/")
    .filter(Boolean)
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
  if (parts.length === 2 && parts[0] === "chats" && /^0\.0\.[0-9]{1,19}$/.test(parts[1]!)) {
    threadKey = parts[1]!;
  } else if (parts.length === 2 && parts[0] === "groups") {
    threadKey = groupThreadKey(parts[1]!);
  } else if (parts.length === 3 && parts[0] === "servers") {
    const channelId = parts[2]!;
    const channel = communities
      .find((community) => community.id === parts[1])
      ?.channels.find((item) => item.id === channelId);
    threadKey = groupThreadKey(
      channel?.groupId ?? groups.find((g) => g.id === channelId)?.id ?? channelId,
    );
  }

  const messages = useSession((state) => (threadKey ? state.threads[threadKey] : undefined));
  const view =
    accountId && released && threadKey ? JSON.stringify([accountId, threadKey, location.key]) : "";
  const opened = useRef("");

  useLayoutEffect(() => {
    if (!view) {
      opened.current = "";
      return;
    }
    const entering = opened.current !== view;
    if (document.visibilityState === "hidden") return;
    opened.current = view;
    useSession.getState().markThreadRead(threadKey, entering);
  }, [view, threadKey, messages]);

  useEffect(() => {
    if (!view) return;
    // The first server snapshot can arrive after the chat was opened.
    const onApplied = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== accountId) return;
      if (document.visibilityState === "hidden") return;
      opened.current = view;
      useSession.getState().markThreadRead(threadKey, true);
      window.removeEventListener(CHAT_STATE_EVENT, onApplied);
    };
    window.addEventListener(CHAT_STATE_EVENT, onApplied);
    return () => window.removeEventListener(CHAT_STATE_EVENT, onApplied);
  }, [view, threadKey, accountId]);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== "visible" || !view) return;
      const entering = opened.current !== view;
      opened.current = view;
      useSession.getState().markThreadRead(threadKey, entering);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [view, threadKey]);

  return null;
}
