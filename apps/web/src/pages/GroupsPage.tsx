import { MAX_GROUP_ACCOUNTS } from "@gram/protocol";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { AttachmentBubble, AttachmentPicker } from "../components/AttachmentControls.js";
import { ConversationSidebar } from "../components/ConversationSidebar.js";
import { IdentityChip } from "../components/IdentityChip.js";
import { useRuntime } from "../components/RuntimeProvider.js";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { parseAccountId } from "../lib/account.js";
import { parseMemberAccounts } from "../lib/groups.js";
import { groupThreadKey, useSession } from "../state/session.js";
import type { ChatBubble } from "../lib/chat-service.js";

const EMPTY_BUBBLES: ChatBubble[] = [];

function MemberRow({ accountId }: { accountId: string }) {
  const profile = useWalletProfile(accountId);
  return <IdentityChip accountId={accountId} profile={profile.data ?? null} />;
}

export function GroupsPage() {
  const { groupId } = useParams();
  const navigate = useNavigate();
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const [name, setName] = useState("");
  const [memberDraft, setMemberDraft] = useState("");
  const [addDraft, setAddDraft] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState("");
  const mergeThread = useSession((state) => state.mergeThread);
  const appendMessage = useSession((state) => state.appendMessage);
  const groups = runtime.chat.listGroups().filter((group) => group.kind === "group");
  const group = groupId ? groups.find((item) => item.id === groupId) ?? runtime.chat.listGroups().find((item) => item.id === groupId) : null;
  const threadKey = group ? groupThreadKey(group.id) : "";
  const bubbles = useSession((state) => (threadKey ? (state.threads[threadKey] ?? EMPTY_BUBBLES) : EMPTY_BUBBLES));

  useEffect(() => {
    if (!session || !group) return;
    let cancelled = false;
    const key = groupThreadKey(group.id);
    const tick = async () => {
      await runtime.chat.pollInbox();
      const loaded = await runtime.chat.loadGroupThread(group.id);
      if (!cancelled && loaded.length > 0) mergeThread(key, loaded);
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 4000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [group, mergeThread, runtime.chat, session]);

  const memberCount = group?.members.length ?? 0;
  const roster = useMemo(() => group?.members ?? [], [group]);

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

  return (
    <div className="chat-layout">
      <ConversationSidebar />
      <div className="stack">
        <section className="card stack">
          <h2>Create a group</h2>
          <p>
            Groups hold up to {MAX_GROUP_ACCOUNTS} accounts. Member IDs must be native{" "}
            <strong>0.0.x</strong> accounts. Wallet names stay display-only beside the verified ID.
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
              placeholder="0.0.12345 0.0.67890"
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

        {group ? (
          <>
            <section className="card stack">
              <h2>{group.name}</h2>
              <p>
                {memberCount} / {MAX_GROUP_ACCOUNTS} accounts
              </p>
              <div className="member-roster" aria-label="Group members">
                {roster.map((accountId) => (
                  <div key={accountId} className="member-row">
                    <MemberRow accountId={accountId} />
                    {group.owner === current.accountId && accountId !== current.accountId ? (
                      <button
                        className="ghost"
                        type="button"
                        onClick={() => {
                          void runtime.chat
                            .removeGroupMember(group.id, accountId)
                            .then(() => {
                              setError(false);
                              setMessage(`Removed ${accountId}.`);
                            })
                            .catch((cause) => {
                              setError(true);
                              setMessage(cause instanceof Error ? cause.message : "Could not remove that member.");
                            });
                        }}
                      >
                        Remove
                      </button>
                    ) : null}
                  </div>
                ))}
              </div>
              {group.owner === current.accountId ? (
                <form
                  className="row"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const parsed = parseAccountId(addDraft);
                    if (!parsed.ok) {
                      setError(true);
                      setMessage(parsed.message);
                      return;
                    }
                    void runtime.chat
                      .addGroupMembers(group.id, [parsed.accountId])
                      .then(() => {
                        setAddDraft("");
                        setError(false);
                        setMessage(`Added ${parsed.accountId}.`);
                      })
                      .catch((cause) => {
                        setError(true);
                        setMessage(cause instanceof Error ? cause.message : "Could not add that member.");
                      });
                  }}
                >
                  <input
                    value={addDraft}
                    onChange={(event) => setAddDraft(event.target.value)}
                    aria-label="Add group member account ID"
                    placeholder="0.0.12345"
                  />
                  <button className="btn" type="submit">
                    Add member
                  </button>
                </form>
              ) : null}
              <button
                className="ghost"
                type="button"
                onClick={() => {
                  void runtime.chat
                    .leaveGroup(group.id)
                    .then(() => navigate("/groups"))
                    .catch((cause) => {
                      setError(true);
                      setMessage(cause instanceof Error ? cause.message : "Could not leave that group.");
                    });
                }}
              >
                Leave group
              </button>
            </section>
            <section className="pane" aria-label={`Group ${group.name}`}>
              <header>
                <strong>{group.name}</strong>
              </header>
              <div className="log" role="log" tabIndex={0} aria-label="Group messages">
                {bubbles.map((bubble, index) =>
                  bubble.attachment ? (
                    <AttachmentBubble
                      key={`${bubble.from}-${index}`}
                      message={bubble}
                      mine={bubble.from === current.accountId}
                    />
                  ) : (
                    <div
                      key={`${bubble.from}-${index}`}
                      className={`bubble${bubble.from === current.accountId ? " me" : ""}`}
                    >
                      {bubble.text}
                    </div>
                  ),
                )}
              </div>
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  const text = draft.trim();
                  if (!text) return;
                  void runtime.chat
                    .sendGroupText(group.id, text)
                    .then(() => {
                      appendMessage(groupThreadKey(group.id), { from: current.accountId, text });
                      setDraft("");
                    })
                    .catch((cause) => {
                      setError(true);
                      setMessage(cause instanceof Error ? cause.message : "Message was not submitted.");
                    });
                }}
              >
                <input
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  aria-label="Group message"
                  placeholder={`Message ${group.name}`}
                />
                <button type="submit" disabled={busy}>
                  Send
                </button>
                <AttachmentPicker
                  disabled={busy}
                  onPicked={async (file) => {
                    const sent = await runtime.chat.sendAttachment({ kind: "group", groupId: group.id }, file);
                    appendMessage(groupThreadKey(group.id), sent);
                  }}
                />
              </form>
            </section>
          </>
        ) : null}
      </div>
    </div>
  );
}
