import { confirmIfFramed, isEmbeddedWindow } from "./FramedConfirm.js";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { INVALID_ACCOUNT_MESSAGE, parseAccountId } from "../lib/account.js";
import { fetchExploreWallet } from "../lib/explore.js";
import { listFriends, mergedFriendsList } from "../lib/friends.js";
import {
  groupInviteOnChange,
  matchingInviteFriends,
  normalizeGroupInviteInput,
  parseGroupInviteTarget,
  type InviteFriend,
} from "../lib/group-invite-input.js";
import { formatInviteExpiryLocal, GROUP_INVITE_EXPIRY_COPY } from "../lib/group-invites.js";
import { PENDING_INVITE_STATUS } from "../lib/group-pending.js";
import type { GroupRecord } from "../lib/groups.js";
import { formatHandle } from "../lib/handles.js";
import type { InviteRecord } from "../lib/servers.js";
import {
  EMPTY_SMART_SEARCH,
  smartSearchOnBlur,
  smartSearchOnFocus,
  type SmartSearchState,
} from "../lib/smart-search.js";
import { useSession } from "../state/session.js";
import { useRuntime } from "./RuntimeProvider.js";

interface GroupInvitePanelProps {
  group: GroupRecord;
  accountId: string;
  compact?: boolean;
}

export function GroupInvitePanel(props: GroupInvitePanelProps) {
  // A draft belongs to one account and one group.
  return <GroupInvitePanelInner key={props.accountId + ":" + props.group.id} {...props} />;
}

function GroupInvitePanelInner({ group, accountId, compact = false }: GroupInvitePanelProps) {
  const runtime = useRuntime();
  const sessionAccount = useSession((state) => state.session?.accountId ?? null);
  const friendRequests = useSession((state) => state.friendRequests);
  const profiles = useSession((state) => state.profiles);
  const [friendsVersion, setFriendsVersion] = useState(0);
  const friends = useMemo(() => {
    const own = sessionAccount === accountId;
    const all = own ? mergedFriendsList(accountId, friendRequests.friends) : listFriends(accountId);
    return all
      .filter(
        (friend) =>
          parseAccountId(friend.accountId).ok &&
          friend.accountId !== accountId &&
          !group.members.includes(friend.accountId),
      )
      .map((friend): InviteFriend => ({
        ...friend,
        displayName: own ? (profiles[friend.accountId]?.displayName ?? null) : null,
      }));
    // friendsVersion refreshes bookmarks saved locally by another view.
  }, [accountId, group.members, sessionAccount, friendRequests.friends, profiles, friendsVersion]);

  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  const [draft, setDraft] = useState<SmartSearchState>(EMPTY_SMART_SEARCH);
  const [textMode, setTextMode] = useState(false);
  const [pendingInvites, setPendingInvites] = useState<string[]>([]);
  const [status, setStatus] = useState("");
  const [error, setError] = useState(false);
  const [linkError, setLinkError] = useState("");
  const [invite, setInvite] = useState<InviteRecord | null>(null);
  const [inviteUrl, setInviteUrl] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const busyRef = useRef(false);
  const mounted = useRef(true);
  const scopeVersion = useRef(0);
  const editVersion = useRef(0);
  const completed = useRef(false);
  const skipFocus = useRef(false);
  const initialSession = useRef(sessionAccount);
  const isOwner = group.owner === accountId;
  const groupMembersKey = group.members.join(",");

  const refreshPending = () => {
    const list = runtime.chat.listPendingGroupMembers?.(group.id) ?? [];
    setPendingInvites((previous) =>
      previous.length === list.length && previous.every((item, index) => item === list[index])
        ? previous
        : [...list],
    );
  };
  const refreshPendingRef = useRef(refreshPending);
  refreshPendingRef.current = refreshPending;

  useEffect(() => {
    refreshPendingRef.current();
  }, [group.id, groupMembersKey]);

  useEffect(() => {
    const chat = runtime.chat;
    const offGroups = chat.onGroups?.(() => refreshPendingRef.current());
    const offRealtime = chat.onRealtime?.(() => refreshPendingRef.current());
    return () => {
      offGroups?.();
      offRealtime?.();
    };
  }, [runtime]);

  useEffect(() => {
    mounted.current = true;
    const unsubscribe = useSession.subscribe((state, previous) => {
      if (state.session?.accountId !== previous.session?.accountId) scopeVersion.current += 1;
    });
    return () => {
      mounted.current = false;
      unsubscribe();
    };
  }, []);

  function beginOperation() {
    const scope = scopeVersion.current;
    return () => {
      const active = useSession.getState().session?.accountId ?? null;
      const sameAccount =
        active === accountId || (active === null && initialSession.current === null && scope === 0);
      return !mounted.current || scope !== scopeVersion.current || !sameAccount;
    };
  }

  const suggestions = suggestionsOpen
    ? matchingInviteFriends(friends, draft.value).slice(0, 6)
    : [];

  function showMemberError(message: string) {
    setError(true);
    setStatus(message);
  }

  function edited(next: SmartSearchState) {
    editVersion.current += 1;
    completed.current = false;
    setDraft(next);
    setLinkError("");
    setError(false);
    setStatus("");
    setActiveIndex(-1);
    setSuggestionsOpen(true);
    setFriendsVersion((version) => version + 1);
  }

  function startBusy() {
    busyRef.current = true;
    setBusy(true);
  }

  function endBusy() {
    busyRef.current = false;
    if (mounted.current) setBusy(false);
  }

  async function resolveTarget(raw: string): Promise<{ accountId: string } | { message: string }> {
    const target = parseGroupInviteTarget(raw, friends);
    if (target.kind === "error") return { message: target.message };
    if (target.kind === "account") return { accountId: target.accountId };
    if (target.friendAccountId && (!target.isHandle || !runtime.apiUrl)) {
      return { accountId: target.friendAccountId };
    }

    const friendFallback = target.friendAccountId;
    if (runtime.apiUrl) {
      try {
        const found = await fetchExploreWallet({
          apiUrl: runtime.apiUrl,
          accountOrHandle: target.name,
        });
        if (found.ok) {
          const parsed = parseAccountId(found.data.account);
          if (!parsed.ok) return { message: parsed.message };
          return { accountId: parsed.accountId };
        }
      } catch (cause) {
        if (!friendFallback) {
          return {
            message:
              cause instanceof Error ? cause.message : "Could not look up that name. Try again.",
          };
        }
      }
    }
    if (friendFallback) return { accountId: friendFallback };

    return {
      message: runtime.apiUrl
        ? `Could not find ${target.name}. Enter a native 0.0.x account ID or choose a friend.`
        : "Name lookup needs the Gram API. Enter a native 0.0.x account ID or choose a friend.",
    };
  }

  async function addMember(raw: string, fromInput: boolean) {
    if (busyRef.current) return;
    if (
      fromInput &&
      completed.current &&
      (normalizeGroupInviteInput(raw) === "" || normalizeGroupInviteInput(raw) === "0.0.")
    ) {
      // A repeated tap after a successful add must not turn success into an error.
      return;
    }

    const isStale = beginOperation();
    const submittedVersion = editVersion.current;
    if (isStale()) return;
    setLinkError("");
    setSuggestionsOpen(false);
    setActiveIndex(-1);

    const target = parseGroupInviteTarget(raw, friends);
    if (target.kind === "error") {
      if (fromInput) setDraft({ value: raw, autoPrefix: false });
      showMemberError(target.message);
      return;
    }

    startBusy();
    if (fromInput && raw !== draft.value) setDraft({ value: raw, autoPrefix: false });
    try {
      const resolved = await resolveTarget(raw);
      if (isStale()) return;
      if ("message" in resolved) {
        if (editVersion.current === submittedVersion) showMemberError(resolved.message);
        return;
      }
      const parsed = parseAccountId(resolved.accountId);
      if (!parsed.ok) {
        showMemberError(parsed.message);
        return;
      }
      // The chat service checks the verified directory binding before adding anyone.
      // A member with no KeyPackage yet becomes a pending invite instead of an error.
      const updated = await runtime.chat.addGroupMembers(group.id, [parsed.accountId], {
        allowPending: true,
      });
      if (isStale()) return;
      refreshPending();
      const invited =
        !updated.members.includes(parsed.accountId) &&
        (runtime.chat.listPendingGroupMembers?.(group.id) ?? []).includes(parsed.accountId);
      if (editVersion.current === submittedVersion) {
        if (fromInput || normalizeGroupInviteInput(draft.value) === parsed.accountId) {
          setDraft(EMPTY_SMART_SEARCH);
          completed.current = fromInput;
        }
        setError(false);
        setStatus(
          invited
            ? `${parsed.accountId}: ${PENDING_INVITE_STATUS}`
            : `Added ${parsed.accountId}.`,
        );
      }
    } catch (cause) {
      if (!isStale() && editVersion.current === submittedVersion) {
        showMemberError(cause instanceof Error ? cause.message : "Could not add that member.");
      }
    } finally {
      endBusy();
    }
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // Use the value the user actually sees, including text inserted by mobile autofill.
    const raw = inputRef.current?.value ?? draft.value;
    await addMember(raw, true);
  }

  async function createLink() {
    if (busyRef.current) return;
    if (isEmbeddedWindow()) {
      const isStale = beginOperation();
      if (isStale()) return;
      if (!(await confirmIfFramed(`Create an invite link for ${group.name}?`))) return;
      if (isStale() || busyRef.current) return;
    }
    const isStale = beginOperation();
    if (isStale()) return;
    setSuggestionsOpen(false);
    setLinkError("");
    if (error) {
      setError(false);
      setStatus("");
    }
    startBusy();
    try {
      const created = await runtime.chat.createGroupInvite(group.id);
      if (isStale()) return;
      setInvite(created.invite);
      setInviteUrl(created.url);
      setCopied(false);
      setError(false);
      setStatus("");
    } catch (cause) {
      if (!isStale()) {
        const message = cause instanceof Error ? cause.message : "";
        setLinkError(
          !message ||
            message.includes("native Hedera account ID") ||
            message === INVALID_ACCOUNT_MESSAGE
            ? "Could not create an invite link."
            : message,
        );
      }
    } finally {
      endBusy();
    }
  }

  async function copyLink() {
    if (!inviteUrl) return;
    try {
      await navigator.clipboard.writeText(inviteUrl);
      if (!mounted.current) return;
      setCopied(true);
      setLinkError("");
    } catch {
      if (!mounted.current) return;
      setCopied(false);
      setLinkError("Copy failed");
    }
  }

  function chooseFriend(friend: InviteFriend) {
    const parsed = parseAccountId(friend.accountId);
    if (!parsed.ok) return;
    setTextMode(false);
    edited({ value: parsed.accountId, autoPrefix: false });
    setSuggestionsOpen(false);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!suggestionsOpen) {
        setSuggestionsOpen(true);
        setActiveIndex(0);
        return;
      }
      if (suggestions.length === 0) return;
      setActiveIndex((index) =>
        event.key === "ArrowDown"
          ? (index + 1) % suggestions.length
          : (index <= 0 ? suggestions.length : index) - 1,
      );
    } else if (event.key === "Enter" && activeIndex >= 0 && suggestions[activeIndex]) {
      event.preventDefault();
      chooseFriend(suggestions[activeIndex]!);
    } else if (event.key === "Escape" && suggestionsOpen) {
      event.stopPropagation();
      setSuggestionsOpen(false);
      setActiveIndex(-1);
    }
  }

  function toggleKeyboard() {
    const next = !textMode;
    setTextMode(next);
    if (next && draft.autoPrefix && draft.value === "0.0.") {
      setDraft(EMPTY_SMART_SEARCH);
    }
    const input = inputRef.current;
    if (input) {
      input.inputMode = next ? "text" : "decimal";
      skipFocus.current = true;
      input.blur();
      input.focus();
      if (next && draft.autoPrefix) {
        setDraft(EMPTY_SMART_SEARCH);
      } else if (!next) {
        setDraft((current) => smartSearchOnFocus(current));
      }
    }
  }
  if (!isOwner) return null;

  return (
    <section
      className={`stack group-invite-panel${compact ? " compact" : ""}`}
      aria-label="Invite people"
      onMouseDown={(event) => {
        // Keep the suggestion list in place until the tapped button receives its click.
        if (
          document.activeElement === inputRef.current &&
          event.target instanceof Element &&
          event.target.closest("button")
        ) {
          event.preventDefault();
        }
      }}
    >
      <h3>Invite people</h3>
      <p className="note">
        Add a native <strong>0.0.x</strong> wallet, a name.hbar, or a friend now, or share a link
        that expires in 3 days.
      </p>

      <form className="stack" onSubmit={(event) => void onSubmit(event)} noValidate>
        <label className="group-field" htmlFor={listId + "-input"}>
          <span>In-app invite</span>
        </label>
        <div className="group-invite-input-row">
          <input
            id={listId + "-input"}
            ref={inputRef}
            type="text"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={suggestions.length > 0}
            aria-controls={suggestions.length > 0 ? listId : undefined}
            aria-activedescendant={
              activeIndex >= 0 && suggestions[activeIndex] ? listId + "-" + activeIndex : undefined
            }
            aria-invalid={error || undefined}
            value={draft.value}
            onChange={(event) => edited(groupInviteOnChange(draft, event.target.value, textMode))}
            onFocus={() => {
              setFriendsVersion((version) => version + 1);
              if (skipFocus.current) {
                skipFocus.current = false;
              } else if (!textMode) {
                setDraft((current) => smartSearchOnFocus(current));
              }
              setSuggestionsOpen(true);
            }}
            onBlur={(event) => {
              const value = event.currentTarget.value;
              setSuggestionsOpen(false);
              setActiveIndex(-1);
              if (draft.autoPrefix && value === draft.value) {
                setDraft(smartSearchOnBlur(draft));
              } else if (value !== draft.value) {
                edited(groupInviteOnChange(draft, value, textMode));
                setSuggestionsOpen(false);
              }
            }}
            onCompositionEnd={(event) => {
              const value = event.currentTarget.value;
              if (value !== draft.value) {
                edited(groupInviteOnChange(draft, value, textMode));
              }
            }}
            onKeyDown={onKeyDown}
            aria-label="Add group member account ID"
            placeholder={textMode ? "name.hbar or friend's name" : "0.0.12345"}
            inputMode={textMode ? "text" : "decimal"}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
          />
          <button
            className="group-invite-keyboard-toggle"
            type="button"
            aria-pressed={textMode}
            aria-label={textMode ? "Use number keyboard" : "Use letter keyboard for names"}
            title={textMode ? "Use number keyboard" : "Use letter keyboard for names"}
            onMouseDown={(event) => event.preventDefault()}
            onClick={toggleKeyboard}
          >
            {textMode ? "123" : "ABC"}
          </button>
        </div>

        {suggestions.length > 0 ? (
          <ul
            id={listId}
            className="group-invite-suggestions"
            role="listbox"
            aria-label="Friend suggestions"
            onBlur={(event) => {
              if (
                event.relatedTarget !== inputRef.current &&
                !event.currentTarget.contains(event.relatedTarget as Node | null)
              ) {
                setSuggestionsOpen(false);
              }
            }}
          >
            {suggestions.map((friend, index) => {
              const label =
                friend.nickname || (friend.displayName ? formatHandle(friend.displayName) : "");
              return (
                <li
                  key={friend.accountId}
                  id={listId + "-" + index}
                  role="option"
                  aria-selected={index === activeIndex}
                  className="group-invite-suggestion"
                  onPointerDown={(event) => event.preventDefault()}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    if (!busy) chooseFriend(friend);
                  }}
                >
                  {label ? <strong>{label}</strong> : null}
                  <span>{friend.accountId}</span>
                </li>
              );
            })}
          </ul>
        ) : null}

        <button className="btn compact" type="submit" disabled={busy}>
          Add member
        </button>
      </form>

      {friends.length > 0 ? (
        <div className="stack" aria-label="Invite from Friends">
          <p className="note">Or pick from Friends</p>
          {friends.map((friend) => (
            <button
              key={friend.accountId}
              className="ghost"
              type="button"
              disabled={busy}
              onClick={() => {
                if (!isEmbeddedWindow()) {
                  void addMember(friend.accountId, false);
                  return;
                }
                const isStale = beginOperation();
                void confirmIfFramed(
                  `Add ${friend.nickname || friend.accountId} to this group?`,
                ).then((ok) => {
                  if (ok && !isStale()) void addMember(friend.accountId, false);
                });
              }}
            >
              Add {friend.nickname || friend.accountId}
            </button>
          ))}
        </div>
      ) : null}

      <div className="stack">
        <button
          className="ghost"
          type="button"
          disabled={busy}
          onClick={(event) => {
            event.preventDefault();
            void createLink();
          }}
        >
          Create invite link
        </button>
        {invite && inviteUrl ? (
          <div className="invite-copy stack">
            <code>{inviteUrl}</code>
            <p className="note">
              {GROUP_INVITE_EXPIRY_COPY}
              {formatInviteExpiryLocal(invite.expiresAt)
                ? ` · ${formatInviteExpiryLocal(invite.expiresAt)}`
                : ""}
            </p>
            <button className="ghost" type="button" onClick={() => void copyLink()}>
              {copied ? "Copied" : "Copy invite"}
            </button>
            <span className="hint" role="status">
              {copied ? "Copied" : ""}
            </span>
          </div>
        ) : null}
      </div>

      {status ? (
        <p className={error ? "hint err" : "hint"} role={error ? "alert" : "status"}>
          {status}
        </p>
      ) : null}
      {pendingInvites.length > 0 ? (
        <ul className="group-invite-pending" aria-label="Pending invites">
          {pendingInvites.map((account) => (
            <li key={account} className="group-invite-pending-row">
              <span>
                <b>{account}</b> · {PENDING_INVITE_STATUS}
              </span>
              <button
                className="ghost compact"
                type="button"
                aria-label={`Cancel invite for ${account}`}
                onClick={() => {
                  runtime.chat.cancelPendingGroupMember?.(group.id, account);
                  refreshPending();
                }}
              >
                Cancel
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {linkError ? (
        <p className="hint err" role="alert">
          {linkError}
        </p>
      ) : null}
    </section>
  );
}
