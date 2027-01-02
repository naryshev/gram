import { describe, expect, it, vi } from "vitest";
import { decodeBase64Url, decodeEnvelope, encodeBase64Url, EnvelopeKind } from "@gram/protocol";
import { harness, linkNew, on, texts, kindOf } from "./s4-harness.js";

const ALICE = "0.0.10857167";
const BOB = "0.0.9690555";
const CAROL = "0.0.10284152";
const DAVE = "0.0.10284153";

describe("S4 / R4 MLS sync edge cases (Issues 2, 5, 9, garbage-after-gap)", { timeout: 60000 }, () => {
  it("garbage after a hidden commit does not advance past the gap", async () => {
    const h = await harness([ALICE, BOB]);
    let topic = "";
    let hide = false;
    let hiddenSeq = 0;
    const bfetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const res = await h.v1.fetch(req);
      if (hide && req.method === "GET" && url.pathname === "/v1/topics/" + topic + "/messages" && res.ok) {
        const body = (await res.json()) as { messages: Array<{ lastSeq: number; payload: string }> };
        for (const m of body.messages) {
          const env = decodeEnvelope(decodeBase64Url(m.payload)!);
          if (!hiddenSeq && env?.kind === EnvelopeKind.MLS_COMMIT) hiddenSeq = m.lastSeq;
        }
        const rest = body.messages.filter((m) => m.lastSeq !== hiddenSeq);
        const firstApp = rest.find((m) => m.lastSeq > hiddenSeq && hiddenSeq > 0);
        if (firstApp) firstApp.payload = encodeBase64Url(new Uint8Array([1, 2, 3]));
        return new Response(JSON.stringify({ ...body, messages: rest }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return res;
    };
    const alice = h.mk();
    const bob = h.mk(bfetch);
    const bob2 = h.mk();
    await linkNew(alice, h.wallets[ALICE]!);
    await linkNew(bob, h.wallets[BOB]!);
    const opened = await on(alice, () => alice.chat.openPeer(BOB));
    topic = opened.topicId!;
    await on(alice, () => alice.chat.sendText(BOB, "m1"));
    await on(bob, () => bob.chat.pollInbox());
    await on(bob, () => bob.chat.loadThread(ALICE));
    await linkNew(bob2, h.wallets[BOB]!);
    await on(alice, () => alice.chat.sendText(BOB, "m2"));
    await on(alice, () => alice.chat.sendText(BOB, "m3"));
    hide = true;
    await on(bob, () => bob.chat.loadThread(ALICE));
    expect(hiddenSeq).toBeGreaterThan(0);
    hide = false;
    const got = texts(await on(bob, () => bob.chat.loadThread(ALICE)));
    expect(got).toEqual(["m1", "m2", "m3"]);
  });

  it("Issue 2 (removal race): admin removeGroupMember losing to a device-add commit retries on winning epoch without fork", async () => {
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
    const alice = h.mk(aliceFetch);
    const bob1 = h.mk();
    const carol = h.mk();
    const bob2 = h.mk();
    await linkNew(alice, h.wallets[ALICE]!);
    await linkNew(bob1, h.wallets[BOB]!);
    await linkNew(carol, h.wallets[CAROL]!);
    const g = await on(alice, () => alice.chat.createGroup("remove-race", [BOB, CAROL]));
    topic = g.topicId!;
    await on(bob1, () => bob1.chat.pollInbox());
    await on(carol, () => carol.chat.pollInbox());
    const bg = bob1.chat.listGroups().find((x) => x.topicId === topic)!;
    const cg = carol.chat.listGroups().find((x) => x.topicId === topic)!;
    await on(bob1, () => bob1.chat.loadThread(`group:${bg.id}`));
    await on(carol, () => carol.chat.loadThread(`group:${cg.id}`));
    await linkNew(bob2, h.wallets[BOB]!);

    // Bob1's device-add commit lands right before Alice's admin removal of Carol.
    await on(alice, async () => {
      const aliceBag = Object.fromEntries(
        Array.from({ length: localStorage.length }, (_, i) => {
          const k = localStorage.key(i)!;
          return [k, localStorage.getItem(k)!];
        }),
      );
      intercept = async () => {
        localStorage.clear();
        for (const [k, v] of Object.entries(bob1.bag)) localStorage.setItem(k, v);
        try {
          await bob1.chat.sendText(`group:${bg.id}`, "bob1-adds-bob2-before-remove");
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
      await alice.chat.removeGroupMember(g.id, CAROL);
    });

    await on(alice, () => alice.chat.sendText(`group:${g.id}`, "after-carol-removed"));
    await on(bob2, () => bob2.chat.pollInbox());
    const b1 = texts(await on(bob1, () => bob1.chat.loadThread(`group:${bg.id}`)));
    const bgs2 = bob2.chat.listGroups().find((x) => x.topicId === topic);
    const b2 = bgs2 ? texts(await on(bob2, () => bob2.chat.loadThread(`group:${bgs2.id}`))) : [];
    const c = texts(await on(carol, () => carol.chat.loadThread(`group:${cg.id}`)));
    expect(b1).toContain("after-carol-removed");
    expect(b2).toContain("after-carol-removed");
    expect(c).not.toContain("after-carol-removed");
  });

  it("Issue 5: sender does not adopt its own commit or jump cursor when an earlier envelope was deferred", async () => {
    const h = await harness([ALICE, BOB, CAROL, DAVE]);
    let topic: string | null = null;
    let hideDaveRevocationForAlice = false;
    let cachedStaleDaveDir: unknown = null;
    let triggerBobRemovalBeforeAlicePost: null | (() => Promise<void>) = null;

    const aliceFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (
        triggerBobRemovalBeforeAlicePost &&
        topic &&
        req.method === "POST" &&
        url.pathname === `/v1/topics/${topic}/messages`
      ) {
        const body = await req.clone().json();
        if (kindOf(body) === EnvelopeKind.MLS_COMMIT) {
          const run = triggerBobRemovalBeforeAlicePost;
          triggerBobRemovalBeforeAlicePost = null;
          await run();
        }
      }
      const res = await h.v1.fetch(req);
      if (req.method === "GET" && url.pathname === "/v1/directory" && res.ok) {
        const data = (await res.json()) as { results: Array<{ account: string; directory: unknown }> };
        if (!hideDaveRevocationForAlice) {
          const daveRow = data.results.find((r) => r.account === DAVE && r.directory);
          if (daveRow) cachedStaleDaveDir = daveRow.directory;
          return new Response(JSON.stringify(data), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            results: data.results.map((r) =>
              r.account === DAVE && cachedStaleDaveDir ? { ...r, directory: cachedStaleDaveDir } : r,
            ),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return res;
    };

    const alice = h.mk(aliceFetch);
    const bob = h.mk();
    const carol = h.mk();
    const dave = h.mk();
    const carol2 = h.mk();
    await linkNew(alice, h.wallets[ALICE]!);
    await linkNew(bob, h.wallets[BOB]!);
    await linkNew(carol, h.wallets[CAROL]!);
    await linkNew(dave, h.wallets[DAVE]!);

    const g = await on(alice, () => alice.chat.createGroup("issue5-defer", [BOB, CAROL, DAVE]));
    topic = g.topicId!;
    await on(bob, () => bob.chat.pollInbox());
    await on(carol, () => carol.chat.pollInbox());
    await on(dave, () => dave.chat.pollInbox());
    const bg = bob.chat.listGroups().find((x) => x.topicId === topic)!;
    await on(bob, () => bob.chat.loadThread(`group:${bg.id}`));
    await on(alice, () => alice.chat.loadThread(`group:${g.id}`));

    // Dave revokes his device, hidden from Alice's directory; Carol links a 2nd device so Alice wants to commit.
    hideDaveRevocationForAlice = true;
    const daveDevs = await on(dave, () => dave.chat.listDevices());
    await on(dave, () => dave.chat.revokeDevice(daveDevs[0]!.deviceId));
    await linkNew(carol2, h.wallets[CAROL]!);
    await on(alice, () => alice.chat.lookupWallet(CAROL));
    await on(bob, () => bob.chat.lookupWallet(DAVE));

    // Right before Alice's commit POSTs, Bob posts a removal commit for revoked Dave + sends "bob-after-dave".
    // When Alice reads between=[bobCommit, aliceCommit], bobCommit DEFERS on Alice (MISSING_REVOCATION).
    // Alice MUST NOT adopt her own commit or advance her cursor past bobCommit!
    await on(alice, async () => {
      const aliceBag = Object.fromEntries(
        Array.from({ length: localStorage.length }, (_, i) => {
          const k = localStorage.key(i)!;
          return [k, localStorage.getItem(k)!];
        }),
      );
      triggerBobRemovalBeforeAlicePost = async () => {
        localStorage.clear();
        for (const [k, v] of Object.entries(bob.bag)) localStorage.setItem(k, v);
        try {
          await bob.chat.sendText(`group:${bg.id}`, "bob-after-dave");
        } finally {
          bob.bag = Object.fromEntries(
            Array.from({ length: localStorage.length }, (_, i) => {
              const k = localStorage.key(i)!;
              return [k, localStorage.getItem(k)!];
            }),
          );
          localStorage.clear();
          for (const [k, v] of Object.entries(aliceBag)) localStorage.setItem(k, v);
        }
      };
      await expect(alice.chat.sendText(`group:${g.id}`, "alice-during-defer")).rejects.toThrow(
        /confirm commit ordering/i,
      );
    });

    // Directory heals for Alice: because Alice's cursor did NOT jump past bobCommit, Alice now applies
    // bobCommit and decrypts "bob-after-dave" without forking!
    hideDaveRevocationForAlice = false;
    const aliceMsgs = texts(await on(alice, () => alice.chat.loadThread(`group:${g.id}`)));
    expect(aliceMsgs).toContain("bob-after-dave");
  });

  it("Issue 9: pending commit read after 61s TTL is still adopted on exact postedSeq match", async () => {
    const h = await harness([ALICE, BOB]);
    let topic = "";
    let hideCommit = false;
    let countCommits = false;
    let commitsPosted = 0;

    const aliceFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (topic && url.pathname === `/v1/topics/${topic}/messages`) {
        if (countCommits && req.method === "POST") {
          const body = await req.clone().json();
          if (kindOf(body) === EnvelopeKind.MLS_COMMIT) commitsPosted += 1;
        }
        if (hideCommit && req.method === "GET") {
          return new Response(JSON.stringify({ messages: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
      }
      return h.v1.fetch(req);
    };

    const alice = h.mk(aliceFetch);
    const bob1 = h.mk();
    const bob2 = h.mk();
    await linkNew(alice, h.wallets[ALICE]!);
    await linkNew(bob1, h.wallets[BOB]!);

    const opened = await on(alice, () => alice.chat.openPeer(BOB));
    topic = opened.topicId!;
    await on(alice, () => alice.chat.sendText(BOB, "seed-issue9"));
    await on(bob1, () => bob1.chat.pollInbox());
    await on(bob1, () => bob1.chat.loadThread(ALICE));

    await linkNew(bob2, h.wallets[BOB]!);
    await on(alice, () => alice.chat.lookupWallet(BOB));

    // Hide Alice's commit so pendingCommit is persisted.
    hideCommit = true;
    await expect(on(alice, () => alice.chat.sendText(BOB, "lagged-issue9"))).rejects.toThrow(
      /confirm commit ordering/i,
    );

    // Bob1 applies Alice's posted commit (advancing Bob1 to epoch E+1) BEFORE Alice reads it back at +61s.
    await on(bob1, () => bob1.chat.loadThread(ALICE));

    // Advance clock 61s past the 60s TTL, then release the relay so the exact commit is returned on the next read!
    const realNow = Date.now.bind(Date);
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 61_000);
    try {
      hideCommit = false;
      // First read at +61s MUST adopt pendingCommit on exact postedSeq match (not drop it due to TTL)!
      await on(alice, () => alice.chat.loadThread(BOB));
      countCommits = true;
      await on(alice, () => alice.chat.sendText(BOB, "after-61s-adopt"));
      countCommits = false;
      // Alice MUST have adopted her pendingCommit at exact postedSeq (0 extra commits posted)!
      expect(commitsPosted).toBe(0);
    } finally {
      nowSpy.mockRestore();
    }

    await on(bob2, () => bob2.chat.pollInbox());
    const b1 = texts(await on(bob1, () => bob1.chat.loadThread(ALICE)));
    const b2 = texts(await on(bob2, () => bob2.chat.loadThread(ALICE)));
    expect(b1).toContain("after-61s-adopt");
    expect(b2).toContain("after-61s-adopt");
  });
});
