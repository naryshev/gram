import { NavLink } from "react-router";
import { useRuntime } from "./RuntimeProvider.js";
import { listFriends } from "../lib/friends.js";
import { useSession } from "../state/session.js";

export function ConversationSidebar() {
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const threads = useSession((state) => state.threads);
  if (!session) return null;
  const groups = runtime.chat.listGroups().filter((group) => group.kind === "group");
  const servers = runtime.chat.listServers();
  const dmIds = Object.keys(threads).filter((id) => !id.startsWith("group:"));
  const friends = listFriends(session.accountId);

  return (
    <aside className="card stack sidebar" aria-label="Conversations">
      <h2>Conversations</h2>
      <nav className="stack" aria-label="Saved Notes">
        <strong>Saved Notes</strong>
        <NavLink className="thread" to={`/chats/${session.accountId}`}>
          You ({session.accountId})
        </NavLink>
      </nav>
      <nav className="stack" aria-label="Direct messages">
        <strong>Direct messages</strong>
        {dmIds.filter((id) => id !== session.accountId).length === 0 ? (
          <p className="note">No open DMs yet.</p>
        ) : null}
        {dmIds
          .filter((id) => id !== session.accountId)
          .map((id) => (
            <NavLink key={id} className="thread" to={`/chats/${id}`}>
              {id}
            </NavLink>
          ))}
      </nav>
      <nav className="stack" aria-label="Friends">
        <strong>Friends</strong>
        {friends.length === 0 ? <p className="note">No Friend bookmarks yet.</p> : null}
        {friends.map((friend) => (
          <NavLink key={friend.accountId} className="thread" to={`/chats/${friend.accountId}`}>
            {friend.nickname || friend.accountId}
          </NavLink>
        ))}
      </nav>
      <nav className="stack" aria-label="Groups">
        <strong>Groups</strong>
        {groups.length === 0 ? <p className="note">No groups yet.</p> : null}
        {groups.map((group) => (
          <NavLink key={group.id} className="thread" to={`/groups/${group.id}`}>
            {group.name} · {group.members.length}/500
          </NavLink>
        ))}
      </nav>
      <nav className="stack" aria-label="Servers">
        <strong>Servers</strong>
        {servers.length === 0 ? <p className="note">No servers yet.</p> : null}
        {servers.map((server) => (
          <div key={server.id} className="stack">
            <NavLink className="thread" to={`/servers/${server.id}`}>
              {server.name}
            </NavLink>
            {server.channels.map((channel) => (
              <NavLink
                key={channel.id}
                className="thread channel"
                to={`/servers/${server.id}/${channel.id}`}
              >
                #{channel.name}
              </NavLink>
            ))}
          </div>
        ))}
      </nav>
    </aside>
  );
}
