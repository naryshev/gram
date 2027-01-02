import { groupAvatarHash } from "../src/lib/group-avatar.js";
import {
  buildBindingText,
  decodeBase64Url,
  encodeBase64Url,
  parseBindingText,
} from "@gram/protocol";

interface DeviceRow {
  account: string;
  deviceId: string;
  devicePk: string;
  inboxTopic: string;
  text: string;
  sig: string;
  keyType: "ed25519" | "ecdsa";
  status: "active" | "revoked";
  sequence: number;
  consensusTimestamp: string;
  revokeEnvelope?: string;
  revokedSequence?: number;
  revokedConsensusTimestamp?: string;
}

interface TopicMessage {
  firstSeq: number;
  lastSeq: number;
  consensusTimestamp: string;
  payload: string;
}

export interface FakeV1 {
  fetch: typeof fetch;
  directoryTopic: string;
  /** Account behind a bearer access token, for tests that stub individual endpoints. */
  accountForToken(authorization: string | null): string | null;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function error(status: number, code: string, message: string): Response {
  return json({ error: { code, message } }, status);
}

export function createFakeV1(options: { directoryTopic?: string; enableConversationsList?: boolean } = {}): FakeV1 {
  const directoryTopic = options.directoryTopic ?? "0.0.77";
  const devices: DeviceRow[] = [];
  const prepares = new Map<string, { inboxTopic: string; template: string; deviceId: string }>();
  const challenges = new Map<string, { account: string; devicePk: string; text: string }>();
  const tokens = new Map<
    string,
    { account: string; devicePk: string; kind: "access" | "refresh" }
  >();
  const topics = new Map<string, TopicMessage[]>();
  const conversations = new Map<
    string,
    {
      topicId: string;
      kind: "dm" | "group" | "channel";
      owner: string;
      members: string[];
      name: string | null;
      avatar: string | null;
      pendingMembers: Array<{ account: string; invitedBy: string; createdAt: string }>;
      createdAt: string;
    }
  >();
  const dms = new Map<string, { conversationId: string; topicId: string }>();
  const packages = new Map<string, string[]>();
  const lastResort = new Map<string, string>();
  const servers = new Map<string, { name: string; owner: string }>();
  const invites = new Map<
    string,
    { serverId: string | null; conversationId: string | null; expires: string }
  >();
  let nextTopic = 8000;
  let nextSeq = 1;
  let nextServer = 1;
  let nextFriendReq = 1;
  interface FakeFriendReq {
    id: string;
    fromAccount: string;
    toAccount: string;
    introMessage: string | null;
    status: "pending" | "accepted" | "declined";
    conversationId: string | null;
    createdAt: string;
    updatedAt: string;
  }
  const friendRequests: FakeFriendReq[] = [];

  function topicMessages(topicId: string): TopicMessage[] {
    const existing = topics.get(topicId);
    if (existing) return existing;
    const created: TopicMessage[] = [];
    topics.set(topicId, created);
    return created;
  }

  function mintTopic(): string {
    const topicId = `0.0.${nextTopic++}`;
    topicMessages(topicId);
    return topicId;
  }

  function stamp(): string {
    return `${Math.floor(Date.now() / 1000)}.${String(nextSeq).padStart(9, "0")}`;
  }

  function authDevice(request: Request): DeviceRow | null {
    const header = request.headers.get("authorization");
    if (!header?.startsWith("Bearer ")) return null;
    const token = tokens.get(header.slice(7));
    if (!token) return null;
    return (
      devices.find(
        (item) =>
          item.account === token.account &&
          item.devicePk === token.devicePk &&
          item.status === "active",
      ) ?? null
    );
  }

  function directoryFor(account: string) {
    const rows = devices.filter((item) => item.account === account);
    const inboxTopics: Record<string, string> = {};
    for (const row of rows) inboxTopics[row.deviceId] = row.inboxTopic;
    return {
      devices: rows.map((row) => ({
        deviceId: row.deviceId,
        binding: { text: row.text, sig: row.sig, keyType: row.keyType },
        hcs: {
          topicId: directoryTopic,
          sequence: row.sequence,
          consensusTimestamp: row.consensusTimestamp,
        },
        status: row.status,
        ...(row.status === "revoked" && row.revokeEnvelope && row.revokedSequence
          ? {
              revocation: {
                envelope: row.revokeEnvelope,
                hcs: {
                  topicId: directoryTopic,
                  sequence: row.revokedSequence,
                  consensusTimestamp: row.revokedConsensusTimestamp ?? row.consensusTimestamp,
                },
              },
            }
          : {}),
      })),
      inboxTopics,
    };
  }

  const fetchImpl: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();
    const body =
      method === "GET" || method === "DELETE" ? null : await request.json().catch(() => ({}));

    if (method === "POST" && path === "/v1/devices/prepare") {
      const account = String(body.account ?? "");
      const devicePk = String(body.devicePk ?? "");
      const raw = decodeBase64Url(devicePk);
      if (!raw || raw.length !== 32) return error(400, "INVALID_REQUEST", "devicePk invalid");
      const deviceId = [...raw.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
      // device-id is SHA-256 prefix; tests use real keys so compute via protocol in register.
      const inboxTopic = mintTopic();
      const issued = new Date();
      const expires = new Date(issued.getTime() + 179 * 24 * 60 * 60 * 1000);
      const hex = [...raw].map((b) => b.toString(16).padStart(2, "0")).join("");
      const { deriveDeviceId } = await import("@gram/protocol");
      const realId = deriveDeviceId(raw);
      const template = buildBindingText({
        network: "mainnet",
        account,
        deviceId: realId,
        deviceSigningKeyHex: hex,
        inboxTopic,
        dirTopic: directoryTopic,
        issuedAt: issued.toISOString().replace(/\.\d{3}Z$/, "Z"),
        expiresAt: expires.toISOString().replace(/\.\d{3}Z$/, "Z"),
        nonce: "ab".repeat(16),
      });
      prepares.set(`${account}:${devicePk}`, { inboxTopic, template, deviceId: realId });
      void deviceId;
      return json({ inboxTopic, dirTopic: directoryTopic, network: "mainnet", template });
    }

    if (method === "POST" && path === "/v1/devices/register") {
      const parsed = parseBindingText(String(body.text ?? ""));
      if (!parsed) return error(400, "INVALID_REQUEST", "binding text is invalid");
      const sequence = nextSeq++;
      devices.push({
        account: parsed.account,
        deviceId: parsed.deviceId,
        devicePk: encodeBase64Url(
          Uint8Array.from(
            parsed.deviceSigningKeyHex.match(/.{2}/g)!.map((h) => Number.parseInt(h, 16)),
          ),
        ),
        inboxTopic: parsed.inboxTopic,
        text: String(body.text),
        sig: String(body.sig),
        keyType: body.keyType === "ecdsa" ? "ecdsa" : "ed25519",
        status: "active",
        sequence,
        consensusTimestamp: stamp(),
      });
      return json({ sequence, consensusTimestamp: stamp() });
    }

    if (method === "GET" && path.startsWith("/v1/directory/") && path !== "/v1/directory/") {
      const account = decodeURIComponent(path.slice("/v1/directory/".length));
      return json(directoryFor(account));
    }

    if (method === "GET" && path === "/v1/directory") {
      const accounts = (url.searchParams.get("accounts") ?? "").split(",").filter(Boolean);
      return json({
        results: accounts.map((account) => ({ account, directory: directoryFor(account) })),
      });
    }

    if (method === "POST" && path === "/v1/auth/challenge") {
      const nonce = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
      const text = `gram auth v1\nnonce:${nonce}\nexp:2099-01-01T00:00:00Z`;
      challenges.set(nonce, {
        account: String(body.account),
        devicePk: String(body.devicePk),
        text,
      });
      return json({ nonce, text });
    }

    if (method === "POST" && path === "/v1/auth/token") {
      const challenge = challenges.get(String(body.nonce));
      if (!challenge) return error(401, "CHALLENGE_INVALID", "challenge is invalid");
      const device = devices.find(
        (item) =>
          item.account === body.account &&
          item.devicePk === body.devicePk &&
          item.status === "active",
      );
      if (!device)
        return error(401, "DEVICE_NOT_ACTIVE", "device is not an active device of this account");
      const access = encodeBase64Url(crypto.getRandomValues(new Uint8Array(18)));
      const refresh = encodeBase64Url(crypto.getRandomValues(new Uint8Array(18)));
      tokens.set(access, { account: device.account, devicePk: device.devicePk, kind: "access" });
      tokens.set(refresh, { account: device.account, devicePk: device.devicePk, kind: "refresh" });
      return json({ access, refresh });
    }

    if (method === "POST" && path === "/v1/auth/refresh") {
      const header = request.headers.get("authorization");
      const token = header?.startsWith("Bearer ") ? tokens.get(header.slice(7)) : null;
      if (!token || token.kind !== "refresh")
        return error(401, "UNAUTHORIZED", "refresh token is invalid");
      const active = devices.find(
        (item) =>
          item.account === token.account &&
          item.devicePk === token.devicePk &&
          item.status === "active",
      );
      if (!active)
        return error(401, "DEVICE_NOT_ACTIVE", "device is not an active device of this account");
      const access = encodeBase64Url(crypto.getRandomValues(new Uint8Array(18)));
      tokens.set(access, { ...token, kind: "access" });
      return json({ access });
    }

    const device = authDevice(request);

    if (method === "GET" && path === "/v1/devices") {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      return json(
        devices
          .filter((item) => item.account === device.account)
          .map((item) => ({
            deviceId: item.deviceId,
            inboxTopic: item.inboxTopic,
            linkedAt: item.consensusTimestamp,
            ...(item.status === "revoked" ? { revokedAt: item.consensusTimestamp } : {}),
          })),
      );
    }

    if (method === "POST" && path === "/v1/devices/revoke") {
      const envelope = decodeBase64Url(String(body.envelope ?? ""));
      if (!envelope) return error(400, "INVALID_REQUEST", "envelope invalid");
      const { decodeEnvelope, decodeKeyRevokeBody, parseRevocationText } =
        await import("@gram/protocol");
      const decoded = decodeEnvelope(envelope);
      const revoke = decoded ? decodeKeyRevokeBody(decoded.body) : null;
      const parsed = revoke ? parseRevocationText(revoke.text) : null;
      if (!parsed) return error(400, "INVALID_REQUEST", "revoke text invalid");
      const row = devices.find(
        (item) => item.account === parsed.account && item.deviceId === parsed.deviceId,
      );
      const revokedSequence = nextSeq++;
      const revokedConsensusTimestamp = stamp();
      if (row) {
        row.status = "revoked";
        row.revokeEnvelope = String(body.envelope ?? "");
        row.revokedSequence = revokedSequence;
        row.revokedConsensusTimestamp = revokedConsensusTimestamp;
      }
      return json({ sequence: revokedSequence });
    }

    if (method === "PUT" && path === "/v1/keypackages") {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      const key = `${device.account}:${device.deviceId}`;
      const list = packages.get(key) ?? [];
      for (const item of body.packages as string[]) {
        if (body.lastResort) lastResort.set(key, item);
        else list.push(item);
      }
      packages.set(key, list);
      return json({ stored: (body.packages as string[]).length });
    }

    if (method === "GET" && path === "/v1/keypackages/count") {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      const list = packages.get(`${device.account}:${device.deviceId}`) ?? [];
      return json({ remaining: list.length });
    }

    if (method === "POST" && path === "/v1/keypackages/claim") {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      const target = devices.find(
        (item) =>
          item.account === body.account &&
          item.status === "active" &&
          (!body.deviceId || item.deviceId === body.deviceId),
      );
      if (!target) return error(404, "NOT_FOUND", "no key package");
      const key = `${target.account}:${target.deviceId}`;
      const list = packages.get(key) ?? [];
      const claimed = list.shift() ?? lastResort.get(key);
      packages.set(key, list);
      if (!claimed) return error(404, "NOT_FOUND", "no key package");
      return json({
        account: target.account,
        deviceId: target.deviceId,
        keyPackage: claimed,
        lastResort: !list.includes(claimed) && lastResort.get(key) === claimed,
      });
    }

    if (method === "POST" && path === "/v1/keypackages/claim-batch") {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      const results = [];
      for (const account of body.accounts as string[]) {
        const active = devices.filter(
          (item) => item.account === account && item.status === "active",
        );
        if (active.length === 0) {
          results.push({ account, deviceId: "0000000000000000", status: "inactive" });
          continue;
        }
        for (const item of active) {
          const key = `${item.account}:${item.deviceId}`;
          const list = packages.get(key) ?? [];
          const claimed = list.shift() ?? lastResort.get(key);
          packages.set(key, list);
          results.push({
            account: item.account,
            deviceId: item.deviceId,
            ...(claimed ? { keyPackage: claimed } : {}),
            status: claimed
              ? list.length === 0 && lastResort.get(key) === claimed
                ? "last-resort"
                : "ok"
              : "none",
          });
        }
      }
      return json({ results });
    }

    if (method === "POST" && path === "/v1/topics") {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      const members = [...new Set([device.account, ...((body.members as string[]) ?? [])])];
      if (body.kind === "conversation" && members.length === 1 && members[0] === device.account) {
        const key = `${device.account}:${device.account}`;
        const existing = dms.get(key);
        if (existing) return json({ ...existing, created: false });
        const topicId = mintTopic();
        const conversationId = encodeBase64Url(crypto.getRandomValues(new Uint8Array(12)));
        dms.set(key, { conversationId, topicId });
        conversations.set(conversationId, {
          topicId,
          kind: "dm",
          owner: device.account,
          members: [device.account],
          name: null,
          avatar: null,
          pendingMembers: [],
          createdAt: new Date().toISOString(),
        });
        return json({ topicId, conversationId, created: true });
      }
      const topicId = mintTopic();
      const conversationId = encodeBase64Url(crypto.getRandomValues(new Uint8Array(12)));
      conversations.set(conversationId, {
        topicId,
        kind: body.kind === "dm" ? "dm" : body.kind === "channel" ? "channel" : "group",
        owner: device.account,
        members,
        name: null,
        avatar: null,
        pendingMembers: [],
        createdAt: new Date().toISOString(),
      });
      return json({ topicId, conversationId, created: true });
    }

    if (method === "POST" && path === "/v1/dms") {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      const peer = String(body.peer);
      const key = [device.account, peer].sort().join(":");
      const existing = dms.get(key);
      if (existing) return json({ ...existing, created: false });
      const topicId = mintTopic();
      const conversationId = encodeBase64Url(crypto.getRandomValues(new Uint8Array(12)));
      dms.set(key, { conversationId, topicId });
      conversations.set(conversationId, {
        topicId,
        kind: "dm",
        owner: device.account,
        members: [...new Set([device.account, peer])],
        name: null,
        avatar: null,
        pendingMembers: [],
        createdAt: new Date().toISOString(),
      });
      return json({ conversationId, topicId, created: true });
    }

    if (method === "POST" && path === "/v1/groups") {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      const members = Array.isArray(body.members) ? (body.members as string[]) : [];
      if (members.length < 1) {
        return error(400, "INVALID_REQUEST", "Too small: expected array to have >=1 items");
      }
      const topicId = mintTopic();
      const conversationId = encodeBase64Url(crypto.getRandomValues(new Uint8Array(12)));
      conversations.set(conversationId, {
        topicId,
        kind: typeof body.serverId === "string" ? "channel" : "group",
        owner: device.account,
        members: [...new Set([device.account, ...members])],
        name: typeof body.name === "string" ? body.name : null,
        avatar: null,
        pendingMembers: [],
        createdAt: new Date().toISOString(),
      });
      return json({ conversationId, topicId });
    }

    if (options?.enableConversationsList && method === "GET" && path === "/v1/conversations") {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      const list = [];
      for (const [id, conv] of conversations.entries()) {
        if (!conv.members.includes(device.account)) continue;
        list.push({
          id,
          kind: conv.kind,
          topicId: conv.topicId,
          name: conv.name,
          avatarHash: conv.avatar ? await groupAvatarHash(conv.avatar) : null,
          role: conv.owner === device.account ? "owner" : "member",
          members: [...conv.members],
          pendingMembers: conv.owner === device.account ? [...conv.pendingMembers] : [],
          createdAt: conv.createdAt,
          updatedAt: conv.createdAt,
          messageCount: topicMessages(conv.topicId).length,
          lastMessageAt: null,
        });
      }
      return json({ conversations: list });
    }

    const avatarMatch = path.match(/^\/v1\/conversations\/([^/]+)\/avatar$/);
    if (method === "GET" && avatarMatch) {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      const id = decodeURIComponent(avatarMatch[1]!);
      const conv = conversations.get(id);
      if (!conv || !conv.members.includes(device.account)) {
        return error(403, "FORBIDDEN", "account is not on the conversation ACL");
      }
      const avatarHash = conv.avatar ? await groupAvatarHash(conv.avatar) : null;
      const etag = '"' + (avatarHash ?? "none") + '"';
      if (request.headers.get("if-none-match") === etag) {
        return new Response(null, { status: 304, headers: { etag } });
      }
      return json({ conversationId: id, avatar: conv.avatar, avatarHash });
    }

    const aclMatch = path.match(/^\/v1\/conversations\/([^/]+)\/acl$/);
    if (method === "PUT" && aclMatch) {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      const id = decodeURIComponent(aclMatch[1]!);
      const conv = conversations.get(id);
      if (!conv || conv.owner !== device.account) {
        return error(403, "FORBIDDEN", "only owners or admins may update the ACL");
      }
      const add = (body.add as string[]) ?? [];
      const remove = (body.remove as string[]) ?? [];
      conv.members = [...new Set([...conv.members, ...add])].filter((m) => !remove.includes(m));
      conv.pendingMembers = conv.pendingMembers.filter(
        (p) => !add.includes(p.account) && !remove.includes(p.account),
      );
      return json({ conversationId: id });
    }

    const convPatchMatch = path.match(/^\/v1\/conversations\/([^/]+)$/);
    if (method === "PATCH" && convPatchMatch) {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      const id = decodeURIComponent(convPatchMatch[1]!);
      const conv = conversations.get(id);
      if (!conv || conv.owner !== device.account) {
        return error(403, "FORBIDDEN", "only owners or admins may update a conversation");
      }
      if (conv.kind === "dm") {
        return error(400, "INVALID_REQUEST", "cannot update a DM");
      }
      if (typeof body.name === "string") conv.name = body.name.trim();
      if ("avatar" in body) conv.avatar = (body.avatar as string | null) ?? null;
      return json({ conversationId: id, name: conv.name, avatar: conv.avatar });
    }

    const pendingCompleteMatch = path.match(/^\/v1\/conversations\/([^/]+)\/pending\/complete$/);
    if (method === "POST" && pendingCompleteMatch) {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      const id = decodeURIComponent(pendingCompleteMatch[1]!);
      const conv = conversations.get(id);
      if (!conv || conv.owner !== device.account) {
        return error(403, "FORBIDDEN", "only owners or admins may manage pending members");
      }
      const account = String(body.account ?? "");
      const idx = conv.pendingMembers.findIndex((p) => p.account === account);
      if (idx !== -1) {
        conv.pendingMembers.splice(idx, 1);
        if (!conv.members.includes(account)) conv.members.push(account);
        return json({ conversationId: id, account, completed: true });
      }
      if (conv.members.includes(account)) {
        return json({ conversationId: id, account, completed: true });
      }
      return error(404, "NOT_FOUND", "pending invite not found");
    }

    const pendingAddMatch = path.match(/^\/v1\/conversations\/([^/]+)\/pending$/);
    if (method === "POST" && pendingAddMatch) {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      const id = decodeURIComponent(pendingAddMatch[1]!);
      const conv = conversations.get(id);
      if (!conv || conv.owner !== device.account) {
        return error(403, "FORBIDDEN", "only owners or admins may manage pending members");
      }
      const account = String(body.account ?? "");
      if (conv.members.includes(account)) {
        return error(409, "CONFLICT", "account is already a member of this conversation");
      }
      const existing = conv.pendingMembers.find((p) => p.account === account);
      if (existing) {
        return json({
          conversationId: id,
          account: existing.account,
          invitedBy: existing.invitedBy,
          createdAt: existing.createdAt,
          created: false,
        });
      }
      const entry = { account, invitedBy: device.account, createdAt: new Date().toISOString() };
      conv.pendingMembers.push(entry);
      return json({
        conversationId: id,
        account: entry.account,
        invitedBy: entry.invitedBy,
        createdAt: entry.createdAt,
        created: true,
      });
    }

    const pendingDelMatch = path.match(/^\/v1\/conversations\/([^/]+)\/pending\/([^/]+)$/);
    if (method === "DELETE" && pendingDelMatch) {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      const id = decodeURIComponent(pendingDelMatch[1]!);
      const account = decodeURIComponent(pendingDelMatch[2]!);
      const conv = conversations.get(id);
      if (!conv || conv.owner !== device.account) {
        return error(403, "FORBIDDEN", "only owners or admins may manage pending members");
      }
      const before = conv.pendingMembers.length;
      conv.pendingMembers = conv.pendingMembers.filter((p) => p.account !== account);
      return json({ conversationId: id, account, removed: conv.pendingMembers.length < before });
    }

    const messageMatch = path.match(/^\/v1\/topics\/([^/]+)\/messages$/);
    if (messageMatch) {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      const topicId = decodeURIComponent(messageMatch[1]!);
      if (method === "POST") {
        const sequence = nextSeq++;
        const row = {
          firstSeq: sequence,
          lastSeq: sequence,
          consensusTimestamp: stamp(),
          payload: String(body.envelope),
        };
        topicMessages(topicId).push(row);
        return json({
          firstSeq: row.firstSeq,
          lastSeq: row.lastSeq,
          consensusTimestamp: row.consensusTimestamp,
          topicId,
        });
      }
      const after = Number(url.searchParams.get("after") ?? "0");
      return json({
        messages: topicMessages(topicId).filter((item) => item.lastSeq > after),
      });
    }

    if (method === "POST" && (path === "/v1/blobs" || path === "/v1/blobs/presign-upload")) {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      const blobId = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
      return json({ blobId, uploadUrl: `https://blobs.test/upload/${blobId}` });
    }

    const downloadMatch = path.match(/^\/v1\/blobs\/([^/]+)\/presign-download$/);
    if (method === "GET" && downloadMatch) {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      return json({
        blobId: downloadMatch[1],
        downloadUrl: `https://blobs.test/download/${downloadMatch[1]}`,
      });
    }

    if (method === "POST" && path === "/v1/invites") {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      if (typeof body.serverId === "string" && !servers.has(body.serverId)) {
        return error(404, "NOT_FOUND", "server not found");
      }
      const code = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
      const expires =
        typeof body.expiresAt === "string" && body.expiresAt.length > 0
          ? body.expiresAt
          : new Date(Date.now() + 86400000).toISOString();
      invites.set(code, {
        serverId: typeof body.serverId === "string" ? body.serverId : null,
        conversationId: typeof body.conversationId === "string" ? body.conversationId : null,
        expires,
      });
      return json({ code, expires });
    }

    const inviteGet = path.match(/^\/v1\/invites\/([^/]+)$/);
    if (method === "GET" && inviteGet) {
      const stored = invites.get(inviteGet[1]!);
      const expires = stored?.expires ?? new Date(Date.now() + 86400000).toISOString();
      return json({
        code: inviteGet[1],
        serverId: stored?.serverId ?? null,
        conversationId: stored?.conversationId ?? null,
        expires,
        revoked: false,
        expired: Date.parse(expires) <= Date.now(),
        uses: 0,
        maxUses: null,
      });
    }

    const inviteJoin = path.match(/^\/v1\/invites\/([^/]+)\/(join|redeem)$/);
    if (method === "POST" && inviteJoin) {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      const stored = invites.get(inviteJoin[1]!);
      if (stored && Date.parse(stored.expires) <= Date.now()) {
        return error(410, "INVITE_EXPIRED", "invite has expired");
      }
      return json({
        serverId: stored?.serverId ?? null,
        conversationId: stored?.conversationId ?? null,
        status: "pending",
      });
    }

    if (method === "POST" && path === "/v1/ws/ticket") {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      return json({ ticket: "ticket-1", expires: new Date(Date.now() + 60000).toISOString() });
    }

    if (method === "GET" && path === "/v1/servers") {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      return json({
        servers: [...servers.entries()]
          .filter(([, srv]) => srv.owner === device.account)
          .map(([id, srv]) => ({ id, name: srv.name, owner: srv.owner, role: "owner" })),
      });
    }

    if (method === "POST" && path === "/v1/servers") {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      const id = `server-${nextServer++}`;
      servers.set(id, { name: typeof body.name === "string" ? body.name : "Community", owner: device.account });
      return json({ id, name: body.name, owner: device.account });
    }

    const serverInviteMatch = path.match(/^\/v1\/servers\/([^/]+)\/invites$/);
    if (method === "POST" && serverInviteMatch) {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      const serverId = serverInviteMatch[1]!;
      if (!servers.has(serverId)) {
        return error(403, "FORBIDDEN", "access denied to community");
      }
      const code = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
      const expires = new Date(Date.now() + 86400000).toISOString();
      invites.set(code, { serverId, conversationId: null, expires });
      return json({ code, expires });
    }

    if (method === "GET" && path === "/v1/friend-requests") {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      const incoming = friendRequests.filter(
        (r) => r.toAccount === device.account && r.status === "pending",
      );
      const outgoing = friendRequests.filter(
        (r) => r.fromAccount === device.account && r.status === "pending",
      );
      const friends = friendRequests.filter(
        (r) =>
          (r.fromAccount === device.account || r.toAccount === device.account) &&
          r.status === "accepted",
      );
      return json({ incoming, outgoing, friends });
    }

    if (method === "POST" && path === "/v1/friend-requests") {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      const toAccount = String(body.toAccount ?? "");
      const introMessage =
        typeof body.introMessage === "string" && body.introMessage.trim()
          ? body.introMessage.trim().slice(0, 500)
          : null;
      const now = new Date().toISOString();
      const reverse = friendRequests.find(
        (r) =>
          r.fromAccount === toAccount &&
          r.toAccount === device.account &&
          r.status === "pending",
      );
      if (reverse) {
        reverse.status = "accepted";
        reverse.conversationId = reverse.conversationId ?? `conv-${reverse.id}`;
        reverse.updatedAt = now;
        return json({ request: reverse, conversationId: reverse.conversationId }, 200);
      }
      const existing = friendRequests.find(
        (r) =>
          ((r.fromAccount === device.account && r.toAccount === toAccount) ||
            (r.fromAccount === toAccount && r.toAccount === device.account)) &&
          r.status !== "declined",
      );
      if (existing) {
        return json({ request: existing, conversationId: existing.conversationId }, 200);
      }
      const created: FakeFriendReq = {
        id: `fr-${nextFriendReq++}`,
        fromAccount: device.account,
        toAccount,
        introMessage,
        status: "pending",
        conversationId: null,
        createdAt: now,
        updatedAt: now,
      };
      friendRequests.push(created);
      return json({ request: created, conversationId: null }, 201);
    }

    const frAccept = path.match(/^\/v1\/friend-requests\/([^/]+)\/accept$/);
    if (method === "POST" && frAccept) {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      const req = friendRequests.find((r) => r.id === frAccept[1]);
      if (!req || req.toAccount !== device.account || req.status !== "pending") {
        return error(404, "NOT_FOUND", "friend request not found");
      }
      req.status = "accepted";
      req.conversationId = `conv-${req.id}`;
      req.updatedAt = new Date().toISOString();
      return json({ request: req, conversationId: req.conversationId });
    }

    const frDecline = path.match(/^\/v1\/friend-requests\/([^/]+)\/decline$/);
    if (method === "POST" && frDecline) {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      const req = friendRequests.find((r) => r.id === frDecline[1]);
      if (
        !req ||
        (req.toAccount !== device.account && req.fromAccount !== device.account) ||
        req.status !== "pending"
      ) {
        return error(404, "NOT_FOUND", "friend request not found");
      }
      req.status = "declined";
      req.updatedAt = new Date().toISOString();
      return json({ request: req });
    }

    const frRemove = path.match(/^\/v1\/friends\/([^/]+)$/);
    if (method === "DELETE" && frRemove) {
      if (!device) return error(401, "UNAUTHORIZED", "missing access token");
      const target = decodeURIComponent(frRemove[1]!);
      for (let i = friendRequests.length - 1; i >= 0; i--) {
        const r = friendRequests[i]!;
        if (
          r.status === "accepted" &&
          ((r.fromAccount === device.account && r.toAccount === target) ||
            (r.fromAccount === target && r.toAccount === device.account))
        ) {
          friendRequests.splice(i, 1);
        }
      }
      return json({ removed: true });
    }

    return error(404, "NOT_FOUND", `no fake route for ${method} ${path}`);
  };

  return {
    fetch: fetchImpl,
    directoryTopic,
    accountForToken(authorization) {
      const token = authorization?.replace(/^Bearer\s+/i, "") ?? "";
      const row = tokens.get(token);
      return row?.kind === "access" ? row.account : null;
    },
  };
}

export function apiChatOptions(fake: FakeV1) {
  return { apiUrl: "https://gram.test", fetch: fake.fetch };
}
