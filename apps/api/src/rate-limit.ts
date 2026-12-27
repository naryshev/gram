import { ErrorCode } from "@gram/api-client";
import { HttpError } from "./errors.js";

interface Bucket {
  count: number;
  resetAt: number;
}

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  hit(key: string, limit: number, windowMs: number): void {
    const now = Date.now();
    this.prune(now);
    const existing = this.buckets.get(key);
    if (!existing || existing.resetAt <= now) {
      this.buckets.set(key, { count: 1, resetAt: now + windowMs });
      return;
    }
    if (existing.count >= limit) {
      throw new HttpError(429, ErrorCode.RATE_LIMITED, "rate limit exceeded");
    }
    existing.count += 1;
  }

  prune(now = Date.now()): void {
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
  }

  size(): number {
    this.prune();
    return this.buckets.size;
  }

  reset(): void {
    this.buckets.clear();
  }
}

export const rateLimiter = new RateLimiter();
