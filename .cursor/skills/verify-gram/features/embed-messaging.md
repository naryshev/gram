# Embed messaging

## Sub-features

- Demo host on a different origin embeds the Gram-origin chat widget with listing context
- Wallet A opens a thread with wallet B from the embed
- Canary send/receive inside the widget
- Same message in the Gram app on another device, tagged `via <App>`
- Host-origin plaintext probe (DOM, postMessage, storage, network, iframe isolation)
- Per-app consent revoke blocks later embed opens/sends
- Unregistered origin refused by `frame-ancestors`

## How to get to it (user POV)

1. Open a registered host app (verify fixture: demo listing page).
2. The host embeds Gram from Gram's origin. Wallet keys stay on Gram.
3. Allow the app, open a thread with the seller, send a message.
4. Open Gram on another device: the thread is there, tagged with the app.
5. Revoke the app in Gram. The embed can no longer open or send.
6. An unregistered site cannot frame the widget.

## Driving it with Playwright

```sh
.cursor/skills/verify-gram/scripts/launch.sh
.cursor/skills/verify-gram/scripts/seed-session.sh
.cursor/skills/verify-gram/scripts/doctor.sh
.cursor/skills/verify-gram/scripts/drive-embed-messaging.mjs
```

The driver first runs the probe self-test (deliberate leak on a scratch host, then drop it). Each journey checks prerequisites. Missing pieces are `BLOCKED` with the gap named. `FAIL` means the piece is present and the observable end state is wrong.

| Journey | End state |
| --- | --- |
| a | Host iframe/loader shows a Gram chat thread for `0.0.910002` with listing `listing-verify-1` |
| b | Canary typed in A's embed appears in B's embed |
| c | Same canary in B's Gram app on a separate browser context; thread shows `via <App>` |
| d | Canary absent from host DOM, postMessage log, host storage, host-visible network; `iframe.contentDocument` throws |
| e | After revoke in the Gram app, embed open/send fails with the documented error |
| f | Unregistered origin cannot frame the widget |

Observable evidence: screenshots, `prereqs.json`, `d-probe.json`, `probe-self-test.json`, `result.json`.

## Gotchas

- Current `/embed` (#111) is HashPack pairing only: "This page cannot open chats…". That is not the item 2 widget. Journeys stay BLOCKED until the widget lands.
- Vite serves the pairing document at `/embed.html`. Production rewrites `/embed`. The demo host requests `/embed` with listing query params.
- Inject `gram-verify-wallet` only when `location.origin` is the Gram web origin. Host `sessionStorage` must not receive wallet keys.
- Notify registry (`NOTIFY_API_ENABLED`, `/v1/capabilities`, `/v1/notify/*`) is D1 for approved apps. Notify consent (`none`/`request`/`allowed`/`muted`/`unsubscribed`) is not messaging-embed consent.
- Registry domains reject IP literals and single-label hosts (`isValidNotifyDomain`). Loopback verify origins may need a D1 verify exception before registration can succeed.
- Cross-origin iframe document access throwing is necessary, not sufficient: journey d still needs a canary inside the widget.
- Probe self-test must catch a leak. A clean scratch page must not. Scratch servers are closed before journeys run.
- Do not treat HashPack `/embed` framing success as journey f PASS.
