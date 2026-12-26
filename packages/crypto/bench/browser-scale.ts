/**
 * Browser entry for the §8.6 benchmark. The Chrome runner injects `__GRAM_ARGS`
 * before this script and reads `__GRAM_REPORT` or `__GRAM_ERROR` when it finishes.
 */
import { runScale, type HostInfo, type MemorySnapshot } from "./scale-run.js";

interface ChromeArgs {
  accounts: number;
  devices: number;
  incremental: boolean;
  chrome: string;
}

interface ChromeHeap {
  usedJSHeapSize: number;
  totalJSHeapSize: number;
  jsHeapSizeLimit: number;
}

declare global {
  interface Window {
    __GRAM_ARGS?: ChromeArgs;
    __GRAM_REPORT?: unknown;
    __GRAM_ERROR?: string;
  }
}

function heap(): ChromeHeap | null {
  const candidate = (performance as Performance & { memory?: ChromeHeap }).memory;
  if (!candidate || typeof candidate.usedJSHeapSize !== "number") return null;
  return candidate;
}

async function main(): Promise<void> {
  const args = window.__GRAM_ARGS;
  if (!args) throw new Error("missing __GRAM_ARGS");
  const host: HostInfo = {
    runtime: `Chrome ${args.chrome}`,
    platform: navigator.platform,
    arch: "browser",
    cpuModel: navigator.userAgent,
    cpuCount: navigator.hardwareConcurrency,
    memoryBytes: heap()?.jsHeapSizeLimit ?? null,
  };
  let peakHeapUsed = heap()?.usedJSHeapSize ?? 0;
  const sample = window.setInterval(() => {
    const used = heap()?.usedJSHeapSize ?? 0;
    if (used > peakHeapUsed) peakHeapUsed = used;
  }, 10);
  try {
    const report = await runScale({
      accounts: args.accounts,
      devicesPerAccount: args.devices,
      incremental: args.incremental,
      host,
      memorySnapshot: (): MemorySnapshot | null => {
        const mem = heap();
        if (!mem) return null;
        if (mem.usedJSHeapSize > peakHeapUsed) peakHeapUsed = mem.usedJSHeapSize;
        return {
          rss: 0,
          heapUsed: mem.usedJSHeapSize,
          heapTotal: mem.totalJSHeapSize,
          external: 0,
          arrayBuffers: 0,
        };
      },
    });
    window.__GRAM_REPORT = { ...report, peakHeapUsed };
  } finally {
    window.clearInterval(sample);
  }
}

void main().catch((error: unknown) => {
  window.__GRAM_ERROR = error instanceof Error ? (error.stack ?? error.message) : String(error);
});
