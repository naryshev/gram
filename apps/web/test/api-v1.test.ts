import { describe, expect, it } from "vitest";
import { createApiClient } from "@gram/api-client";
import { encodeBase64Url } from "@gram/protocol";
import { createFakeV1 } from "./fake-v1.js";
import { createGramApiSession } from "../src/lib/api-session.js";
import { createDevice, devicePkB64, signDeviceAuth } from "../src/lib/device-keys.js";
import { createTopicSync } from "../src/lib/ws-sync.js";

describe("/v1 API client integration", () => {
  it("runs challenge, token, and refresh against the typed client", async () => {
    const fake = createFakeV1();
    const device = await createDevice("0.0.100");
    const client = createApiClient({ baseUrl: "https://gram.test", fetch: fake.fetch });
    await fake.fetch("https://gram.test/v1/devices/prepare", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ account: "0.0.100", devicePk: devicePkB64(device) }),
    }).then(async (response) => {
      const prepared = (await response.json()) as { template: string };
      await fake.fetch("https://gram.test/v1/devices/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: prepared.template,
          sig: "dGVzdHNpZ25hdHVyZW1hcA",
          keyType: "ed25519",
        }),
      });
    });
    const session = createGramApiSession({ baseUrl: "https://gram.test", fetch: fake.fetch });
    const tokens = await session.authenticate("0.0.100", device);
    expect(tokens.access.length).toBeGreaterThan(0);
    expect(tokens.refresh.length).toBeGreaterThan(0);
    const access = await session.refresh();
    expect(access.length).toBeGreaterThan(0);
    const challenge = await client.authChallenge({
      account: "0.0.100",
      devicePk: devicePkB64(device),
    });
    expect(challenge.text).toMatch(/gram auth v1/);
    expect(await signDeviceAuth(device, challenge.text)).toHaveLength(86);
  });

  it("covers prepare/register/revoke, topics/messages, keypackages, blobs, invites, and WS ticket", async () => {
    const fake = createFakeV1();
    const device = await createDevice("0.0.200");
    const session = createGramApiSession({ baseUrl: "https://gram.test", fetch: fake.fetch });
    const prepared = await session.client.devicesPrepare({
      account: "0.0.200",
      devicePk: devicePkB64(device),
    });
    expect(prepared.template).toMatch(/gram: link device/);
    await session.client.devicesRegister({
      text: prepared.template,
      sig: "dGVzdHNpZ25hdHVyZW1hcA",
      keyType: "ed25519",
    });
    await session.authenticate("0.0.200", device);
    const listed = await session.client.devicesList();
    expect(listed[0]?.inboxTopic).toBe(prepared.inboxTopic);

    const put = await session.client.keypackagesPut({
      packages: ["abcdefghijklmnopqrstuvwx"],
    });
    expect(put.stored).toBe(1);
    expect((await session.client.keypackagesCount()).remaining).toBe(1);

    const topic = await session.client.topicsCreate({ kind: "conversation", members: ["0.0.200"] });
    const posted = await session.client.topicsMessagesPost(
      topic.topicId,
      { envelope: "YWJj" },
      "idem-1",
    );
    expect(posted.topicId).toBe(topic.topicId);
    const history = await session.client.topicsMessagesGet(topic.topicId, { after: 0 });
    expect(history.messages).toHaveLength(1);

    const dm = await session.client.dmsCreate({ peer: "0.0.300" });
    expect(dm.topicId).toMatch(/^0\.0\./);
    const group = await session.client.groupsCreate({ members: ["0.0.300"] });
    expect(group.conversationId.length).toBeGreaterThan(0);

    const upload = await session.client.blobsPresignUpload({
      size: 12,
      sha256: encodeBase64Url(new Uint8Array(32)),
      purpose: "attachment",
    });
    expect(upload.blobId).toHaveLength(22);
    const download = await session.client.blobsPresignDownload(upload.blobId);
    expect(download.downloadUrl).toMatch(/^https:/);

    const server = await session.client.serversCreate({ name: "Hangout" });
    const invite = await session.client.invitesCreate({ serverId: server.id });
    const looked = await session.client.invitesGet(invite.code);
    expect(looked.code).toBe(invite.code);
    const joined = await session.client.invitesJoin(invite.code);
    expect(joined.status).toBe("pending");

    const ticket = await session.client.wsTicket();
    expect(ticket.ticket).toBe("ticket-1");
    expect(session.client.wsUrl(ticket.ticket)).toMatch(/\/v1\/ws\?ticket=/);

    const sync = createTopicSync({
      client: session.client,
      onEvent: () => {},
      WebSocketImpl: class {
        readyState = 1;
        addEventListener() {}
        send() {}
        close() {}
      } as unknown as typeof WebSocket,
    });
    sync.start([topic.topicId]);
    sync.stop();

    await session.client.devicesRevoke({ envelope: "YWJj" }).catch(() => {
      // Fake revoke rejects a dummy envelope; the client still targets /v1/devices/revoke.
    });
    const revoke = await fake.fetch("https://gram.test/v1/devices/revoke", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ envelope: "YWJj" }),
    });
    expect(revoke.status).toBeGreaterThanOrEqual(400);
  });
});
