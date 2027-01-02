import { useQuery } from "@tanstack/react-query";
import { useRuntime } from "../components/RuntimeProvider.js";
import { parseAccountId } from "../lib/account.js";

/** How long a Gram-device answer is reused before a surface asks again. */
export const GRAM_DEVICE_STALE_MS = 60_000;

export function gramDeviceQueryKey(accountId: string) {
  return ["gram-device-active", accountId] as const;
}

/**
 * Shared, deduplicated "has an active Gram device" lookup for verified marks.
 *
 * Every surface that shows the gold check (inspector member rows, inspector
 * hero, ...) reads the same react-query entry per account, so N rows for the
 * same wallet cost one lookupWallet call, concurrent mounts share one in-flight
 * request, and remounts within {@link GRAM_DEVICE_STALE_MS} reuse the answer
 * instead of adding to the directory request load.
 *
 * Fails closed: unknown, invalid, missing, or failed lookups are not verified.
 */
export function useGramDeviceActive(accountId: string | undefined): boolean {
  const runtime = useRuntime();
  const parsed = accountId ? parseAccountId(accountId) : null;
  const id = parsed?.ok ? parsed.accountId : null;
  const query = useQuery({
    queryKey: gramDeviceQueryKey(id ?? ""),
    enabled: id !== null,
    staleTime: GRAM_DEVICE_STALE_MS,
    queryFn: async () => {
      if (!id) return false;
      try {
        const lookup = await runtime.chat.lookupWallet(id);
        return lookup.found === true && lookup.gramDeviceActive === true;
      } catch {
        return false;
      }
    },
  });
  return id !== null && query.data === true;
}
