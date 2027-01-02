import { Fragment, useEffect, useState, type ReactNode } from "react";
import { useRuntime } from "./RuntimeProvider.js";
import { useSession } from "../state/session.js";
import { createMessagingApi } from "../lib/messaging-api.js";
import { configureBlocks, isBlockedIn, refreshBlocks, setBlocked, useBlocks } from "../lib/blocks-store.js";
import { parseAccountId } from "../lib/account.js";
import type { ChatBubble } from "../lib/chat-service.js";

export function useBlocksSync() {
  const runtime = useRuntime();
  const accountId = useSession((s) => s.session?.accountId ?? null);
  useEffect(() => {
    configureOnce(runtime.apiUrl);
  }, [runtime.apiUrl]);
  useEffect(() => {
    if (!accountId) return;
    void refreshBlocks(accountId);
    const off = runtime.chat.onRealtime(() => {
      if (useSession.getState().session?.accountId === accountId) void refreshBlocks(accountId);
    });
    const onFocus = () => {
      if (useSession.getState().session?.accountId === accountId) void refreshBlocks(accountId);
    };
    window.addEventListener("focus", onFocus);
    return () => {
      off();
      window.removeEventListener("focus", onFocus);
    };
  }, [accountId, runtime]);
}

let configuredFor: string | null | undefined;
function configureOnce(apiUrl: string | null) {
  if (configuredFor === apiUrl) return;
  configuredFor = apiUrl;
  configureBlocks(createMessagingApi({ baseUrl: apiUrl }));
}

export function BlockButton({ accountId, className = "ghost compact" }: { accountId: string; className?: string }) {
  const blocks = useBlocks();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!blocks.enabled || !blocks.accountId || blocks.accountId === accountId || !parseAccountId(accountId).ok) return null;
  const self = blocks.accountId;
  const blocked = blocks.blocked.has(accountId);
  return (
    <>
      <button
        type="button"
        className={className}
        disabled={busy}
        aria-pressed={blocked}
        onClick={() => {
          setBusy(true);
          setError("");
          void setBlocked(self, accountId, !blocked)
            .catch(() => setError(blocked ? "Couldn't unblock. Try again." : "Couldn't block. Try again."))
            .finally(() => setBusy(false));
        }}
      >
        {blocked ? "Unblock" : "Block"}
      </button>
      {error ? (
        <span className="hint err" role="alert">
          {error}
        </span>
      ) : null}
    </>
  );
}

export function BlockedDmNotice({ accountId }: { accountId: string }) {
  const blocks = useBlocks();
  if (!isBlockedIn(blocks, accountId)) return null;
  return (
    <div className="blocked-dm-notice" role="status" data-testid="blocked-dm-notice">
      <p>You blocked {accountId}. Unblock to see this chat again.</p>
      <BlockButton accountId={accountId} />
    </div>
  );
}

export function useIsBlocked(accountId: string | null | undefined): boolean {
  return isBlockedIn(useBlocks(), accountId);
}

type GroupItem =
  | { kind: "message"; bubble: ChatBubble; index: number }
  | { kind: "blocked"; key: string; items: Array<{ bubble: ChatBubble; index: number }> };

export function groupBlockedRuns(messages: readonly ChatBubble[], blocked: ReadonlySet<string>, self: string): GroupItem[] {
  const out: GroupItem[] = [];
  messages.forEach((bubble, index) => {
    const hide = bubble.from !== self && !bubble.systemEvent && blocked.has(bubble.from);
    if (!hide) {
      out.push({ kind: "message", bubble, index });
      return;
    }
    const last = out[out.length - 1];
    if (last && last.kind === "blocked") last.items.push({ bubble, index });
    else out.push({ kind: "blocked", key: bubble.id ?? `${bubble.from}-${index}`, items: [{ bubble, index }] });
  });
  return out;
}

export function BlockedRun({ count, children }: { count: number; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="blocked-run" data-testid="blocked-run">
      <button type="button" className="blocked-run-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        Blocked user · {count} {count === 1 ? "message" : "messages"}
      </button>
      {open ? <div className="blocked-run-items">{children}</div> : null}
    </div>
  );
}

export function BlockedAccountsSection() {
  const blocks = useBlocks();
  if (!blocks.enabled || !blocks.accountId) return null;
  const list = [...blocks.blocked].sort();
  return (
    <section className="ios-group-wrap" id="blocked-accounts" data-testid="blocked-accounts">
      <h2 className="ios-group-title">Blocked accounts</h2>
      <div className="ios-group">
        {list.length === 0 ? (
          <div className="ios-row ios-row-static">
            <span className="ios-row-text">
              <span className="ios-row-label">No blocked accounts</span>
            </span>
          </div>
        ) : (
          list.map((account) => (
            <div className="ios-row ios-row-static" key={account}>
              <span className="ios-row-text">
                <span className="ios-row-label">{account}</span>
              </span>
              <BlockButton accountId={account} />
            </div>
          ))
        )}
      </div>
      <p className="ios-group-footer">Blocked accounts are hidden on this device only. Blocking is not enforced by the server yet.</p>
    </section>
  );
}

export function BlockAwareGroupMessages({
  messages,
  renderMessage,
}: {
  messages: readonly ChatBubble[];
  renderMessage: (bubble: ChatBubble, index: number) => ReactNode;
}) {
  const blocks = useBlocks();
  const self = useSession((s) => s.session?.accountId ?? "");
  const items = groupBlockedRuns(messages, blocks.enabled ? blocks.blocked : new Set<string>(), self);
  return (
    <>
      {items.map((item) =>
        item.kind === "message" ? (
          <Fragment key={item.bubble.id ?? `${item.bubble.from}-${item.index}`}>
            {renderMessage(item.bubble, item.index)}
          </Fragment>
        ) : (
          <BlockedRun key={`blocked-${item.key}`} count={item.items.length}>
            {item.items.map(({ bubble, index }) => (
              <Fragment key={bubble.id ?? `${bubble.from}-${index}`}>{renderMessage(bubble, index)}</Fragment>
            ))}
          </BlockedRun>
        ),
      )}
    </>
  );
}
