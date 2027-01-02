# Embed messaging

## Sub-features

- Demo host uses `@gram/embed/dev` (`mount(el, { app, theme, gramOrigin })`, `globalThis.GRAM_EMBED_ORIGIN`)
- Iframe `/embed/chat?app=<dappId>&v=1` with `dappId` `^dapp_[0-9a-f]{32}$`
- Local origins via `GRAM_EMBED_DEV_ORIGINS` (demo host only)
- Canary in the widget and in the Gram app tagged `via <App>`
- Host probe for text, names, and keys
- Consent: `MESSAGING_APPS_ENABLED`; `GET/PUT/DELETE /v1/me/apps/:appId/chat`; `DELETE /v1/me/apps/:appId`
- Two-stage fail-closed: pre-pin posts nothing; post-pin `BAD_MESSAGE|PEER_INVALID|RATE_LIMITED`; later registry removal inert
- HashPack v1: popup `noopener,noreferrer`; no wallet origins in `frame-ancestors`

## How to get to it (user POV)

1. Open the registered demo host. Keys stay on Gram origin.
2. Consent inside the iframe. Host `open`s the seller with listing context.
3. Send a message. Another Gram device shows the thread `via <App>`.
4. Revoke chat consent. Embed cannot open threads.
5. Unregistered origin cannot frame `/embed/chat`.

## Driving it with Playwright

```sh
.cursor/skills/verify-gram/scripts/launch.sh
.cursor/skills/verify-gram/scripts/seed-session.sh
.cursor/skills/verify-gram/scripts/doctor.sh
.cursor/skills/verify-gram/scripts/drive-embed-messaging.mjs
```

| Journey | End state |
| --- | --- |
| a | Dev loader `ready` then `open` |
| b | Canary received in B's widget |
| c | Canary in Gram app on another context; `via <App>` |
| d / 2 | Text, names, keys absent from host surfaces; iframe DOM throws |
| e | After `DELETE .../chat`, `consentRequired` / `CONSENT_REVOKED`; missing consent `403 CONSENT_REQUIRED` |
| f / 1a | Pre-pin: unregistered origin, registry 404/error, flag off → inert, posts NOTHING; `frame-ancestors 'none'` |
| 1b | After pin, bad host messages → `error{BAD_MESSAGE\|PEER_INVALID\|RATE_LIMITED}` |
| 1c | Later registry removal → inert, no further posts |
| 3 | Pre-consent events only `ready`, `consentRequired`, `resize`, `error` |
| 4 | Bad schema / >2 KB after pin → `BAD_MESSAGE` |
| 5 | `targetOrigin` exact |
| 6 | Dev loader origin+source checks |
| 6prod | Prod `@gram/embed` ignores `gramOrigin` and `GRAM_EMBED_ORIGIN` |
| dev-origins-prod | Production ignores `GRAM_EMBED_DEV_ORIGINS` |
| 7 | 11th `open` → `RATE_LIMITED` |
| 8 | SKIPPED popup path; fail if CSP lists a wallet origin |

## Gotchas

- `/embed` (#111) is HashPack pairing. Widget is `/embed/chat`.
- Verify app id is `dapp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`.
- `GRAM_EMBED_DEV_ORIGINS` is `http://127.0.0.1:5190` only, never `:5192`, never from the registry.
- Inject `gram-verify-wallet` only on the Gram web origin.
- Messaging §6.1 still names `APP_CONSENT_ENABLED`; embed v1.0.2 uses `MESSAGING_APPS_ENABLED`.
