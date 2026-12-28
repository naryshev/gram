import { MAX_GROUP_ACCOUNTS } from "@gram/protocol";
import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { parseMemberAccounts } from "../lib/groups.js";
import { useSession } from "../state/session.js";
import { useRuntime } from "./RuntimeProvider.js";

export function NewGroupChatCard() {
  const navigate = useNavigate();
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const [groupName, setGroupName] = useState("");
  const [memberDraft, setMemberDraft] = useState("");
  const [groupMessage, setGroupMessage] = useState("");
  const [groupError, setGroupError] = useState(false);
  const [busy, setBusy] = useState(false);

  if (!session) return null;

  const current = session;

  async function createGroup(event: FormEvent) {
    event.preventDefault();
    const members = memberDraft.split(/[\s,]+/).filter(Boolean);
    const parsed = parseMemberAccounts(members, current.accountId);
    if (!parsed.ok) {
      setGroupError(true);
      setGroupMessage(parsed.message);
      return;
    }
    setBusy(true);
    try {
      const created = await runtime.chat.createGroup(groupName, parsed.members);
      setGroupError(false);
      setGroupMessage(`Created ${created.name}.`);
      navigate(`/groups/${created.id}`);
    } catch (cause) {
      setGroupError(true);
      setGroupMessage(cause instanceof Error ? cause.message : "Could not create that group.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card stack">
      <h2>New group chat</h2>
      <p>
        Groups hold up to {MAX_GROUP_ACCOUNTS} accounts. Member IDs are optional and must be native{" "}
        <strong>0.0.x</strong> accounts. You can invite people after the group is created.
      </p>
      <form className="stack" onSubmit={(event) => void createGroup(event)}>
        <input
          value={groupName}
          onChange={(event) => setGroupName(event.target.value)}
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
      <p className={groupError ? "hint err" : "hint"} role={groupError ? "alert" : "status"}>
        {groupMessage}
      </p>
    </section>
  );
}
