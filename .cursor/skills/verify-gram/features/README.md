# Gram verification feature map

Primary surface: `apps/web`. Drive with headless Chrome against a launched verify instance (see `../SKILL.md`). HashPack is out of scope; use the seeded wallets `0.0.910001` and `0.0.910002`.

| Feature | File | Route |
| --- | --- | --- |
| Chat list / open thread | [chat-list-open-thread.md](chat-list-open-thread.md) | `/chats`, `/chats/:accountId` |
| Send DM | [send-dm.md](send-dm.md) | `/chats/:accountId` |
| Settings | [settings.md](settings.md) | `/settings`, `/settings/chats` |
| Communities | [communities.md](communities.md) | `/servers`, `/servers/:serverId` |
| Payments UI | [payments-ui.md](payments-ui.md) | DM composer → Send payment |
| Embed messaging | [embed-messaging.md](embed-messaging.md) | demo host `:5190` → Gram `/embed` |

Payments UI is present (`MessageComposer` → `HbarPaymentStepper`). Completing an HBAR transfer still needs HashPack `executeTransaction`, which the verify wallet does not implement.

Embed messaging journeys stay `BLOCKED` until the item 2 chat widget, item 4 context API, item 6 consent/`via <App>`, and D1 registry land. Current `/embed` is HashPack pairing from #111.
