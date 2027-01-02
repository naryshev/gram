import { MAX_GROUP_ACCOUNTS } from "@gram/protocol";
import { useThreadScroll } from "../hooks/useThreadScroll.js";
import { ThreadLog } from "../components/ThreadLog.js";
import { Fragment, useEffect, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { AttachmentBubble } from "../components/AttachmentControls.js";
import { ThreadAvatar } from "../components/ConversationSidebar.js";
import { DeleteMessagesSheet } from "../components/DeleteMessagesSheet.js";
import { MessageComposer } from "../components/MessageComposer.js";
import { MessageEditBar } from "../components/MessageEditBar.js";
import { MessageInfoDialog } from "../components/MessageInfoDialog.js";
import { MessageRow, MessageTimeSeparator } from "../components/MessageRow.js";
import { SelectionBar } from "../components/SelectionBar.js";
import { useMessageActions } from "../hooks/useMessageActions.js";
import { useRuntime } from "../components/RuntimeProvider.js";
import { useSplashRelease } from "../state/splash-release.js";
import { ThreadHeader } from "../components/ThreadHeader.js";
import { GroupInvitePanel } from "../components/GroupInvitePanel.js";
import { GroupShareSheet } from "../components/GroupShareSheet.js";
import { GramIcon } from "../components/GramIcons.js";
import { isGroupAdmin, resolveGroupDisplay } from "../lib/group-settings.js";
import { isPhantomSelfGroup, parseMemberAccounts } from "../lib/groups.js";
import { groupThreadKey, useSession } from "../state/session.js";
import { useShell } from "../state/shell.js";
import type { ChatBubble } from "../lib/chat-service.js";

const EMPTY_BUBBLES: ChatBubble[] = [];

export function GroupsPage() {
  const { groupId } = useParams();
  const navigate = useNavigate();
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const groupSettings = useSession((state) => state.groupSettings);
  const sessionGroups = useSession((state) => state.groups);
  const threadActivity = useSession((state) => state.threadActivity);
  const [name, setName] = useState("");
  const [memberDraft, setMemberDraft] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const mergeThread = useSession((state) => state.mergeThread);
  const appendMessage = useSession((state) => state.appendMessage);
  const allGroups = sessionGroups.length > 0 ? sessionGroups : runtime.chat.listGroups();
  const groups = allGroups.filter(
    (group) => group.kind === "group" && !isPhantomSelfGroup(group, session?.accountId),
  );
  const group = groupId
    ? (groups.find((item) => item.id === groupId) ??
      allGroups.find((item) => item.id === groupId))
    : null;
  const threadKey = group ? groupThreadKey(group.id) : "";
  const bubbles = useSession((state) =>
    threadKey ? (state.threads[threadKey] ?? EMPTY_BUBBLES) : EMPTY_BUBBLES,
  );
  const threadQuery = useShell((state) => state.threadQuery);
  const visibleBubbles = bubbles.filter((bubble) => {
    const needle = threadQuery.trim().toLowerCase();
    if (!needle) return true;
    return `${bubble.text ?? ""} ${bubble.attachment?.name ?? ""} ${bubble.systemEvent?.text ?? ""}`
      .toLowerCase()
      .includes(needle);
  });

  const splashReleased = useSplashRelease((state) => state.splashReleased);
  useEffect(() => {
    if (!session || !group || !splashReleased) return;
    let cancelled = false;
    let running = false;
    let rerun = false;
    const key = groupThreadKey(group.id);
    const tick = async () => {
      if (running) {
        rerun = true;
        return;
      }
      running = true;
      try {
        do {
          rerun = false;
          await runtime.chat.pollInbox();
          const loaded = await runtime.chat.loadGroupThread(group.id);
          if (!cancelled && loaded.length > 0) mergeThread(key, loaded);
        } while (rerun && !cancelled);
      } finally {
        running = false;
      }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 4000);
    const unsubscribe = runtime.chat.onRealtime(() => {
      void tick();
    });
    const unsubscribeMessage = runtime.chat.onThreadMessage?.((threadKey, bubble) => {
      if (cancelled || threadKey !== key) return;
      mergeThread(key, [bubble]);
    });
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      unsubscribe();
      unsubscribeMessage?.();
    };
  }, [group, mergeThread, runtime.chat, session, splashReleased]);

  const memberCount = group?.members.length ?? 0;

  const msgActions = useMessageActions(group ? groupThreadKey(group.id) : null, visibleBubbles);
  const threadScroll = useThreadScroll({
    threadKey: threadKey || null,
    messages: visibleBubbles,
    selfId: session?.accountId,
  });

  if (!session) {
    return (
      <section className="card stack">
        <h2>Connect to open groups</h2>
        <Link className="btn" to="/connect">
          Connect a wallet
        </Link>
      </section>
    );
  }

  const current = session;

  async function create(event: FormEvent) {
    event.preventDefault();
    const members = memberDraft.split(/[\s,]+/).filter(Boolean);
    const parsed = parseMemberAccounts(members, current.accountId);
    if (!parsed.ok) {
      setError(true);
      setMessage(parsed.message);
      return;
    }
    setBusy(true);
    try {
      const created = await runtime.chat.createGroup(name, parsed.members);
      setError(false);
      setMessage(`Created ${created.name}.`);
      navigate(`/groups/${created.id}`);
    } catch (cause) {
      setError(true);
      setMessage(cause instanceof Error ? cause.message : "Could not create that group.");
    } finally {
      setBusy(false);
    }
  }

  if (group) {
    const display = resolveGroupDisplay(group, groupSettings[group.id]);
    // Community group chats (attached groups and General) use the header share sheet
    // instead of the inline "Invite people" panel.
    const communityGroup =
      Boolean(group.serverId) && group.kind === "group" && !group.isAnnouncement;
    const canShare = communityGroup && isGroupAdmin(group, current.accountId);
    const subtitle = display.about
      ? `${memberCount} members · ${display.about}`
      : `${memberCount} members`;
    return (
      <div className="stage-stack chat-stage">
        <section className="pane" aria-label={`Group ${display.name}`}>
          <ThreadHeader
            typingThreadKey={threadKey}
            avatar={<ThreadAvatar imageUrl={display.avatarDataUrl} label={display.name} />}
            title={display.name}
            subtitle={subtitle}
            selectionMode={msgActions.selectionMode}
            onExitSelection={msgActions.exitSelection}
            actions={
              communityGroup && canShare ? (
                <button
                  className="icon-btn"
                  type="button"
                  aria-label="Share group"
                  aria-haspopup="dialog"
                  aria-expanded={shareOpen}
                  onClick={() => setShareOpen(true)}
                >
                  <GramIcon name="share" size={20} />
                </button>
              ) : null
            }
          />
          <ThreadLog
            logRef={threadScroll.logRef}
            showScrollDown={threadScroll.showScrollDown}
            unreadBelow={threadScroll.unreadBelow}
            onJumpToLatest={threadScroll.jumpToLatest}
            className="log"
            role="log"
            tabIndex={0}
            aria-label="Group messages"
          >
            <p className="encrypt-pill">Messages are end-to-end encrypted</p>
            {runtime.chat.hasUndecryptableMessages?.(threadKey) ||
            (visibleBubbles.length === 0 && (threadActivity[threadKey]?.messageCount ?? 0) > 0) ? (
              <p className="encrypt-pill undecryptable-notice" role="status">
                Messages from before this device was linked can&apos;t be shown
              </p>
            ) : null}
            {!communityGroup && group.members.length <= 1 && group.owner === current.accountId ? (
              <GroupInvitePanel group={group} accountId={current.accountId} />
            ) : null}
            {visibleBubbles.map((bubble, index) => (
              <Fragment key={bubble.id ?? `${bubble.from}-${index}`}>
                <MessageTimeSeparator messages={visibleBubbles} index={index} />
                <MessageRow
                threadKey={threadKey}
                message={bubble}
                mine={bubble.from === current.accountId}
                actions={msgActions.callbacks}
                selectionMode={msgActions.selectionMode}
                selected={msgActions.isSelected(bubble)}
                onToggleSelect={msgActions.toggleSelect}
              >
                {bubble.attachment ? (
                  <AttachmentBubble message={bubble} mine={bubble.from === current.accountId} />
                ) : (
                  <div className={`bubble${bubble.from === current.accountId ? " me" : ""}`}>
                    {bubble.text}
                  </div>
                )}
              </MessageRow>
              </Fragment>
            ))}
          </ThreadLog>
          {msgActions.editingMessage ? (
            <MessageEditBar
              message={msgActions.editingMessage}
              busy={msgActions.editBusy}
              error={msgActions.actionError}
              onCancel={msgActions.cancelEdit}
              onSave={msgActions.saveEdit}
            />
          ) : msgActions.selectionMode ? (
            <SelectionBar
              count={msgActions.selectedMessages.length}
              onDelete={msgActions.openDeleteSelected}
            />
          ) : (
            <MessageComposer
              key={group.id}
              conversationId={group.id}
              typingThreadKey={threadKey}
              placeholder="Type a message"
              inputAriaLabel="Group message"
              disabled={busy}
              allowPayment={false}
              balanceTinybars={null}
              onSendText={async (text) => {
                const target = group.id;
                const sent = await runtime.chat.sendGroupText(target, text);
                appendMessage(groupThreadKey(target), sent ?? { from: current.accountId, text });
              }}
              onSendAttachment={async (file, onProgress) => {
                const target = group.id;
                const sent = await runtime.chat.sendAttachment(
                  { kind: "group", groupId: target },
                  file,
                  onProgress,
                );
                appendMessage(groupThreadKey(target), sent);
              }}
            />
          )}
          {shareOpen && communityGroup && canShare ? (
            <GroupShareSheet
              group={group}
              accountId={current.accountId}
              onClose={() => setShareOpen(false)}
            />
          ) : null}
          <DeleteMessagesSheet
            messages={msgActions.deleteSheetMessages}
            canDeleteForEveryone={msgActions.canDeleteSheetForEveryone}
            busy={msgActions.deleteBusy}
            onDeleteForEveryone={msgActions.confirmDeleteForEveryone}
            onDeleteForMe={msgActions.confirmDeleteForMe}
            onClose={msgActions.closeDeleteSheet}
          />
          <MessageInfoDialog
            message={msgActions.infoMessage}
            threadKey={threadKey}
            onClose={msgActions.closeInfo}
          />
        </section>
      </div>
    );
  }

  return (
    <div className="stage-stack">
      <section className="card stack">
        <h2>Create a group</h2>
        <p>
          Groups hold up to {MAX_GROUP_ACCOUNTS} accounts. Member IDs are optional and must be
          native <strong>0.0.x</strong> accounts. Wallet names stay display-only beside the verified
          ID. You can invite people after the group is created.
        </p>
        <form className="stack" onSubmit={(event) => void create(event)}>
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            aria-label="Group name"
            placeholder="Group name"
          />
          <input
            value={memberDraft}
            onChange={(event) => setMemberDraft(event.target.value)}
            aria-label="Group member account IDs"
            placeholder="Optional: 0.0.12345 0.0.67890 (or invite later)"
          />
          <button className="btn" type="submit" disabled={busy}>
            Create group
          </button>
        </form>
        <p className={error ? "hint err" : "hint"} role={error ? "alert" : "status"}>
          {message}
        </p>
      </section>

      {groupId && !group ? (
        <p className="hint err" role="alert">
          That group is not on this device.
        </p>
      ) : null}
    </div>
  );
}
