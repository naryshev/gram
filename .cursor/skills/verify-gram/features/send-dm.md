# Send DM

## Sub-features

- Both peers linked as Gram devices
- Open `/chats/:peer`
- Send a text message from the composer
- Peer receives and decrypts the same text

## How to get to it (user POV)

1. Alice and Bob each connect a wallet and finish device linking.
2. Alice opens a chat with Bob (`/chats/0.0.910002` or Connect → Message).
3. Alice types in **Message** and presses **Send message**.
4. Bob opens `/chats/0.0.910001` and sees the text.

## Driving it with Playwright

```sh
.cursor/skills/verify-gram/scripts/drive-send-dm.mjs
```

The helper signs in Alice and Bob in two browser contexts, opens Alice's DM to Bob, sends `verify-dm-<timestamp>`, waits until Alice's `Messages` log shows that text, then waits until Bob's log shows the same text.

Observable end state: both logs contain the unique string, `devices` has active rows for `0.0.910001` and `0.0.910002`, a `conversations.kind = 'dm'` row exists, and `hcs_cache` has payload rows for the DM topic.

## Gotchas

- Both accounts must be seeded on the fake relay **and** complete device linking in the browser. If Bob never loaded the app, Alice sees "has not published a verified Gram device binding yet" or the pending-DM banner. That is a failed journey, not a pass.
- `mirror.getAccount` for the peer must succeed. Verify mode serves keys from `/v1/verify/accounts/:id`. A missing seed returns the mainnet-not-found copy.
- Friend requests are not required to open a DM once both devices are bound.
- Messages are MLS ciphertext in `hcs_cache`; prove delivery from the decrypted UI text plus the conversation/device rows, not by grepping plaintext in Postgres.
