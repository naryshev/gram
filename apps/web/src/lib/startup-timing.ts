/**
 * Cold-start phase timing. Uses performance.mark/measure and logs only in dev
 * builds (import.meta.env.DEV), so production stays quiet.
 */
export type StartupPhase =
  | "session-restore"
  | "ensure-ready"
  | "device-link"
  | "mls-restore"
  | "history-fetch"
  | "realtime-connect";

const PREFIX = "gram:startup:";
const starts = new Map<string, number>();
const results: Array<{ phase: string; ms: number; detail?: string }> = [];

function devLogging(): boolean {
  try {
    return Boolean(import.meta.env?.DEV);
  } catch {
    return false;
  }
}

function now(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

export function markStartupStart(phase: StartupPhase | string): void {
  starts.set(phase, now());
  try {
    performance.mark?.(`${PREFIX}${phase}:start`);
  } catch {
    // ignore
  }
}

export function markStartupEnd(phase: StartupPhase | string, detail?: string): number | null {
  const start = starts.get(phase);
  if (start === undefined) return null;
  starts.delete(phase);
  const ms = Math.round((now() - start) * 10) / 10;
  try {
    performance.mark?.(`${PREFIX}${phase}:end`);
    performance.measure?.(`${PREFIX}${phase}`, `${PREFIX}${phase}:start`, `${PREFIX}${phase}:end`);
  } catch {
    // ignore
  }
  results.push({ phase, ms, ...(detail ? { detail } : {}) });
  if (devLogging()) {
    console.debug(`[gram startup] ${phase}: ${ms}ms${detail ? ` (${detail})` : ""}`);
  }
  return ms;
}

export function startupTimings(): ReadonlyArray<{ phase: string; ms: number; detail?: string }> {
  return [...results];
}

export function resetStartupTimingsForTests(): void {
  starts.clear();
  results.length = 0;
}
