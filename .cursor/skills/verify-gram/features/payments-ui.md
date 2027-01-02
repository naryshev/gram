# Payments UI

## Sub-features

- DM composer **Composer actions** → **Send payment**
- Payment sheet `Send HBAR payment` with keypad and **Send ℏ**
- Payment bubbles in the thread (pending / confirmed / failed)

## How to get to it (user POV)

1. Sign in and open a DM with another account (not Saved Notes).
2. Tap **Composer actions** (+).
3. Choose **Send payment**.
4. The **Send HBAR payment** sheet opens. Submitting asks HashPack to sign the transfer.

## Driving it with Playwright

1. Sign in as Alice and Bob and open Alice's DM to Bob (same preconditions as Send DM).
2. Click `Composer actions`.
3. Click menuitem `Send payment`.
4. Expect dialog `Send HBAR payment`, `HBAR keypad`, and `Custom HBAR amount`.

Observable end state: the payment sheet is open on a live DM. Do **not** claim a completed HBAR transfer.

## Gotchas

- Self-chat disables payment (`Open a DM to send HBAR`). Open a peer DM first.
- The verify wallet implements `signMessage` only. `executeTransaction` is missing, so tapping **Send ℏ** cannot finish a transfer. If the journey requires a confirmed payment bubble, report failure: HashPack cannot be driven headless.
- Payments talk to Hedera mainnet in production. Verification must not submit real transfers or use production RPC URLs.
- Seeded verify accounts have a fake 25 HBAR mirror balance for UI display only.
