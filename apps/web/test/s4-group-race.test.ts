import { describe, expect, it } from "vitest";
import { EnvelopeKind } from "@gram/protocol";
import { harness, linkNew, on, texts, kindOf } from "./s4-harness.js";

const ALICE = "0.0.10857167";
const BOB = "0.0.9690555";
const CAROL = "0.0.10284152";

describe("S4 group membership race", { timeout: 60000 }, () => {
  it("admin add that loses to a device-add commit is retried on the winning epoch", async () => {
    const h = await harness([ALICE, BOB, CAROL]);
    let topic: string | null = null;
    let intercept: null | (() => Promise<void>) = null;
    const aliceFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (intercept && topic && req.method === "POST" && url.pathname === `/v1/topics/${topic}/messages`) {
        const body = await req.clone().json();
        if (kindOf(body) === EnvelopeKind.MLS_COMMIT) {
          const run = intercept;
          intercept = null;
          await run();
        }
      }
      return h.v1.fetch(req);
    };
    const alice = h.mk(aliceFetch), bob1 = h.mk(), carol = h.mk(), bob2 = h.mk();
    await linkNew(alice, h.wallets[ALICE]!);
    await linkNew(bob1, h.wallets[BOB]!);
    await linkNew(carol, h.wallets[CAROL]!);
    const g = await on(alice, () => alice.chat.createGroup("race", [BOB]));
    topic = g.topicId!;
    await on(bob1, () => bob1.chat.refreshAll()); await on(bob1, () => bob1.chat.pollInbox());
    await on(bob1, () => bob1.chat.pollInbox());
    const bg = bob1.chat.listGroups().find((x: any) => x.topicId === topic)!;
    await linkNew(bob2, h.wallets[BOB]!);

    // Bob1's device-add commit is ordered first, while Alice's admin add is already built.
    await on(alice, async () => {
      const aliceBag = Object.fromEntries(
        Array.from({ length: localStorage.length }, (_, i) => {
          const k = localStorage.key(i)!;
          return [k, localStorage.getItem(k)!];
        }),
      );
      intercept = async () => {
        await new Promise<void>((resolve) => {
          localStorage.clear();
          for (const [k, v] of Object.entries(bob1.bag)) localStorage.setItem(k, v);
          resolve();
        });
        try {
          await bob1.chat.sendText(`group:${bg.id}`, "bob1-adds-bob2");
        } finally {
          bob1.bag = Object.fromEntries(
            Array.from({ length: localStorage.length }, (_, i) => {
              const k = localStorage.key(i)!;
              return [k, localStorage.getItem(k)!];
            }),
          );
          localStorage.clear();
          for (const [k, v] of Object.entries(aliceBag)) localStorage.setItem(k, v);
        }
      };
      console.log("S4>", "add", await alice.chat.addGroupMembers(g.id, [CAROL]).then(() => "ok", String));
    });

    await on(bob1, async () => {});
    console.log("S4>", "alice next", await on(alice, () => alice.chat.sendText(`group:${g.id}`, "after")).then(() => "ok", String));
    await on(bob2, () => bob2.chat.pollInbox());
    await on(carol, () => carol.chat.pollInbox());
    const a = texts(await on(alice, () => alice.chat.loadThread(`group:${g.id}`)));
    const b1 = texts(await on(bob1, () => bob1.chat.loadThread(`group:${bg.id}`)));
    const bgs2 = bob2.chat.listGroups().find((x: any) => x.topicId === topic);
    const b2 = bgs2 ? texts(await on(bob2, () => bob2.chat.loadThread(`group:${bgs2.id}`))) : [];
    const cg = carol.chat.listGroups().find((x: any) => x.topicId === topic);
    const c = cg ? texts(await on(carol, () => carol.chat.loadThread(`group:${cg.id}`))) : [];
    console.log("S4>", JSON.stringify({ a, b1, b2, c }));
    expect(b1).toContain("after");
    expect(b2).toContain("after");
    expect(c).toContain("after");
  });
});
