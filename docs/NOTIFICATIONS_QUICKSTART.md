# Gram Notifications API v1 — Developer Quickstart

Send end-to-end encrypted notifications from an approved Hedera dApp to any Gram wallet account in under 10 minutes.

## 1. Prerequisites

- A Hedera mainnet account (`0.0.N`) owned by your dApp.
- A domain you control where you can host `https://<domain>/.well-known/gram-notify.json`.
- An Ed25519 signing key pair for your backend (separate from your Hedera wallet key).

## 2. Register your dApp

1. Request a registration challenge:
   ```http
   POST /v1/notify/registry/challenge
   { "account": "0.0.5000", "name": "MyDapp", "domains": ["app.mydapp.io"], "signingPublicKey": "<b64url 32B>" }
   ```
2. Sign `text` with your Hedera wallet (`signMessage`) and sign `UTF-8("gram/notify/register-key/v1\n" + text)` with your backend Ed25519 key.
3. Submit the registration:
   ```http
   POST /v1/notify/dapps
   { "challengeId": "...", "walletSignature": "<SignatureMap b64url>", "signingKeySignature": "<b64url 64B>" }
   ```
4. Host your domain proof at `https://app.mydapp.io/.well-known/gram-notify.json`:
   ```json
   { "dappId": "<your dappId>", "account": "0.0.5000" }
   ```
5. Gram admin verifies the well-known proof and approves your dApp.

## 3. Issue a scoped API key

1. `POST /v1/notify/auth/challenge` with `{ "dappId": "<your dappId>" }`.
2. Sign `text` with your dApp's Hedera wallet and call `POST /v1/notify/auth/keys`.
3. Store the returned `gnk_<keyId>.<secret>` securely (shown once, 90-day TTL, one active key per dApp). Rotate via `POST /v1/notify/auth/keys/rotate` or revoke all keys with your wallet via `POST /v1/notify/auth/revoke-challenge` + `POST /v1/notify/auth/keys/revoke-all`.

## 4. Send a sealed notification

See `examples/notify-demo/send-alert.ts` and `packages/notify-sdk/README.md`.

## 5. API reference & limits

- Feature flag: `NOTIFY_API_ENABLED=true` (default off). Check `GET /v1/capabilities`.
- Quotas (persistent in Postgres): 60/min and 1,000/day per dApp send; 10/hr per dApp→recipient; 30/hr per recipient; 5/day first contacts per recipient; 120/min and 5,000/day per dApp recipient lookup.
- Consent: first contact lands in Requests; user can Allow, Mute, or Unsubscribe (permanent tombstone across re-registrations). Unknown and unsubscribed recipients return identical error responses.
- Payload caps: 40 KiB HTTP body, `contentJson <= 4096` UTF-8 bytes, decoded `ct` in `{528, 1040, 2064, 4608}` bytes.
