import { confirmIfFramed, isEmbeddedWindow } from "../components/FramedConfirm.js";
import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useRuntime } from "../components/RuntimeProvider.js";
import { EVM_ACCOUNT_MESSAGE, parseAccountId } from "../lib/account.js";
import { GROUP_INVITE_EXPIRED_COPY, isInviteExpired } from "../lib/group-invites.js";
import { INVITE_PENDING_COPY, parseInviteCode, type InviteRecord } from "../lib/servers.js";
import { useSession } from "../state/session.js";

export function InvitePage() {
  const { code: rawCode } = useParams();
  const navigate = useNavigate();
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState(false);
  const code = rawCode ?? "";
  const evm = /^0x/i.test(code);
  const parsedCode = parseInviteCode(code);
  const [known, setKnown] = useState(() =>
    parsedCode ? runtime.chat.lookupInvite(parsedCode) : null,
  );
  const [checked, setChecked] = useState(!runtime.apiUrl);
  const [framedLookup, setFramedLookup] = useState<{
    code: string;
    invite: InviteRecord | null;
  } | null>(null);

  useEffect(() => {
    if (!parsedCode) return;
    let cancelled = false;
    void runtime.chat.lookupInviteRemote(parsedCode).then((invite) => {
      if (cancelled) return;
      setKnown(invite);
      setChecked(true);
      if (isEmbeddedWindow()) setFramedLookup({ code: parsedCode, invite });
    });
    return () => {
      cancelled = true;
    };
  }, [parsedCode, runtime.chat]);

  useEffect(() => {
    if (!session || !parsedCode) return;
    let cancelled = false;
    const redeem = () => {
      void runtime.chat.redeemInvite(parsedCode).then((result) => {
        if (cancelled) return;
        if (result.status === "expired") {
          setMessage(GROUP_INVITE_EXPIRED_COPY);
          return;
        }
        if (result.groupId) {
          if (result.status === "member") {
            setPending(false);
            setMessage("You are already a member of this group.");
            return;
          }
          setPending(true);
          setMessage("Ask the group owner to add your 0.0.x account, or wait until they are online.");
          return;
        }
        if (result.status === "pending") {
          setPending(true);
          setMessage(INVITE_PENDING_COPY);
          return;
        }
        if (result.status === "member") {
          setPending(false);
          if (result.server) {
            navigate(`/servers/${result.server.id}`, { replace: true });
            return;
          }
          setMessage("You are a member of this community.");
          return;
        }
        setMessage(
          "This invite is not available on this device. Ask an admin for a current invite created on a device that holds the server record.",
        );
      });
    };
    if (!isEmbeddedWindow()) {
      redeem();
    } else if (framedLookup?.code === parsedCode && framedLookup.invite) {
      const invite = framedLookup.invite;
      if (!isInviteExpired(invite.expiresAt)) {
        const state = useSession.getState();
        const servers = [...runtime.chat.listServers(), ...state.communities];
        const groups = [...runtime.chat.listGroups(), ...state.groups];
        const server = invite.serverId
          ? servers.find((item) => item.id === invite.serverId)
          : undefined;
        const groupName = invite.conversationId
          ? groups.find((item) => item.id === invite.conversationId)?.name ||
            server?.groups?.find((item) => item.id === invite.conversationId)?.name
          : undefined;

        let target: string;
        if (invite.conversationId) {
          if (groupName) {
            target = "the group " + JSON.stringify(groupName);
            if (server?.name) target += " in " + JSON.stringify(server.name);
          } else if (server?.name) {
            target =
              "a group in " +
              JSON.stringify(server.name) +
              " (group " +
              invite.conversationId +
              ")";
          } else {
            target =
              "group " + invite.conversationId + " (its name is not available on this device)";
          }
        } else if (server?.name) {
          target = "the community " + JSON.stringify(server.name);
        } else {
          target =
            "community " + invite.serverId + " (its name is not available on this device)";
        }

        const question =
          "Redeem invite " + parsedCode + " and join " + target + " as " + session.accountId + "?";
        void confirmIfFramed(question).then((ok) => {
          if (cancelled) return;
          if (ok) redeem();
          else setMessage("Invite not redeemed.");
        });
      }
    }
    return () => {
      cancelled = true;
    };
  }, [parsedCode, runtime.chat, session, framedLookup]);

  if (evm) {
    return (
      <section className="card stack invite-page">
        <h2>Invite</h2>
        <p className="hint err" role="alert">
          {EVM_ACCOUNT_MESSAGE}
        </p>
      </section>
    );
  }

  if (!parsedCode) {
    return (
      <section className="card stack invite-page">
        <h2>Invite</h2>
        <p className="hint err" role="alert">
          That invite code is not valid.
        </p>
      </section>
    );
  }

  if (!checked) {
    return (
      <section className="card stack invite-page">
        <h2>Join with an invite</h2>
        <p className="hint" role="status">
          Checking this invite…
        </p>
      </section>
    );
  }

  if ((known && isInviteExpired(known.expiresAt)) || message === GROUP_INVITE_EXPIRED_COPY) {
    return (
      <section className="card stack invite-page">
        <h2>Join with an invite</h2>
        <p className="hint err" role="alert">
          {GROUP_INVITE_EXPIRED_COPY}
        </p>
      </section>
    );
  }

  if (!known) {
    return (
      <section className="card stack invite-page">
        <h2>Join with an invite</h2>
        <p className="hint err" role="alert">
          This invite is not available on this device. Ask an admin for a current invite created on
          a device that holds the server record.
        </p>
      </section>
    );
  }

  if (!session) {
    return (
      <section className="card stack invite-page">
        <h2>Join with an invite</h2>
        <p>Connect a Hedera wallet with a native 0.0.x account to redeem this invite.</p>
        <Link className="btn" to="/connect">
          Connect a wallet
        </Link>
      </section>
    );
  }

  const account = parseAccountId(session.accountId);

  return (
    <section className="card stack invite-page">
      <h2>Join with an invite</h2>
      <p>
        Invite <code>{parsedCode}</code>
        {account.ok ? ` for ${account.accountId}` : ""}. An admin client must be online to add you
        to the encrypted channels.
      </p>
      {pending ? (
        <p className="hint" role="status">
          {INVITE_PENDING_COPY}
        </p>
      ) : (
        <p className={message ? "hint" : "note"} role="status">
          {message || "Checking this invite…"}
        </p>
      )}
    </section>
  );
}
