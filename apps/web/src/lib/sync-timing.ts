/**
 * Lightweight client-side sync latency instrumentation.
 * Tracks bounded samples for hot paths (send-to-render, ws-to-render,
 * ws-reconnect-backfill) with zero PII or message content.
 */
export type SyncTimingKind = "send-to-render" | "ws-to-render" | "ws-reconnect-backfill";

export interface SyncLatencyStats {
  count: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

const MAX_SAMPLES = 200;
const MAX_INFLIGHT = 500;
const INFLIGHT_TTL_MS = 60_000;
const inflight = new Map<string, number>();
const samples: Record<SyncTimingKind, number[]> = {
  "send-to-render": [],
  "ws-to-render": [],
  "ws-reconnect-backfill": [],
};

function now(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function devLogging(): boolean {
  try {
    return Boolean(import.meta.env?.DEV);
  } catch {
    return false;
  }
}

export function markSyncStart(kind: SyncTimingKind, key: string): void {
  const mapKey = `${kind}:${key}`;
  if (inflight.has(mapKey)) return;
  const t = now();
  if (inflight.size >= MAX_INFLIGHT) {
    for (const [k, started] of inflight) {
      if (t - started >= INFLIGHT_TTL_MS) inflight.delete(k);
    }
    while (inflight.size >= MAX_INFLIGHT) {
      const oldest = inflight.keys().next().value;
      if (oldest === undefined) break;
      inflight.delete(oldest);
    }
  }
  inflight.set(mapKey, t);
}

export function inflightSyncTimingCount(): number {
  return inflight.size;
}

export function markSyncEnd(kind: SyncTimingKind, key: string): number | null {
  const mapKey = `${kind}:${key}`;
  const started = inflight.get(mapKey);
  if (started === undefined) return null;
  inflight.delete(mapKey);
  const ms = Math.max(0, Math.round((now() - started) * 10) / 10);
  const bucket = samples[kind];
  bucket.push(ms);
  if (bucket.length > MAX_SAMPLES) bucket.shift();
  if (devLogging()) {
    console.debug(`[gram sync] ${kind}: ${ms}ms`);
  }
  return ms;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

export function syncLatencyStats(kind: SyncTimingKind): SyncLatencyStats {
  const sorted = [...samples[kind]].sort((a, b) => a - b);
  if (sorted.length === 0) return { count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  return {
    count: sorted.length,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    maxMs: sorted[sorted.length - 1]!,
  };
}

export function resetSyncTimingsForTests(): void {
  inflight.clear();
  for (const key of Object.keys(samples) as SyncTimingKind[]) {
    samples[key].length = 0;
  }
}
