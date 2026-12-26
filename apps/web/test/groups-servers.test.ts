import { MAX_GROUP_ACCOUNTS } from "@gram/protocol";
import { describe, expect, it } from "vitest";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";
import { GROUP_CAP_MESSAGE, parseMemberAccounts } from "../src/lib/groups.js";
import {
  approvePendingMember,
  createInviteRecord,
  createServerRecord,
  INVITE_PENDING_COPY,
  redeemInviteRecord,
} from "../src/lib/servers.js";

describe("groups and servers", () => {
  it("rejects 0x member accounts and enforces the 500-account cap", () => {
    expect(parseMemberAccounts(["0x52908400098527886E0F7030069857D2E4169EE7"], "0.0.1")).toEqual({
      ok: false,
      message: EVM_ACCOUNT_MESSAGE,
    });
    const tooMany = Array.from({ length: MAX_GROUP_ACCOUNTS }, (_, index) => `0.0.${index + 10}`);
    expect(parseMemberAccounts(tooMany, "0.0.1")).toEqual({ ok: false, message: GROUP_CAP_MESSAGE });
    const allowed = parseMemberAccounts(["0.0.2", "0.0.3"], "0.0.1");
    expect(allowed).toEqual({ ok: true, members: ["0.0.2", "0.0.3"] });
  });

  it("creates a server invite and leaves the redeemer pending until admin approval", () => {
    const server = createServerRecord("Hangout", "0.0.100");
    const invite = createInviteRecord(server.id, "0.0.100");
    expect(invite.code).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const redeemed = redeemInviteRecord(invite.code, "0.0.200");
    expect(redeemed.status).toBe("pending");
    expect(redeemed.server?.pending).toContain("0.0.200");
    expect(INVITE_PENDING_COPY).toBe("waiting for an admin to let you in");
    const approved = approvePendingMember(server.id, "0.0.200", "0.0.100");
    expect(approved.pending).not.toContain("0.0.200");
    expect(approved.members).toContain("0.0.200");
  });

  it("rejects a 0x account when redeeming an invite", () => {
    const server = createServerRecord("Hangout", "0.0.100");
    const invite = createInviteRecord(server.id, "0.0.100");
    expect(redeemInviteRecord(invite.code, "0x52908400098527886E0F7030069857D2E4169EE7").status).toBe(
      "invalid",
    );
  });
});
