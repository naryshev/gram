# Chat list / open thread

## Sub-features

- Signed-in chats home at `/` and `/chats`
- Conversation list (`nav` named `Conversations`)
- Open Saved Notes / self thread `/chats/:ownAccountId`
- Open a peer DM `/chats/:peerAccountId`

## How to get to it (user POV)

1. Open the Gram web app and tap through the splash (`Tap to enter Gram`).
2. After the verify wallet restores, the header shows `Signed in as …`.
3. Use the Chats rail or go to `/chats`.
4. Open **You** or a peer row, or paste `/chats/0.0.910002`.

## Driving it with Playwright

1. Launch, seed, doctor.
2. Inject Alice's `gram-verify-wallet` and open `WEB_URL`.
3. Click `Tap to enter Gram` if the splash is showing.
4. Wait for `[data-testid=header-auth-status][data-auth=signed-in]`.
5. `goto /chats`. Expect `nav` `Conversations` or the empty chats card.
6. `goto /chats/0.0.910001`. Expect section `You · 0.0.910001` and composer textbox `Message`.

Observable end state: the self thread is open, the message log `Messages` is visible, and the composer accepts input.

## Gotchas

- Splash holds session restore until `Tap to enter Gram`. Skipping the tap leaves `ensureReady` waiting.
- Device linking runs after restore and signs automatically in verify mode; wait for the signed-in header before opening a thread.
- `/chats/:id` with a bad id shows the parse error alert, not a thread.
- Seed data starts with no prior conversations. An empty list is success for first launch; it is not a failure of routing.
