import { useQuery } from "@tanstack/react-query";
import { parseAccountId } from "../lib/account.js";
import { resolveWalletProfile } from "../lib/profile.js";
import { useRuntime } from "../components/RuntimeProvider.js";
import { useSession } from "../state/session.js";

export function useWalletProfile(accountId: string | undefined) {
  const runtime = useRuntime();
  const setProfile = useSession((state) => state.setProfile);
  const cached = useSession((state) => (accountId ? state.profiles[accountId] : undefined));
  const parsed = accountId ? parseAccountId(accountId) : null;

  return useQuery({
    queryKey: ["wallet-profile", accountId],
    enabled: Boolean(parsed?.ok),
    queryFn: async () => {
      if (!parsed?.ok) return null;
      const profile = await resolveWalletProfile(parsed.accountId, runtime.profileProviders);
      setProfile(parsed.accountId, profile);
      return profile;
    },
    initialData: cached,
  });
}
