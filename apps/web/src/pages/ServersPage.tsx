import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router";
import {
  SERVER_DISCOVERY_NEEDS_API,
  fetchExploreServers,
  type ExploreServerItem,
} from "../lib/explore.js";
import { AttachmentBubble } from "../components/AttachmentControls.js";
import { IdentityChip } from "../components/IdentityChip.js";
import { MessageRow } from "../components/MessageRow.js";
import { MessageComposer } from "../components/MessageComposer.js";
import { useRuntime } from "../components/RuntimeProvider.js";
import { useSplashRelease } from "../state/splash-release.js";
import { ThreadHeader } from "../components/ThreadHeader.js";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { parseAccountId } from "../lib/account.js";
import { isServerAdmin } from "../lib/servers.js";
import { groupThreadKey, useSession } from "../state/session.js";
import { useShell } from "../state/shell.js";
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
  const [serverQuery, setServerQuery] = useState("");
  const [discovered, setDiscovered] = useState<ExploreServerItem[]>([]);
  const [discoveryUnavailable, setDiscoveryUnavailable] = useState(!runtime.apiUrl);
  const searchAbort = useRef<AbortController | null>(null);
  const mergeThread = useSession((state) => state.mergeThread);
  const appendMessage = useSession((state) => state.appendMessage);
  const servers = runtime.chat.listServers();
  const server = serverId ? (servers.find((item) => item.id === serverId) ?? null) : null;
  const channel =
    server?.channels.find((item) => item.id === channelId) ?? server?.channels[0] ?? null;
  const group = channel
    ? runtime.chat.listGroups().find((item) => item.id === channel.groupId)
    : null;
  const threadKey = group ? groupThreadKey(group.id) : "";
  const bubbles = useSession((state) =>
    threadKey ? (state.threads[threadKey] ?? EMPTY_BUBBLES) : EMPTY_BUBBLES,
  );
  const threadQuery = useShell((state) => state.threadQuery);
  const visibleBubbles = bubbles.filter((bubble) => {
    const needle = threadQuery.trim().toLowerCase();
    if (!needle) return true;
    return `${bubble.text ?? ""} ${bubble.attachment?.name ?? ""}`.toLowerCase().includes(needle);
  });

  useEffect(() => {
    if (!session) return;
    if (!runtime.apiUrl) {
      setDiscoveryUnavailable(true);
      setDiscovered([]);
      return;
    }
    searchAbort.current?.abort();
    const controller = new AbortController();
    searchAbort.current = controller;
    void fetchExploreServers({
      apiUrl: runtime.apiUrl,
      q: "",
      signal: controller.signal,
    })
      .then((result) => {
        if (controller.signal.aborted) return;
        if (!result.ok) {
          setDiscoveryUnavailable(true);
          setDiscovered([]);
          return;
        }
        setDiscoveryUnavailable(false);
        setDiscovered(result.data.items);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setDiscoveryUnavailable(true);
        setDiscovered([]);
      });
    return () => {
      controller.abort();
    };
  }, [runtime.apiUrl, session]);

  const splashReleased = useSplashRelease((state) => state.splashReleased);
  useEffect(() => {
    if (!session || !group || !splashReleased) return;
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
  }, [group, mergeThread, runtime.chat, session, splashReleased]);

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

  async function searchServers(event: FormEvent) {
    event.preventDefault();
    if (!runtime.apiUrl) {
      setDiscoveryUnavailable(true);
      setDiscovered([]);
      return;
    }
    searchAbort.current?.abort();
    const controller = new AbortController();
    searchAbort.current = controller;
    try {
      const result = await fetchExploreServers({
        apiUrl: runtime.apiUrl,
        q: serverQuery.trim(),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!result.ok) {
        setDiscoveryUnavailable(true);
        setDiscovered([]);
        return;
      }
      setDiscoveryUnavailable(false);
      setDiscovered(result.data.items);
    } catch (cause) {
      if (controller.signal.aborted) return;
      setError(true);
      setMessage(cause instanceof Error ? cause.message : "Could not search servers.");
    }
  }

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
    <div className="stage-stack">
      <section className="card stack">
        <h2>Server browser</h2>
        <p>Browse public Gram servers. Join with an invite link at /i/&lt;code&gt;.</p>
        <form className="row" onSubmit={(event) => void searchServers(event)}>
          <input
            value={serverQuery}
            onChange={(event) => setServerQuery(event.target.value)}
            aria-label="Search servers"
            placeholder="Search servers"
          />
          <button className="btn" type="submit">
            Search servers
          </button>
        </form>
        {discoveryUnavailable ? (
          <p className="hint" role="status">
            {SERVER_DISCOVERY_NEEDS_API}
          </p>
        ) : null}
        {discovered.length === 0 && !discoveryUnavailable ? (
          <p className="note">No public servers match this search.</p>
        ) : null}
        {discovered.map((item) => (
          <article
            key={item.id}
            className="stack discovery-card"
            aria-label={`Server ${item.name}`}
          >
            <strong>{item.name}</strong>
            {item.description ? <p className="note">{item.description}</p> : null}
            <p className="note">
              {item.memberCount} members · {item.channelCount} channels
            </p>
          </article>
        ))}
      </section>

      <section className="card stack">
        <h2>Create a server</h2>
        <p>
          Servers hold channels. Each channel is an MLS group. Invite links use /i/&lt;code&gt;.
        </p>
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
                        setMessage(
                          cause instanceof Error ? cause.message : "Could not create that channel.",
                        );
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
                        setMessage(
                          cause instanceof Error ? cause.message : "Could not create an invite.",
                        );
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
                  {server.pending.length === 0 ? (
                    <p className="note">No accounts waiting.</p>
                  ) : null}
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
                                cause instanceof Error
                                  ? cause.message
                                  : "Could not approve that account.",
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
              <ThreadHeader
                avatar={
                  <div className="avatar thread-avatar" aria-hidden="true">
                    {server.name.slice(0, 1).toUpperCase()}
                  </div>
                }
                title={`${server.name} #${channel.name}`}
                subtitle={`${server.members.length} members`}
              />
              <div className="log" role="log" tabIndex={0} aria-label="Channel messages">
                <p className="encrypt-pill">Messages are end-to-end encrypted</p>
                {visibleBubbles.map((bubble, index) => (
                  <MessageRow
                    key={bubble.id ?? `${bubble.from}-${index}`}
                    threadKey={threadKey}
                    message={bubble}
                    mine={bubble.from === current.accountId}
                  >
                    {bubble.attachment ? (
                      <AttachmentBubble message={bubble} mine={bubble.from === current.accountId} />
                    ) : (
                      <div className={`bubble${bubble.from === current.accountId ? " me" : ""}`}>
                        {bubble.text}
                      </div>
                    )}
                  </MessageRow>
                ))}
              </div>
              <MessageComposer
                key={channel.id}
                conversationId={channel.id}
                placeholder="Type a message"
                inputAriaLabel="Channel message"
                allowPayment={false}
                balanceTinybars={null}
                onSendText={async (text) => {
                  const target = group.id;
                  await runtime.chat.sendGroupText(target, text);
                  appendMessage(groupThreadKey(target), { from: current.accountId, text });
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
            </section>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
