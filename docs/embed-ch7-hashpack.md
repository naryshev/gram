# CH-7 HashPack nested frame

Verified against `@hashgraph/hedera-wallet-connect` 2.1.3 `src/lib/shared/extensionController.ts` and the installed `dist/lib/shared/extensionController.js`, plus HashPack `walletconnect-test-dapp` README.

## Finding

The iframe handshake posts only to `window.parent`:

- `hedera-iframe-query`
- `hedera-iframe-connect` with the pairing URI

It accepts `hedera-iframe-response` from that same parent. A nested Gram widget's parent is the host dApp, not HashPack. HashPack frames the host, so the handshake never reaches HashPack unless the host relays it.

The HashPack test dApp README documents iframe pairing only for a dApp that HashPack frames directly. It does not describe nested frames.

## Path chosen for v1.1

Top-level popup or tab to `/embed`, opened from a tap inside the widget with `noopener,noreferrer`. The widget never posts to `window.opener`.

Relay through the loader is rejected: the host would see the WalletConnect pairing URI. A nested-frame allowlist is also deferred: HashPack origins are not verified on a real iOS, Android, or desktop build yet, and an opaque HashPack wrapper must make the widget inert.

Until v1.1 locks HashPack origins, `EMBED_NESTED_ORIGINS` stays empty. A HashPack wrapper in `ancestorOrigins` makes the widget inert.
