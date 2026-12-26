import { useEffect, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { AttachmentBubble, AttachmentPicker } from "../components/AttachmentControls.js";
import { ConversationSidebar } from "../components/ConversationSidebar.js";
import { IdentityChip } from "../components/IdentityChip.js";
import { useRuntime } from "../components/RuntimeProvider.js";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { parseAccountId } from "../lib/account.js";
import { isServerAdmin } from "../lib/servers.js";
import { groupThreadKey, useSession } from "../state/session.js";
import type { ChatBubble } from "../lib/chat-service.js";

const EMPTY_BUBBLES: ChatBubble[] = [];

function MemberRow({ accountId }: { accountId: string }) {
  const profile = useWalletProfile(accountId);
  return <IdentityChip accountId={accountId} profile={profile.data ?? null} />;
}

export function ServersPage() {
  const { serverId, channelId } = useParams();
  const navigate = useNavigate();
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const [serverName, setServerName] = useState("");
  const [channelName, setChannelName] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState(false);
  const [inviteUrl, setInviteUrl] = useState("");
  const [draft, setDraft] = useState("");
  const mergeThread = useSession((state) => state.mergeThread);
  const appendMessage = useSession((state) => state.appendMessage);
  const servers = runtime.chat.listServers();
  const server = serverId ? servers.find((item) => item.id === serverId) ?? null : null;
  const channel = server?.channels.find((item) => item.id === channelId) ?? server?.channels[0] ?? null;
  const group = channel ? runtime.chat.listGroups().find((item) => item.id === channel.groupId) : null;
  const threadKey = group ? groupThreadKey(group.id) : "";
  const bubbles = useSession((state) => (threadKey ? (state.threads[threadKey] ?? EMPTY_BUBBLES) : EMPTY_BUBBLES));

  useEffect(() => {
    if (!session || !group) return;
    let cancelled = false;
    const key = groupThreadKey(group.id);
    const tick = async () => {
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

  if (!session) {
    return (
      <section className="card stack">
        <h2>Connect to open servers</h2>
        <Link className="btn" to="/connect">
          Connect a wallet
        </Link>
      </section>
    );
  }

  const current = session;
  const admin = server ? isServerAdmin(server, current.accountId) : false;

  async function createServer(event: FormEvent) {
    event.preventDefault();
    try {
      const created = await runtime.chat.createServer(serverName);
      setServerName("");
      setError(false);
      setMessage(`Created ${created.name}.`);
      navigate(`/servers/${created.id}`);
    } catch (cause) {
      setError(true);
      setMessage(cause instanceof Error ? cause.message : "Could not create that server.");
    }
  }

  return (
    <div className="chat-layout">
      <ConversationSidebar />
      <div className="stack">
        <section className="card stack">
          <h2>Create a server</h2>
          <p>Servers hold channels. Each channel is an MLS group. Invite links use /i/&lt;code&gt;.</p>
          <form className="row" onSubmit={(event) => void createServer(event)}>
            <input
              value={serverName}
              onChange={(event) => setServerName(event.target.value)}
              aria-label="Server name"
              placeholder="Server name"
            />
            <button className="btn" type="submit">
              Create server
            </button>
          </form>
          <p className={error ? "hint err" : "hint"} role={error ? "alert" : "status"}>
            {message}
          </p>
        </section>

        {server ? (
          <>
            <section className="card stack">
              <h2>{server.name}</h2>
              {admin ? (
                <>
                  <form
                    className="row"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void runtime.chat
                        .createChannel(server.id, channelName)
                        .then((updated) => {
                          setChannelName("");
                          const created = updated.channels[updated.channels.length - 1];
                          if (created) navigate(`/servers/${updated.id}/${created.id}`);
                        })
                        .catch((cause) => {
                          setError(true);
                          setMessage(cause instanceof Error ? cause.message : "Could not create that channel.");
                        });
                    }}
                  >
                    <input
                      value={channelName}
                      onChange={(event) => setChannelName(event.target.value)}
                      aria-label="Channel name"
                      placeholder="channel-name"
                    />
                    <button className="btn" type="submit">
                      Create channel
                    </button>
                  </form>
                  <button
                    className="ghost"
                    type="button"
                    onClick={() => {
                      void runtime.chat
                        .createInvite(server.id)
                        .then((created) => {
                          setError(false);
                          setInviteUrl(created.url);
                          setMessage(`Invite ready: ${created.url}`);
                        })
                        .catch((cause) => {
                          setError(true);
                          setMessage(cause instanceof Error ? cause.message : "Could not create an invite.");
                        });
                    }}
                  >
                    Create invite link
                  </button>
                  {inviteUrl ? (
                    <p className="note">
                      Share <a href={inviteUrl}>{inviteUrl}</a>
                    </p>
                  ) : null}
                  <div className="stack" aria-label="Pending members">
                    <strong>Pending approval</strong>
                    {server.pending.length === 0 ? <p className="note">No accounts waiting.</p> : null}
                    {server.pending.map((accountId) => (
                      <div key={accountId} className="member-row">
                        <MemberRow accountId={accountId} />
                        <button
                          className="btn"
                          type="button"
                          onClick={() => {
                            const parsed = parseAccountId(accountId);
                            if (!parsed.ok) {
                              setError(true);
                              setMessage(parsed.message);
                              return;
                            }
                            void runtime.chat
                              .approvePending(server.id, parsed.accountId)
                              .then(() => {
                                setError(false);
                                setMessage(`Approved ${parsed.accountId}.`);
                              })
                              .catch((cause) => {
                                setError(true);
                                setMessage(
                                  cause instanceof Error ? cause.message : "Could not approve that account.",
                                );
                              });
                          }}
                        >
                          Approve
                        </button>
                      </div>
                    ))}
                  </div>
                </>
              ) : null}
              <div className="member-roster" aria-label="Server members">
                {server.members.map((accountId) => (
                  <MemberRow key={accountId} accountId={accountId} />
                ))}
              </div>
            </section>
            {channel && group ? (
              <section className="pane" aria-label={`Channel ${channel.name}`}>
                <header>
                  <strong>
                    {server.name} #{channel.name}
                  </strong>
                </header>
                <div className="log" role="log" tabIndex={0} aria-label="Channel messages">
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
                    aria-label="Channel message"
                    placeholder={`Message #${channel.name}`}
                  />
                  <button type="submit">Send</button>
                  <AttachmentPicker
                    disabled={false}
                    onPicked={async (file) => {
                      const sent = await runtime.chat.sendAttachment({ kind: "group", groupId: group.id }, file);
                      appendMessage(groupThreadKey(group.id), sent);
                    }}
                  />
                </form>
              </section>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
