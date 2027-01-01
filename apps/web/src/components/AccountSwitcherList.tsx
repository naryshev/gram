import { useState } from "react";
import { GramIcon } from "./GramIcons.js";
import { useRuntime } from "./RuntimeProvider.js";
import { useWalletAccounts } from "../lib/accounts.js";
import { useSession } from "../state/session.js";
import { useEffect } from "react";
import { openHashPackForAdditionalPairing, prepareAdditionalWalletPairing } from "../adapters/wallet-connect.js";
import { confirmIfFramed } from "./FramedConfirm.js";

function initialsFor(label: string): string {
  const clean = label.replace(/^@/, "").trim();
  if (!clean) return "?";
  if (/^0\.0\./.test(clean)) return clean.slice(-2);
  const parts = clean.split(/\s+/);
  return (parts[0]?.[0] ?? "?") + (parts[1]?.[0] ?? "");
}

export function AccountSwitcherList({ onClose }: { onClose(): void }) {
  const runtime = useRuntime();
  const { accounts, switchAccount, signOut, addAccount } = useWalletAccounts();
  const [busyAccount, setBusyAccount] = useState<string | null>(null);
  const [addingWallet, setAddingWallet] = useState(false);
  const [error, setError] = useState("");

  async function handleSwitch(accountId: string, isActive: boolean) {
    if (isActive) {
      onClose();
      return;
    }
    setBusyAccount(accountId);
    setError("");
    try {
      onClose();
      await switchAccount(accountId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not switch account.");
    } finally {
      setBusyAccount(null);
    }
  }

  async function handleSignOut(accountId: string) {
    if (!(await confirmIfFramed(`Sign out ${accountId}?`))) return;
    setBusyAccount(accountId);
    setError("");
    try {
      await signOut(accountId);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not sign out account.");
    } finally {
      setBusyAccount(null);
    }
  }

  const activeAccountId = useSession((state) => state.session?.accountId ?? null);
  useEffect(() => {
    // Prepare the pairing URI ahead of the tap so HashPack can be opened synchronously.
    prepareAdditionalWalletPairing();
  }, []);

  async function handleAdd() {
    // Must run synchronously inside the tap for iOS to allow the app switch.
    openHashPackForAdditionalPairing(activeAccountId ?? undefined);
    setAddingWallet(true);
    setError("");
    try {
      await addAccount();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Wallet connection failed.");
      prepareAdditionalWalletPairing();
    } finally {
      setAddingWallet(false);
    }
  }

  return (
    <div className="account-switcher" data-testid="account-switcher">
      {accounts.length > 0 ? (
        <div className="account-switcher-list" role="group" aria-label="Signed-in accounts">
          {accounts.map((entry) => {
            const label = entry.displayName || entry.accountId;
            const cssStatus = entry.status === "signed-in" ? "signed-in" : "needs-resign";
            const statusText =
              entry.status === "signed-in" ? "Signed in" : "Needs to sign again";
            const busy = busyAccount === entry.accountId;

            return (
              <div
                key={entry.accountId}
                className={`account-switcher-row${entry.isActive ? " is-active" : ""}`}
                data-account-id={entry.accountId}
                data-account-status={entry.status}
              >
                <button
                  type="button"
                  className="account-switcher-pick"
                  disabled={busy || addingWallet}
                  aria-current={entry.isActive ? "true" : undefined}
                  onClick={() => void handleSwitch(entry.accountId, entry.isActive)}
                >
                  <span className="account-switcher-avatar" aria-hidden="true">
                    {entry.avatarUrl ? (
                      <img src={entry.avatarUrl} alt="" />
                    ) : (
                      <span>{initialsFor(label)}</span>
                    )}
                  </span>
                  <span className="account-switcher-meta">
                    <strong className="account-switcher-name">{label}</strong>
                    {label !== entry.accountId ? (
                      <span className="account-switcher-id">{entry.accountId}</span>
                    ) : null}
                    <span className={`account-switcher-status ${cssStatus}`}>
                      <span className="account-switcher-dot" aria-hidden="true" />
                      {statusText}
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  className="account-switcher-signout"
                  aria-label={`Sign out ${entry.accountId}`}
                  disabled={busy || addingWallet}
                  onClick={() => void handleSignOut(entry.accountId)}
                >
                  Sign out
                </button>
              </div>
            );
          })}
        </div>
      ) : null}

      <button
        type="button"
        className="ghost account-switcher-add"
        disabled={addingWallet || !runtime.projectId}
        onClick={() => void handleAdd()}
      >
        <GramIcon name="plus" size={18} />{" "}
        <span>{addingWallet ? "Connecting…" : "Add another wallet"}</span>
      </button>

      {error ? (
        <p className="hint err account-switcher-err" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
