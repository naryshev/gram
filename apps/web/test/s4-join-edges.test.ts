import { describe, expect, it } from "vitest";
import { harness, linkNew, on, texts } from "./s4-harness.js";

const ALICE = "0.0.10857167";
const BOB = "0.0.9690555";
const CAROL = "0.0.10284152";

async function dm() {
  const h = await harness([ALICE, BOB, CAROL]);
  const alice = h.mk(),
    bob1 = h.mk();
  await linkNew(alice, h.wallets[ALICE]!);
  await linkNew(bob1, h.wallets[BOB]!);
  await on(alice, () => alice.chat.openPeer(BOB));
  await on(alice, () => alice.chat.sendText(BOB, "m1"));
  await on(bob1, () => bob1.chat.pollInbox());
  return { h, alice, bob1 };
}

describe("S4 MLS join edge cases", { timeout: 60000 }, () => {
  it("revocation: a later revocation does not invalidate an earlier add commit", async () => {
    const { h, alice, bob1 } = await dm();
    const bob2 = h.mk();
    await linkNew(bob2, h.wallets[BOB]!);
    await on(alice, () => alice.chat.sendText(BOB, "m2-before-revoke"));
    const id = await on(bob2, async () => bob2.chat.currentDeviceId()!);
    await on(bob1, () => bob1.chat.revokeDevice(id));
    await on(alice, () => alice.chat.sendText(BOB, "m3-after-revoke"));
    await h.reload(bob1, BOB);
    expect(texts(await on(bob1, () => bob1.chat.loadThread(ALICE)))).toEqual([
      "m1",
      "m2-before-revoke",
      "m3-after-revoke",
    ]);
    expect(texts(await on(bob2, () => bob2.chat.loadThread(ALICE)))).not.toContain("m3-after-revoke");
  });

  it("KeyPackage: a device linked 16 days earlier can still be added after rotation", async () => {
    const { h, alice, bob1 } = await dm();
    const bob2 = h.mk();
    await linkNew(bob2, h.wallets[BOB]!);
    const realNow = Date.now;
    Date.now = () => realNow() + 16 * 24 * 3600 * 1000;
    try {
      await on(bob1, () => bob1.chat.refreshAll());
      await on(bob2, () => bob2.chat.refreshAll());
      await on(alice, () => alice.chat.sendText(BOB, "late-add"));
      await on(bob2, () => bob2.chat.pollInbox());
      expect(texts(await on(bob2, () => bob2.chat.loadThread(ALICE)))).toContain("late-add");
      const carol = h.mk();
      await linkNew(carol, h.wallets[CAROL]!);
      await expect(on(carol, () => carol.chat.openPeer(BOB))).resolves.toBeTruthy();
    } finally {
      Date.now = realNow;
    }
  });

  it("leave: owner of a group with other members must transfer ownership first", async () => {
    const { h, alice } = await dm();
    const carol = h.mk();
    await linkNew(carol, h.wallets[CAROL]!);
    const g = await on(alice, () => alice.chat.createGroup("leave", [BOB, CAROL]));
    const res = await on(alice, () => alice.chat.leaveGroup(g.id)).then(
      () => "ok",
      (cause) => String(cause),
    );
    expect(res).not.toContain("Commiter can't remove themselves");
    expect(res.toLowerCase()).toMatch(/transfer ownership/);
  });

  it("leave: a non-owner can leave and remaining members cannot be read afterward", async () => {
    const { h, alice, bob1 } = await dm();
    const carol = h.mk();
    await linkNew(carol, h.wallets[CAROL]!);
    const g = await on(alice, () => alice.chat.createGroup("leave-member", [BOB, CAROL]));
    await on(bob1, () => bob1.chat.pollInbox());
    const bobGroup = await on(bob1, async () => bob1.chat.listGroups()[0]);
    expect(bobGroup).toBeTruthy();
    await on(alice, () => alice.chat.sendGroupText(g.id, "before-leave"));
    expect(texts(await on(bob1, () => bob1.chat.loadGroupThread(bobGroup!.id)))).toContain(
      "before-leave",
    );
    await on(bob1, () => bob1.chat.leaveGroup(bobGroup!.id));
    await on(alice, () => alice.chat.loadGroupThread(g.id));
    const aliceGroup = await on(alice, async () =>
      alice.chat.listGroups().find((group) => group.id === g.id),
    );
    expect(aliceGroup?.members).not.toContain(BOB);
    await on(alice, () => alice.chat.sendGroupText(g.id, "after-leave"));
    expect(texts(await on(alice, () => alice.chat.loadGroupThread(g.id)))).toContain("after-leave");
    await on(carol, () => carol.chat.pollInbox());
    const carolGroup = await on(carol, async () => carol.chat.listGroups()[0]);
    expect(texts(await on(carol, () => carol.chat.loadGroupThread(carolGroup!.id)))).toContain(
      "after-leave",
    );
  });
});
