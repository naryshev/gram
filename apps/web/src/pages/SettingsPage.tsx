import { MAX_DEVICES_PER_ACCOUNT, MAX_GROUP_ACCOUNTS } from "@gram/protocol";
import { useState } from "react";
import { DevicesPanel } from "../components/DevicesPanel.js";
import { useRuntime } from "../components/RuntimeProvider.js";
import { MISSING_DIRECTORY_NOTICE, MISSING_PROJECT_ID_NOTICE } from "../lib/config.js";
import { clearGramLocalData } from "../lib/keystore-idb.js";
import { useSession } from "../state/session.js";

export function SettingsPage() {
  const runtime = useRuntime();
  const reset = useSession((state) => state.reset);
  const [cleared, setCleared] = useState(false);
  return (
    <>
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
      {!runtime.projectId ? (
        <p className="hint err" role="alert">
          {MISSING_PROJECT_ID_NOTICE}
        </p>
      ) : null}
      <button
        className="ghost"
        type="button"
        onClick={() => {
          void (runtime.clearLocalData ? runtime.clearLocalData() : clearGramLocalData()).then(() => {
            reset();
            setCleared(true);
          });
        }}
      >
        Clear local Gram data
      </button>
      {cleared ? (
        <p className="hint" role="status">
          Local Gram data was cleared on this browser.
        </p>
      ) : null}
      {runtime.mode === "simulated" ? (
        <p className="note">
          Simulated local Directory topic {runtime.directoryTopic}. This is not a mainnet HCS topic.
        </p>
      ) : !runtime.directoryTopic ? (
        <p className="hint err" role="alert">
          {MISSING_DIRECTORY_NOTICE}
        </p>
      ) : (
        <p className="note">Directory topic {runtime.directoryTopic}</p>
      )}
    </section>
    <DevicesPanel />
    </>
  );
}
