import { MAX_DEVICES_PER_ACCOUNT, MAX_GROUP_ACCOUNTS } from "@gram/protocol";

export function SettingsPage() {
  return (
    <section className="card stack">
      <h2>Settings</h2>
      <p>
        Gram is served at <strong>https://app.usegram.app</strong> and talks to Hedera mainnet.
        Account IDs are native <strong>0.0.x</strong> only.
      </p>
      <p>
        Groups hold up to {MAX_GROUP_ACCOUNTS} accounts. Each account can link up to{" "}
        {MAX_DEVICES_PER_ACCOUNT} devices.
      </p>
      <p className="note">
        Use the Light/Dark control in the header. Wallet profile names and pictures stay display-only
        and never replace the verified account ID.
      </p>
    </section>
  );
}
