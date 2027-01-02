import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  customType,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

const bytea = customType<{ data: Uint8Array; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
  toDriver(value: Uint8Array): Buffer {
    return Buffer.from(value);
  },
  fromDriver(value: Buffer): Uint8Array {
    return new Uint8Array(value);
  },
});

export const accounts = pgTable("accounts", {
  account: text("account").primaryKey(),
  network: text("network").notNull(),
  readReceiptsEnabled: boolean("read_receipts_enabled").notNull().default(true),
  typingIndicatorsEnabled: boolean("typing_indicators_enabled").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const devices = pgTable(
  "devices",
  {
    account: text("account")
      .notNull()
      .references(() => accounts.account),
    deviceId: text("device_id").notNull(),
    devicePk: text("device_pk").notNull(),
    inboxTopic: text("inbox_topic"),
    label: text("label"),
    deviceLabel: text("device_label"),
    status: text("status").notNull(),
    linkedSeq: bigint("linked_seq", { mode: "number" }),
    revokedSeq: bigint("revoked_seq", { mode: "number" }),
    bindingText: text("binding_text"),
    bindingSig: text("binding_sig"),
    bindingKeyType: text("binding_key_type"),
    linkedAt: timestamp("linked_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    linkedConsensusTs: text("linked_consensus_ts"),
    revokeEnvelope: text("revoke_envelope"),
    revokedConsensusTs: text("revoked_consensus_ts"),
    dirTopic: text("dir_topic"),
    installationId: text("installation_id"),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    bindingVersion: text("binding_version"),
  },
  (table) => [
    primaryKey({ columns: [table.account, table.deviceId] }),
    uniqueIndex("devices_device_pk_uidx").on(table.devicePk),
  ],
);

export const keyPackages = pgTable("key_packages", {
  id: text("id").primaryKey(),
  account: text("account").notNull(),
  deviceId: text("device_id").notNull(),
  blob: text("blob").notNull(),
  lastResort: boolean("last_resort").notNull().default(false),
  claimedAt: timestamp("claimed_at", { withTimezone: true }),
});

export const conversations = pgTable("conversations", {
  id: text("id").primaryKey(),
  topicId: text("topic_id").notNull().unique(),
  kind: text("kind").notNull(),
  serverId: text("server_id"),
  channelId: text("channel_id"),
  createdBy: text("created_by").notNull(),
  dmPairKey: text("dm_pair_key"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  hiddenAt: timestamp("hidden_at", { withTimezone: true }),
  name: text("name"),
  avatar: text("avatar"),
  isAnnouncement: boolean("is_announcement").notNull().default(false),
});

export const acl = pgTable(
  "acl",
  {
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id),
    account: text("account").notNull(),
    role: text("role").notNull(),
  },
  (table) => [primaryKey({ columns: [table.conversationId, table.account] })],
);

export const conversationPendingMembers = pgTable(
  "conversation_pending_members",
  {
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    account: text("account").notNull(),
    invitedBy: text("invited_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    inviteCode: text("invite_code").references(() => invites.code, { onDelete: "set null" }),
    adminAdded: boolean("admin_added").notNull().default(false),
  },
  (table) => [
    primaryKey({ columns: [table.conversationId, table.account] }),
    index("conversation_pending_members_invite_code_idx").on(table.inviteCode),
  ],
);

/** Server-side record that an account was removed from a conversation (migration 0022). */
export const conversationRemovals = pgTable(
  "conversation_removals",
  {
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    account: text("account").notNull(),
    removedAt: timestamp("removed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.conversationId, table.account] }),
    index("conversation_removals_account_idx").on(table.account),
  ],
);

/** Server-side record that an account was kicked from a community (migration 0022). */
export const serverRemovals = pgTable(
  "server_removals",
  {
    serverId: text("server_id")
      .notNull()
      .references(() => servers.id, { onDelete: "cascade" }),
    account: text("account").notNull(),
    removedAt: timestamp("removed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.serverId, table.account] }),
    index("server_removals_account_idx").on(table.account),
  ],
);

export const conversationReceipts = pgTable(
  "conversation_receipts",
  {
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    account: text("account").notNull(),
    deliveredSeq: bigint("delivered_seq", { mode: "number" }).notNull().default(0),
    seenSeq: bigint("seen_seq", { mode: "number" }).default(0),
    opaqueMarker: text("opaque_marker"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.conversationId, table.account] }),
    foreignKey({
      name: "conversation_receipts_acl_fk",
      columns: [table.conversationId, table.account],
      foreignColumns: [acl.conversationId, acl.account],
    }).onDelete("cascade"),
    index("conversation_receipts_account_idx").on(table.account),
    check(
      "conversation_receipts_opaque_marker_length_check",
      sql`${table.opaqueMarker} IS NULL OR char_length(${table.opaqueMarker}) <= 512`,
    ),
    check(
      "conversation_receipts_seen_delivered_check",
      sql`${table.seenSeq} IS NULL OR ${table.seenSeq} <= ${table.deliveredSeq}`,
    ),
  ],
);

export const deviceConversations = pgTable(
  "device_conversations",
  {
    account: text("account").notNull(),
    deviceId: text("device_id").notNull(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id),
  },
  (table) => [primaryKey({ columns: [table.account, table.deviceId, table.conversationId] })],
);

export const servers = pgTable("servers", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  icon: text("icon"),
  avatar: text("avatar"),
  owner: text("owner").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  isPublic: boolean("is_public").notNull().default(false),
  description: text("description").notNull().default(""),
  announcementsConversationId: text("announcements_conversation_id").references(() => conversations.id, { onDelete: "set null" }),
  generalConversationId: text("general_conversation_id").references(() => conversations.id, { onDelete: "set null" }),
});

export const channels = pgTable("channels", {
  id: text("id").primaryKey(),
  serverId: text("server_id")
    .notNull()
    .references(() => servers.id),
  name: text("name").notNull(),
  conversationId: text("conversation_id").references(() => conversations.id),
  isPrivate: boolean("is_private").notNull().default(false),
});

export const serverMembers = pgTable(
  "server_members",
  {
    serverId: text("server_id")
      .notNull()
      .references(() => servers.id),
    account: text("account").notNull(),
    role: text("role").notNull(),
    status: text("status").notNull(),
  },
  (table) => [primaryKey({ columns: [table.serverId, table.account] })],
);

export const invites = pgTable("invites", {
  code: text("code").primaryKey(),
  serverId: text("server_id").references(() => servers.id),
  conversationId: text("conversation_id"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdBy: text("created_by").notNull(),
  maxUses: integer("max_uses"),
  uses: integer("uses").notNull().default(0),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  autoApprove: boolean("auto_approve").notNull().default(false),
  targetConversationId: text("target_conversation_id").references(() => conversations.id, {
    onDelete: "cascade",
  }),
}, (table) => [index("invites_target_conversation_id_idx").on(table.targetConversationId)]);

export const inviteRedemptions = pgTable(
  "invite_redemptions",
  {
    code: text("code")
      .notNull()
      .references(() => invites.code),
    account: text("account").notNull(),
    redeemedAt: timestamp("redeemed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.code, table.account] })],
);

export const devicePrepares = pgTable(
  "device_prepares",
  {
    account: text("account").notNull(),
    devicePk: text("device_pk").notNull(),
    deviceId: text("device_id").notNull(),
    inboxTopic: text("inbox_topic").notNull(),
    deviceLabel: text("device_label"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    installationId: text("installation_id"),
  },
  (table) => [primaryKey({ columns: [table.account, table.devicePk] })],
);

export const relayState = pgTable("relay_state", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

export const relayTopics = pgTable(
  "relay_topics",
  {
    topicId: text("topic_id").primaryKey(),
    memo: text("memo").notNull().default(""),
    nextSeq: bigint("next_seq", { mode: "number" }).notNull().default(0),
    isDirectory: boolean("is_directory").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("relay_topics_directory_uidx")
      .on(table.isDirectory)
      .where(sql`${table.isDirectory} = true`),
  ],
);

export const blobUsage = pgTable(
  "blob_usage",
  {
    account: text("account").notNull(),
    day: text("day").notNull(),
    bytes: bigint("bytes", { mode: "number" }).notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.account, table.day] })],
);

export const blobs = pgTable("blobs", {
  id: text("id").primaryKey(),
  uploader: text("uploader").notNull(),
  size: integer("size").notNull(),
  sha256: text("sha256").notNull(),
  purpose: text("purpose").notNull(),
  conversationId: text("conversation_id").references(() => conversations.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const pushSubs = pgTable("push_subs", {
  id: text("id").primaryKey(),
  account: text("account").notNull(),
  endpoint: text("endpoint").notNull(),
  keys: jsonb("keys").notNull(),
});

export const hcsCache = pgTable(
  "hcs_cache",
  {
    topicId: text("topic_id").notNull(),
    sequence: bigint("sequence", { mode: "number" }).notNull(),
    consensusTs: text("consensus_ts").notNull(),
    payload: bytea("payload").notNull(),
    initialTransactionId: text("initial_transaction_id").notNull().default(""),
    chunkNumber: integer("chunk_number").notNull().default(1),
    chunkTotal: integer("chunk_total").notNull().default(1),
    payerAccountId: text("payer_account_id"),
  },
  (table) => [primaryKey({ columns: [table.topicId, table.sequence] })],
);

export const idempotency = pgTable(
  "idempotency",
  {
    key: text("key").notNull(),
    account: text("account").notNull(),
    topicId: text("topic_id").notNull(),
    status: text("status").notNull().default("done"),
    response: jsonb("response").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.account, table.topicId, table.key] })],
);

export const wsTickets = pgTable("ws_tickets", {
  ticketHash: text("ticket_hash").primaryKey(),
  account: text("account").notNull(),
  deviceId: text("device_id").notNull(),
  devicePk: text("device_pk").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  consumedAt: timestamp("consumed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const authChallenges = pgTable("auth_challenges", {
  nonce: text("nonce").primaryKey(),
  account: text("account").notNull(),
  devicePk: text("device_pk").notNull(),
  text: text("text").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  consumedAt: timestamp("consumed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const refreshTokens = pgTable("refresh_tokens", {
  id: text("id").primaryKey(),
  account: text("account").notNull(),
  deviceId: text("device_id").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  familyId: text("family_id"),
  replacedBy: text("replaced_by"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const friendRequests = pgTable("friend_requests", {
  id: text("id").primaryKey(),
  fromAccount: text("from_account").notNull(),
  toAccount: text("to_account").notNull(),
  introMessage: text("intro_message"),
  status: text("status").notNull(),
  conversationId: text("conversation_id").references(() => conversations.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const walletDirectory = pgTable("wallet_directory", {
  account: text("account").primaryKey(),
  handle: text("handle"),
  avatarUrl: text("avatar_url"),
  hbarBalanceTinybar: text("hbar_balance_tinybar"),
  nftTokenIds: text("nft_token_ids").array().notNull().default([]),
  isContract: boolean("is_contract").notNull().default(false),
  lastActiveAt: timestamp("last_active_at", { withTimezone: true }),
  indexedAt: timestamp("indexed_at", { withTimezone: true }).notNull().defaultNow(),
});

export const pendingDms = pgTable(
  "pending_dms",
  {
    id: text("id").primaryKey(),
    senderAccount: text("sender_account").notNull(),
    recipientAccount: text("recipient_account").notNull(),
    messageCount: integer("message_count").notNull(),
    firstAt: timestamp("first_at", { withTimezone: true }).notNull().defaultNow(),
    lastAt: timestamp("last_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    flushedAt: timestamp("flushed_at", { withTimezone: true }),
    dismissedAt: timestamp("dismissed_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("pending_dms_sender_recipient_uidx").on(table.senderAccount, table.recipientAccount),
    index("pending_dms_expires_at_idx").on(table.expiresAt),
  ],
);

export const pendingDmDailyUsage = pgTable(
  "pending_dm_daily_usage",
  {
    senderAccount: text("sender_account").notNull(),
    day: text("day").notNull(),
    count: integer("count").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.senderAccount, table.day] })],
);

export const deviceManageChallenges = pgTable("device_manage_challenges", {
  nonce: text("nonce").primaryKey(),
  account: text("account").notNull(),
  action: text("action").notNull(),
  deviceId: text("device_id"),
  text: text("text").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  consumedAt: timestamp("consumed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Per-account chat-list state (migration 0021). Scoped to one account only. */
export const accountChatThreads = pgTable(
  "account_chat_threads",
  {
    account: text("account").notNull(),
    threadKey: text("thread_key").notNull(),
    hidden: boolean("hidden").notNull().default(false),
    hiddenAt: timestamp("hidden_at", { withTimezone: true }),
    clearedUpToSeq: bigint("cleared_up_to_seq", { mode: "number" }).notNull().default(0),
    markedUnread: boolean("marked_unread").notNull().default(false),
    readUpTo: integer("read_up_to"),
    muted: boolean("muted"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.account, table.threadKey] })],
);

/** Allow-listed per-account client settings (migration 0021). */
export const accountClientSettings = pgTable("account_client_settings", {
  account: text("account").primaryKey(),
  settings: jsonb("settings").notNull().default({}),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const walletSigninChallenges = pgTable("wallet_signin_challenges", {
  nonce: text("nonce").primaryKey(),
  account: text("account").notNull(),
  devicePk: text("device_pk").notNull(),
  deviceId: text("device_id").notNull(),
  installationId: text("installation_id").notNull(),
  network: text("network").notNull(),
  domain: text("domain").notNull(),
  inboxTopic: text("inbox_topic").notNull(),
  dirTopic: text("dir_topic").notNull(),
  revokeDeviceId: text("revoke_device_id"),
  message: text("message").notNull(),
  issuedAt: timestamp("issued_at", { withTimezone: true }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  consumedAt: timestamp("consumed_at", { withTimezone: true }),
  signatureHash: text("signature_hash"),
  resultDeviceId: text("result_device_id"),
  resultReplaced: boolean("result_replaced"),
  sessionJti: text("session_jti"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Encrypted chat-history backup metadata (migration 0024). Ciphertext is in S3. */
export const historyBackupAccounts = pgTable("history_backup_accounts", {
  account: text("account")
    .primaryKey()
    .references(() => accounts.account),
  enabled: boolean("enabled").notNull().default(true),
  generation: integer("generation").notNull().default(1),
  totalBytes: bigint("total_bytes", { mode: "number" }).notNull().default(0),
  chunkCount: integer("chunk_count").notNull().default(0),
  wrapperCount: integer("wrapper_count").notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const historyBackupChunks = pgTable(
  "history_backup_chunks",
  {
    account: text("account")
      .notNull()
      .references(() => accounts.account),
    chunkId: text("chunk_id").notNull(),
    keyId: text("key_id").notNull(),
    seq: integer("seq").notNull(),
    size: integer("size").notNull(),
    objectKey: text("object_key").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.account, table.chunkId] }),
    index("history_backup_chunks_object_key_idx").on(table.objectKey),
  ],
);

export const historyBackupWrappers = pgTable(
  "history_backup_wrappers",
  {
    account: text("account")
      .notNull()
      .references(() => accounts.account),
    wrapperId: text("wrapper_id").notNull(),
    slot: text("slot").notNull(),
    seq: integer("seq").notNull(),
    size: integer("size").notNull(),
    objectKey: text("object_key").notNull(),
    revision: integer("revision").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.account, table.slot] }),
    index("history_backup_wrappers_id_idx").on(table.account, table.wrapperId),
    index("history_backup_wrappers_object_key_idx").on(table.objectKey),
  ],
);

export const historyBackupManifestRefs = pgTable(
  "history_backup_manifest_refs",
  {
    account: text("account")
      .notNull()
      .references(() => accounts.account),
    generation: integer("generation").notNull(),
    chunkId: text("chunk_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.account, table.generation, table.chunkId] })],
);

export const historyBackupWrapKeys = pgTable(
  "history_backup_wrap_keys",
  {
    account: text("account")
      .notNull()
      .references(() => accounts.account),
    deviceId: text("device_id").notNull(),
    wrapPk: text("wrap_pk").notNull(),
    wrapSig: text("wrap_sig").notNull(),
    keyId: text("key_id").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.account, table.deviceId] })],
);

export const historyBackupPendingDeletes = pgTable(
  "history_backup_pending_deletes",
  {
    objectKey: text("object_key").primaryKey(),
    account: text("account").notNull(),
    state: text("state").notNull().default("tombstone"),
    notBefore: timestamp("not_before", { withTimezone: true }).notNull().defaultNow(),
    size: integer("size").notNull().default(0),
    kind: text("kind").notNull().default("chunk"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("history_backup_pending_deletes_account_idx").on(table.account)],
);

export const historyBackupObjects = pgTable(
  "history_backup_objects",
  {
    account: text("account")
      .notNull()
      .references(() => accounts.account),
    objectKey: text("object_key").notNull(),
    state: text("state").notNull(),
    generation: integer("generation").notNull(),
    refcount: integer("refcount").notNull().default(0),
    reservedBytes: integer("reserved_bytes").notNull().default(0),
    kind: text("kind").notNull(),
    attemptId: text("attempt_id").notNull().default("legacy"),
    contentId: text("content_id").notNull().default(""),
    notBefore: timestamp("not_before", { withTimezone: true }).notNull().defaultNow(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.account, table.objectKey] }),
    index("history_backup_objects_sweep_idx").on(table.state, table.nextAttemptAt),
    index("history_backup_objects_content_idx").on(table.account, table.contentId, table.generation),
  ],
);
