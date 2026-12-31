import { ErrorCode } from "@gram/api-client";
import { HttpError } from "./errors.js";

interface Bucket {
  count: number;
  resetAt: number;
}

export interface RateLimiterOptions {
  maxEntries?: number;
  sweepIntervalMs?: number;
}

const DEFAULT_MAX_ENTRIES = 10_000;
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly maxEntries: number;
  private readonly sweepIntervalMs: number;
  private lastSweepAt = 0;

  constructor(options?: RateLimiterOptions) {
    this.maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.sweepIntervalMs = options?.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
  }

  hit(key: string, limit: number, windowMs: number, now = Date.now()): void {
    if (now - this.lastSweepAt >= this.sweepIntervalMs) {
      this.prune(now);
    }

    const existing = this.buckets.get(key);
    if (existing && existing.resetAt > now) {
      if (existing.count >= limit) {
        throw new HttpError(429, ErrorCode.RATE_LIMITED, "rate limit exceeded", existing.resetAt);
      }
      existing.count += 1;
      return;
    }

    if (existing) {
      this.buckets.delete(key);
    }

    if (this.buckets.size >= this.maxEntries) {
      this.prune(now);
      while (this.buckets.size >= this.maxEntries) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey === undefined) break;
        this.buckets.delete(oldestKey);
      }
    }

    this.buckets.set(key, { count: 1, resetAt: now + windowMs });
  }

  prune(now = Date.now()): void {
    this.lastSweepAt = now;
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
  }

  size(): number {
    this.prune();
    return this.buckets.size;
  }

  rawSize(): number {
    return this.buckets.size;
  }

  reset(): void {
    this.buckets.clear();
    this.lastSweepAt = 0;
  }
}

export const rateLimiter = new RateLimiter();
