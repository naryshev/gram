import {
  ErrorCode,
  WsTypingClientMessageSchema,
  type TypingIndicatorsSettings,
  type WsTypingClientMessage,
  type WsTypingEvent,
} from "@gram/api-client";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { accounts, acl, conversations } from "../db/schema.js";
import { HttpError } from "../errors.js";
import type { ApiRuntime } from "../runtime.js";
import type { Client } from "./hub.js";

const WINDOW_MS = 3000;
const MAX_STOPS = 3;
const MAX_ENTRIES = 10_000;

interface Window {
  count: number;
  resetAt: number;
}

export async function getTypingIndicatorsSettings(
  db: Database,
  account: string,
): Promise<TypingIndicatorsSettings> {
  const rows = await db
    .select({ enabled: accounts.typingIndicatorsEnabled })
    .from(accounts)
    .where(eq(accounts.account, account))
    .limit(1);
  if (!rows[0]) throw new HttpError(404, ErrorCode.NOT_FOUND, "account not found");
  return { typingIndicators: rows[0].enabled };
}

export class TypingService {
  private readonly cache = new Map<string, boolean>();
  private readonly loading = new Map<string, Promise<void>>();
  private readonly disabling = new Set<string>();
  private generation = 0;
  private readonly limits = new Map<string, Window>();
  private readonly queues = new Map<string, { tail: Promise<void>; size: number }>();
  private readonly patches = new Map<string, Promise<unknown>>();
  private lastSweep = 0;

  constructor(private readonly db: Database) {}

  private consume(key: string, max: number): boolean {
    const now = Date.now();
    if (now - this.lastSweep >= WINDOW_MS) {
      this.lastSweep = now;
      for (const [k, v] of this.limits) {
        if (v.resetAt <= now) this.limits.delete(k);
      }
    }
    const current = this.limits.get(key);
    if (current && current.resetAt > now) {
      if (current.count >= max) return false;
      current.count += 1;
      return true;
    }
    if (this.limits.size >= MAX_ENTRIES && !current) return false;
    this.limits.set(key, { count: 1, resetAt: now + WINDOW_MS });
    return true;
  }

  private allow(client: Client, target: string, state: "start" | "stop"): boolean {
    const key = JSON.stringify([client.account, client.deviceId, target, state]);
    return this.consume(key, state === "start" ? 1 : MAX_STOPS);
  }

  private async loadSettings(wanted: readonly string[]): Promise<void> {
    const missing = [...new Set(wanted)].filter((a) => !this.cache.has(a) && !this.loading.has(a));
    if (missing.length > 0) {
      const generation = this.generation;
      const promise = (async () => {
        const rows = await this.db
          .select({ account: accounts.account, enabled: accounts.typingIndicatorsEnabled })
          .from(accounts)
          .where(inArray(accounts.account, missing));
        if (generation !== this.generation) return;
        for (const row of rows) {
          if (!this.disabling.has(row.account)) this.cache.set(row.account, row.enabled);
        }
        if (this.cache.size > MAX_ENTRIES) {
          for (const key of this.cache.keys()) {
            this.cache.delete(key);
            if (this.cache.size <= MAX_ENTRIES) break;
          }
        }
      })();
      for (const a of missing) this.loading.set(a, promise);
      try {
        await promise;
      } finally {
        for (const a of missing) {
          if (this.loading.get(a) === promise) this.loading.delete(a);
        }
      }
    }
    await Promise.all(wanted.map((a) => this.loading.get(a)).filter((p) => p !== undefined));
  }

  private enabled(account: string): boolean {
    return !this.disabling.has(account) && this.cache.get(account) === true;
  }

  handle(runtime: ApiRuntime, client: Client, raw: unknown): void {
    const parsed = WsTypingClientMessageSchema.safeParse(raw);
    if (!parsed.success) return;
    const message = parsed.data;
    const target =
      "topicId" in message ? "topic:" + message.topicId : "conversation:" + message.conversationId;
    if (!this.allow(client, target, message.state)) return;
    if (!this.consume(JSON.stringify([client.account, client.deviceId, "all"]), 30)) return;

    const deviceKey = JSON.stringify([client.account, client.deviceId]);
    const queue = this.queues.get(deviceKey) ?? { tail: Promise.resolve(), size: 0 };
    if (queue.size >= 8) return;
    queue.size += 1;
    this.queues.set(deviceKey, queue);
    queue.tail = queue.tail
      .then(() => this.deliver(runtime, client, message))
      .catch(() => {
        // Typing is ephemeral; unauthorized and failed events are dropped silently.
      })
      .finally(() => {
        queue.size -= 1;
        if (queue.size === 0 && this.queues.get(deviceKey) === queue) {
          this.queues.delete(deviceKey);
        }
      });
  }

  private async deliver(
    runtime: ApiRuntime,
    client: Client,
    message: WsTypingClientMessage,
  ): Promise<void> {
    await this.loadSettings([client.account]);
    if (!this.enabled(client.account)) return;
    const match =
      "topicId" in message
        ? eq(conversations.topicId, message.topicId)
        : eq(conversations.id, message.conversationId);
    const rows = await this.db
      .select({ id: conversations.id, topicId: conversations.topicId, account: acl.account })
      .from(conversations)
      .innerJoin(acl, eq(acl.conversationId, conversations.id))
      .where(and(match, isNull(conversations.hiddenAt)));
    const conversation = rows[0];
    if (!conversation) return;
    const members = new Set(rows.map((r) => r.account));
    if (!members.has(client.account)) return;
    if (!this.allow(client, "resolved:" + conversation.id, message.state)) return;

    const recipients = runtime.hub
      .topicClients(conversation.topicId)
      .filter((c) => c.account !== client.account && members.has(c.account));
    await this.loadSettings([client.account, ...recipients.map((c) => c.account)]);
    if (!this.enabled(client.account) || client.socket.readyState !== 1) return;

    const event: WsTypingEvent = {
      type: "typing",
      conversationId: conversation.id,
      topicId: conversation.topicId,
      account: client.account,
      state: message.state,
    };
    const payload = JSON.stringify(event);
    const current = new Set(runtime.hub.topicClients(conversation.topicId));
    for (const recipient of recipients) {
      if (current.has(recipient) && this.enabled(recipient.account)) {
        recipient.socket.send(payload);
      }
    }
  }

  async update(
    account: string,
    input: TypingIndicatorsSettings,
  ): Promise<TypingIndicatorsSettings> {
    const previous = this.patches.get(account) ?? Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(async () => {
        if (!input.typingIndicators) this.disabling.add(account);
        this.generation += 1;
        this.cache.delete(account);
        try {
          const updated = await this.db
            .update(accounts)
            .set({ typingIndicatorsEnabled: input.typingIndicators })
            .where(eq(accounts.account, account))
            .returning({ account: accounts.account });
          if (!updated[0]) throw new HttpError(404, ErrorCode.NOT_FOUND, "account not found");
          return { typingIndicators: input.typingIndicators };
        } finally {
          this.generation += 1;
          this.cache.delete(account);
          this.loading.delete(account);
          this.disabling.delete(account);
        }
      });
    this.patches.set(account, run);
    try {
      return await run;
    } finally {
      if (this.patches.get(account) === run) this.patches.delete(account);
    }
  }
}

const services = new WeakMap<ApiRuntime, TypingService>();

export function typingService(db: Database, runtime: ApiRuntime): TypingService {
  let service = services.get(runtime);
  if (!service) {
    service = new TypingService(db);
    services.set(runtime, service);
  }
  return service;
}
