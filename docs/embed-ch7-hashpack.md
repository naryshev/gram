# CH-7 HashPack nested frame (v1 decided)

Verified against `@hashgraph/hedera-wallet-connect` 2.1.3 `extensionController` and HashPack `walletconnect-test-dapp` README.

## Finding

The iframe handshake posts `hedera-iframe-query` and `hedera-iframe-connect` only to `window.parent`. A nested Gram widget's parent is the host dApp, not HashPack. The handshake never reaches HashPack unless the host relays it. v1 does not relay, and no HashPack origin goes in `frame-ancestors`.

## v1 path

Inside HashPack's in-app browser the widget is nested, so the ancestor chain is not a single host origin and the widget stays inert for chat. The wallet step is a tap inside the iframe that opens a top-level popup or tab to `/embed` with `noopener,noreferrer`. `/embed` is the existing #111 pairing page and talks to HashPack as a direct child when HashPack frames that new top-level document, or as a normal top-level page.

The widget never posts to `window.opener` and never reads messages from it. The popup therefore cannot hand a WalletConnect session back through `window.opener`.

## How the session finishes in the widget

After D1 lands, `/embed` (or the later app-session grant) writes a server-side session grant bound to the pinned host origin. The nested widget polls `GET /v1/app-sessions/:sessionId/grant` or receives a content-free WebSocket notice, then activates the Gram-origin session inside the iframe. Until that grant exists, pairing in the popup does not sign the nested widget in. No keys, pairing URIs, or message text cross the opener.
