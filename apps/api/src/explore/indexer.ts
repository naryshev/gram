import { eq } from "drizzle-orm";
import { isAccountId } from "@gram/api-client";
import type { Database } from "../db/client.js";
import { devices } from "../db/schema.js";
import { enrichAndUpsertAccount, isZeroBalance } from "./service.js";
import { MirrorHttpError, type MirrorAccount, type MirrorFetcher } from "./mirror.js";

const ACCOUNT_PAGE_LIMIT = 25;
const TX_PAGE_LIMIT = 25;
const DEFAULT_INTERVAL_MS = 30_000;
const MAX_BACKOFF_MS = 5 * 60_000;
const INTER_REQUEST_DELAY_MS = 50;

export interface ExploreIndexerOptions {
  db: Database;
  mirror: MirrorFetcher;
  intervalMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  log?: { warn: (obj: unknown, msg?: string) => void; info?: (obj: unknown, msg?: string) => void };
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isAbort(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (typeof error === "object" && error !== null && "name" in error && error.name === "AbortError")
  );
}

export class ExploreIndexer {
  private readonly db: Database;
  private readonly mirror: MirrorFetcher;
  private readonly intervalMs: number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly log: ExploreIndexerOptions["log"];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private abort: AbortController | null = null;
  private running = false;
  private tickPromise: Promise<void> | null = null;
  private backoffMs: number;
  currentBackoffMs = 0;

  constructor(options: ExploreIndexerOptions) {
    this.db = options.db;
    this.mirror = options.mirror;
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.sleep = options.sleep ?? defaultSleep;
    this.log = options.log;
    this.backoffMs = this.intervalMs;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.abort = new AbortController();
    this.schedule(0);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.abort?.abort();
    if (this.tickPromise) {
      try {
        await this.tickPromise;
      } catch (error) {
        if (!isAbort(error)) {
          this.log?.warn({ err: error }, "explore indexer stopped after tick failure");
        }
      }
    }
    this.abort = null;
    this.tickPromise = null;
  }

  async tick(signal?: AbortSignal): Promise<void> {
    const abort = signal ?? this.abort?.signal ?? new AbortController().signal;
    const gramAccounts = await this.loadGramAccounts();
    for (const account of gramAccounts) {
      abort.throwIfAborted();
      await this.indexAccount(account, { allowZeroBalance: true, signal: abort });
      await this.pause(INTER_REQUEST_DELAY_MS, abort);
    }

    const recent = new Map<string, Date | null>();
    const transactions = await this.mirror.listRecentTransactions({ limit: TX_PAGE_LIMIT }, abort);
    for (const tx of transactions) {
      const activeAt = tx.consensusTimestamp
        ? new Date(Number(tx.consensusTimestamp.split(".")[0]) * 1000)
        : null;
      for (const account of tx.accounts) {
        if (!isAccountId(account)) continue;
        if (!recent.has(account)) recent.set(account, activeAt);
      }
    }

    for (const [account, activeAt] of recent) {
      abort.throwIfAborted();
      if (gramAccounts.has(account)) continue;
      await this.indexAccount(account, {
        allowZeroBalance: true,
        lastActiveAt: activeAt,
        signal: abort,
      });
      await this.pause(INTER_REQUEST_DELAY_MS, abort);
    }

    const listed = await this.mirror.listAccounts(
      { limit: ACCOUNT_PAGE_LIMIT, order: "desc" },
      abort,
    );
    for (const account of listed) {
      abort.throwIfAborted();
      if (gramAccounts.has(account.account) || recent.has(account.account)) continue;
      await this.considerListedAccount(account, abort);
      await this.pause(INTER_REQUEST_DELAY_MS, abort);
    }
  }

  private async loadGramAccounts(): Promise<Set<string>> {
    const rows = await this.db
      .selectDistinct({ account: devices.account })
      .from(devices)
      .where(eq(devices.status, "active"));
    return new Set(rows.map((row) => row.account).filter((account) => isAccountId(account)));
  }

  private async considerListedAccount(account: MirrorAccount, signal: AbortSignal): Promise<void> {
    if (account.deleted || account.isContract) return;
    if (isZeroBalance(account.balanceTinybar)) return;
    await enrichAndUpsertAccount(this.db, this.mirror, account, signal);
  }

  private async indexAccount(
    accountId: string,
    options: { allowZeroBalance: boolean; lastActiveAt?: Date | null; signal: AbortSignal },
  ): Promise<void> {
    if (!isAccountId(accountId)) return;
    const live = await this.mirror.getAccount(accountId, options.signal);
    if (!live || live.deleted || live.isContract) return;
    if (!options.allowZeroBalance && isZeroBalance(live.balanceTinybar)) return;
    const enriched = {
      ...live,
      lastActiveAt: options.lastActiveAt ?? live.lastActiveAt,
    };
    await enrichAndUpsertAccount(this.db, this.mirror, enriched, options.signal);
  }

  private async pause(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0) return;
    try {
      await this.sleep(ms, signal);
    } catch (error) {
      if (isAbort(error)) return;
      throw error;
    }
  }

  private schedule(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runLoop();
    }, delayMs);
  }

  private async runLoop(): Promise<void> {
    if (!this.running || !this.abort) return;
    const signal = this.abort.signal;
    this.tickPromise = this.tick(signal);
    try {
      await this.tickPromise;
      this.backoffMs = this.intervalMs;
      this.currentBackoffMs = 0;
      this.schedule(this.intervalMs);
    } catch (error) {
      if (!this.running || isAbort(error) || signal.aborted) return;
      if (error instanceof MirrorHttpError && error.retryable) {
        this.currentBackoffMs = this.backoffMs;
        this.log?.warn({ status: error.status, backoffMs: this.backoffMs }, "explore indexer backing off");
        const delay = this.backoffMs;
        this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
        this.schedule(delay);
        return;
      }
      this.log?.warn({ err: error }, "explore indexer tick failed");
      this.schedule(this.intervalMs);
    } finally {
      this.tickPromise = null;
    }
  }
}
