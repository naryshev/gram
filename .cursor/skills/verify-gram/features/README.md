# Gram verification feature map

Primary surface: `apps/web`. Drive with headless Chrome against a launched verify instance (see `../SKILL.md`). HashPack is out of scope; use the seeded wallets `0.0.910001` and `0.0.910002`.

| Feature | File | Route |
| --- | --- | --- |
| Chat list / open thread | [chat-list-open-thread.md](chat-list-open-thread.md) | `/chats`, `/chats/:accountId` |
| Send DM | [send-dm.md](send-dm.md) | `/chats/:accountId` |
| Settings | [settings.md](settings.md) | `/settings`, `/settings/chats` |
| Communities | [communities.md](communities.md) | `/servers`, `/servers/:serverId` |
| Payments UI | [payments-ui.md](payments-ui.md) | DM composer → Send payment |
| Embed messaging | [embed-messaging.md](embed-messaging.md) | demo host `:5190` → Gram `/embed/chat` |

Payments UI is present (`MessageComposer` → `HbarPaymentStepper`). Completing an HBAR transfer still needs HashPack `executeTransaction`, which the verify wallet does not implement.

Embed messaging journeys stay `BLOCKED` until `/embed/chat`, `@gram/embed/dev`, `GET /v1/apps/:dappId/embed-origins`, and consent routes under `MESSAGING_APPS_ENABLED` land. Current `/embed` is HashPack pairing from #111. Journey 8 skips the HashPack popup path (embed §6 v1).
