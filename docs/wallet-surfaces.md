# Wallet connect surfaces

Gram signs in on Hedera mainnet (`app.usegram.app`). A first login is one wallet
connect plus one wallet signature. A reload or reopen restores the stored
WalletConnect session and must not open HashPack.

The HashPack Web Wallet (`https://wallet.hashpack.app`) was sunset on 1 January
2027. Gram does not offer it as a connect option. Use the HashPack extension or
the iOS / Android apps.

`DAppConnector.init()` restores every stored session and does not filter by
network. Gram keeps only unexpired `hedera:mainnet:0.0.x` sessions. Discovery of
an iframe wallet is asynchronous, and `getSigner` throws while the connector is
still initializing. `restore()` never calls `getSigner` and never opens a modal.

| Surface | Detection | Pairing transport | Prompts per login | Restore | Known failure |
| --- | --- | --- | --- | --- | --- |
| Desktop Chrome, Edge, or Brave with the HashPack extension (`gjagmgiddbbciopjhllkdnddhcglnemk`) | `postMessage` `hedera-extension-query` / `hedera-extension-response` | `connectExtension` sends `hedera-extension-connect-<id>` with the pairing URI. Falls back to the WalletConnect modal when the extension has not answered. | 1 connect + 1 signature | Stored mainnet session, no prompt | Extension reply can arrive after the connect tap. A testnet or expired session used to be eligible for restore. |
| HashPack "Windows app" dApp browser | Same iframe handshake as mobile if the page is framed. Official HashPack downloads list the extension plus iOS and Android only. | Treat as the iframe bridge: `/embed` only. The signed-in app stays frame-denied. | 1 connect on `/embed`, then the top-level app signs in | `/embed` may reuse a stored pairing. The top-level app restores separately. Third-party iframe storage may not carry the session into the new tab. | Unverified: no public Windows desktop build was found. If a framed Windows host exists, it must load `/embed`, not `https://app.usegram.app/`. |
| HashPack iOS and Android in-app dApp browsers | Parent answers `hedera-iframe-query` with `hedera-iframe-response` | `/embed` posts `hedera-iframe-connect` with `pairingString` to the pinned parent. The pnpm patch from #95 restricts iframe message origins. | 1 connect on `/embed` | Same storage caveat as above. The full app does not pair while framed. | `/embed` pairing is owned by #116: exactly one parent query, and `/embed` never adopts a session it did not pair. |
| Mobile Safari or Chrome without the extension | No extension. iOS / Android user agent. | Deep link `https://link.hashpack.app/wc?uri=<encoded>` opened synchronously in the Connect tap, then return to the PWA. | 1 connect + 1 signature | Stored mainnet session, no prompt. Returning from HashPack reopens the relay on `visibilitychange` / `pageshow`. | Connect stays disabled until the `wc:` URI is ready, so the tap can open HashPack synchronously. Backgrounding the page must not abort the in-flight signature. |

## What this environment cannot verify

- A real HashPack extension approval in desktop Chrome, Edge, or Brave.
- Whether any HashPack Windows desktop dApp browser still ships.
- A real iOS or Android HashPack in-app browser loading `/embed`, including
  `window.open` handoff and third-party iframe storage.
- Daniel's iPhone PWA account `0.0.9690555` on production HashPack.
- WalletConnect explorer listing IDs, which need a Reown project id. The connect
  copy tells people to use the extension or the mobile apps.

## Code map

- Restore and pairing: `apps/web/src/adapters/wallet-connect.ts`
- Connect tap deep link: `apps/web/src/adapters/chain-wallet.ts`
- Reload: `apps/web/src/App.tsx` (`restore()`, then passive `ensureReady`)
- Iframe pairing: `apps/web/src/embed/pair-wallet.ts`
- Signed-in app iframe guard: `apps/web/src/lib/hashpack-library-guard.ts`
