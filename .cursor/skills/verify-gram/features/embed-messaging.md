# Embed messaging

## Sub-features

- Demo host mounts `@gram/embed` (`mount(el, { app, theme })`) and calls `open({ peer, context })`
- Iframe `src=/embed/chat?app=<dappId>&v=1` only; `referrerpolicy=strict-origin`; contract sandbox/allow
- Canary send/receive in the Gram-origin widget; same message in the Gram app tagged `via <App>`
- Host probe for message text, names, and keys, including a `window` message listener
- Consent revoke via `DELETE /v1/me/apps/:appId/chat`
- `frame-ancestors` fail-closed: unregistered origin, registry 404, registry error, flag off
- Pre-consent events, schema/2 KB drops, exact `targetOrigin`, loader origin+source checks, `open` 10/min
- HashPack in-app browser (§6) documented as v1.1, not run

## How to get to it (user POV)

1. Open a registered host. The host loads Gram from Gram's origin. Keys stay on Gram.
2. Consent inside the iframe. Host calls `open` with peer and listing context.
3. Send a message. Open Gram on another device: thread shows `via <App>`.
4. Revoke chat consent in Gram (`DELETE /v1/me/apps/:appId/chat`). Embed cannot open threads.
5. An unregistered origin cannot frame `/embed/chat`.

## Driving it with Playwright

```sh
.cursor/skills/verify-gram/scripts/launch.sh
.cursor/skills/verify-gram/scripts/seed-session.sh
.cursor/skills/verify-gram/scripts/doctor.sh
.cursor/skills/verify-gram/scripts/drive-embed-messaging.mjs
```

| Journey | End state |
| --- | --- |
| a | Loader `ready` then `open`; widget shows peer thread |
| b | Canary in A's widget appears in B's widget |
| c | Canary in B's Gram app on another context; `via <App>` |
| d / 2 | Canary, names, keys absent from host DOM, postMessage, storage, network; iframe DOM throws |
| e | After `DELETE /v1/me/apps/:appId/chat` (`chat: "revoked"`), widget `consentRequired` and/or `error{CONSENT_REVOKED}`; link without consent is `403 CONSENT_REQUIRED` |
| f / 1 | Unregistered origin unframeable; registry 404, error, and flag off all yield `frame-ancestors 'none'` |
| 3 | Before consent, host only sees `ready`, `consentRequired`, `resize`, `error` |
| 4 | Bad schema or >2 KB dropped both directions |
| 5 | `targetOrigin` exact; never `*`; never a prefix match |
| 6 | Loader drops messages whose origin is not the Gram origin or whose `source` is not the iframe |
| 7 | 11th `open` in a minute → `error{RATE_LIMITED}` |
| 8 | SKIPPED: CONTRACT_embed.md §6 is v1.1 |

Missing pieces are `BLOCKED`. `FAIL` means the piece exists and the end state is wrong.

## Gotchas

- `/embed` (#111) is HashPack pairing. Chat widget is `/embed/chat` (CONTRACT_embed.md §2).
- Verify `app` id is `verify-demo` (embed §2 regex). Messaging AppId is `dapp_` + 32 hex (§0); those disagree.
- Local Gram origin is the launched web origin. Production loader origin is `https://app.usegram.app` (embed §1).
- Inject `gram-verify-wallet` only on the Gram web origin.
- `GET /v1/apps/:dappId/embed-origins` flag is `MESSAGING_APPS_ENABLED`. Consent flag is `APP_CONSENT_ENABLED`. Context flag is `CONVERSATION_CONTEXT_ENABLED`.
- Probe self-test leaks canary, a name, and a key, then drops the scratch servers.
