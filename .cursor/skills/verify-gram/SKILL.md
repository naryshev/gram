---
name: verify-gram
description: Verify Gram's Vite web app (apps/web) against a local API and isolated Postgres. Use when you need to launch Gram, seed a headless test session without HashPack, drive chat/settings/communities, and capture evidence.
---

# Verify Gram

Gram is wallet-to-wallet encrypted chat. The primary surface is the Vite React app in `apps/web`. It talks to `apps/api` (Fastify) and a local Postgres. HashPack / WalletConnect cannot be driven headless, so verification uses a **dev-only** fixture. Never use real wallets, real keys, mainnet accounts, or production URLs (`https://app.usegram.app`, `https://gram-api-production.up.railway.app`, HashPack, Reown).

Keep this map honest with `/maintain-verification-skill`.

## Launch

Work from the repo root. Helpers live in `.cursor/skills/verify-gram/scripts/` and are executable.

Default isolated instance (`a`):

| Piece | Value |
| --- | --- |
| Postgres data dir | `/tmp/gram-verify/pgdata` (empty dir on first launch) |
| Postgres | `127.0.0.1:55432`, database `gram_verify`, role `gram`/`gram` |
| API | `http://127.0.0.1:3010` with `NODE_ENV=development` and `GRAM_VERIFY=1` |
| Web | `http://127.0.0.1:5180` with `VITE_GRAM_API_URL=http://127.0.0.1:3010` and `VITE_GRAM_VERIFY=1` |
| Demo host | `http://127.0.0.1:5190` (verify-only listing page; different origin from web) |
| Unregistered host | `http://127.0.0.1:5192` (same fixture, origin not on any app allow-list) |
| Evidence | `.cursor/skills/verify-gram/evidence/<timestamp>/` |

A second instance can run beside the first: `GRAM_VERIFY_INSTANCE=b` uses `/tmp/gram-verify-b`, Postgres `55433`, API `3011`, web `5181`, demo host `5191`, unregistered host `5193`, database `gram_verify_b`.

```sh
.cursor/skills/verify-gram/scripts/launch.sh
.cursor/skills/verify-gram/scripts/seed-session.sh
```

What launch does, from an empty data dir:

1. `initdb` a private Postgres cluster (does not use the shared `5432`/`gram` database).
2. Drop and recreate `gram_verify` so leftover devices from a previous run cannot fill the 5-device cap.
3. `NODE_ENV=development DATABASE_URL=... pnpm --filter @gram/api migrate` (SQL files in `apps/api/migrations/`). There is no separate seed SQL; session seed is `seed-session.sh`.
4. Start the API with `GRAM_VERIFY=1`, `NOTIFY_API_ENABLED=1`, `MESSAGING_APPS_ENABLED=1`, `CONVERSATION_CONTEXT_ENABLED=1`, and `GRAM_EMBED_DEV_ORIGINS=http://127.0.0.1:5190` (demo host only; no-ops until those flags exist). Development uses the in-memory fake HCS relay (`HCS_LIVE=0`). Verify mode stamps that relay with wall-clock consensus times so the web client can verify device bindings (`issued-at` must not be ahead of consensus). The fixture registers `/v1/verify/*` only when `NODE_ENV` is `development` or `test`. Production refuses `GRAM_VERIFY`.
5. Start Vite with the verify runtime. Production builds ignore `VITE_GRAM_VERIFY`.
6. Start the demo host and unregistered host from `fixtures/demo-host/` on ports `5190` and `5192`. Both frame Gram at `/embed/chat?app=dapp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&v=1`. `GRAM_EMBED_DEV_ORIGINS` lists only the demo host. Wallet keys are never written on those origins.
7. Install `playwright-core` into `/tmp/gram-verify/playwright` if needed (drives system Chrome).

Ready means usable, not merely a bound port:

- Postgres: `pg_isready` on the instance port.
- API: `GET /healthz` returns `{"ok":true}` **and** `GET /v1/verify/status` returns `{"ok":true,"fakeRelay":true}`. Startup logs are `/tmp/gram-verify/logs/api.log`.
- Web: `GET /` returns the Gram document. Vite logs are `/tmp/gram-verify/logs/web.log`.
- Demo host: `GET /` on `:5190` returns the listing page. Unregistered host on `:5192` does the same.
- After seed: `GET /v1/verify/accounts/0.0.910001` returns the synthetic ED25519 key.

Repo defaults (not used by this skill, listed so you do not collide with them):

- `pnpm --filter @gram/api dev` → API `:3000`, migrates on boot.
- `pnpm --filter @gram/web dev` → Vite `:5173`.
- Shared test DB: `postgres://gram:gram@127.0.0.1:5432/gram`. API tests truncate that database. If it is wedged **and nobody is mid-test**, reset with:

```sh
psql postgres://gram:gram@127.0.0.1:5432/postgres -c 'DROP DATABASE gram;' -c 'CREATE DATABASE gram OWNER gram;'
```

CORS: development API allows `http://localhost:5173` and `http://127.0.0.1:5173`. This skill sets `CORS_ORIGINS` to the verify web origin.

### Wallet / session fixture

HashPack cannot be automated. Seed a test session like this:

1. Launch with `GRAM_VERIFY=1` and `VITE_GRAM_VERIFY=1` (the launch helper does this).
2. Run `seed-session.sh`. It generates two Ed25519 wallets in the browser-safe sense of local test keys, account ids `0.0.910001` (Alice) and `0.0.910002` (Bob), and `POST`s the public keys to `/v1/verify/account-keys`. Secrets stay in `/tmp/gram-verify/seed.json`.
3. In Chrome, set `sessionStorage['gram-verify-wallet']` to `{ accountId, secretKeyHex }` **before** load (`drive-send-dm.mjs` does this with Playwright `addInitScript`).
4. The verify runtime restores that wallet, signs the device-binding template with the Hedera prefix, and looks up account keys from `/v1/verify/accounts/:id` instead of the mainnet mirror.

Guards: API fixture requires development/test + loopback. Web fixture loads only when `import.meta.env.DEV` and `VITE_GRAM_VERIFY=1`. `createVerifyRuntime()` throws otherwise.

### Teardown

```sh
.cursor/skills/verify-gram/scripts/cleanup.sh
```

Stops only PIDs recorded in `/tmp/gram-verify/state.env` (and their children) and the private Postgres data dir. Never `killall`/`pkill` by process name.

## Doctor

One read-only check:

```sh
.cursor/skills/verify-gram/scripts/doctor.sh
```

It confirms recorded API/web/Postgres/demo-host PIDs are alive, `git rev-parse HEAD` matches the launch commit, the instance ports have owners, `/healthz` and `/v1/verify/status` succeed, the web document is Gram, the demo host listing is served, `schema_migrations` latest id matches the newest file in `apps/api/migrations/`, and (if seeded) Alice's verify account key is present. Non-zero exit means do not drive.

## Drive

Prefer this repo's Vitest harnesses for component logic (`apps/web/test/composer-runtime.ts`, `apps/web/test/render-app.tsx`). For a live user path, drive headless Chrome through the skill helper (Playwright + system Chrome).

```sh
.cursor/skills/verify-gram/scripts/drive-send-dm.mjs
.cursor/skills/verify-gram/scripts/drive-embed-messaging.mjs
```

Real selectors and routes:

- Splash: `getByRole('button', { name: 'Tap to enter Gram' })`, dialog `Gram`.
- Auth: `[data-testid=header-auth-status]`, `Signed in as … (0.0.910001)`.
- Nav: `Chats`, `Connect`, `Settings`, `Contacts`. Routes `/chats`, `/chats/:accountId`, `/network`, `/settings`, `/settings/:section`, `/servers`, `/servers/:serverId`, `/servers/:serverId/:channelId`.
- Thread: `section` named `Chat with 0.0.…` or `You · 0.0.…`; log `Messages`.
- Composer: textbox `Message` (exact; `Search messages` also matches a substring), button `Send message`, `Composer actions`, menuitem `Send payment`.
- Settings: heading `Settings`, search `Search settings`, radiogroup `Theme`.
- Communities: `/servers`, button path New chat → `New community`, dialogs `Create a new community` / `New community`.
- Embed host: listing `Oak desk lamp`, iframe `/embed/chat?app=dapp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&v=1`. Dev loader is `@gram/embed/dev`. Consent flag is `MESSAGING_APPS_ENABLED`. Revoke is `DELETE /v1/me/apps/:appId/chat`. Inject `gram-verify-wallet` only on the Gram web origin.

Feature recipes: [features/README.md](features/README.md).

## Evidence

Write every run under `.cursor/skills/verify-gram/evidence/<timestamp>/` (override with `GRAM_VERIFY_EVIDENCE`). Cleanup does not delete this directory.

Proof standards:

- Exercise the real user path in the web app (splash → signed-in shell → route → control). Do not treat a Vitest mock as proof of the live stack.
- Capture the action and the resulting state (screenshots before/after, visible message text).
- Verify side effects next to the UI: `devices`, `conversations`, and `hcs_cache` rows in `gram_verify`, plus API reads when useful.
- Mocks are allowed only at the production boundary that already isolates HashPack / mainnet: the verify wallet + `/v1/verify` account keys. Do not mock Gram's own chat UI or API.

`drive-send-dm.mjs` writes `01`–`05` screenshots, `06-db.txt`, and `result.json`.

`drive-embed-messaging.mjs` writes probe self-test artifacts, `prereqs.json`, journey screenshots, and `result.json`. Each embed journey is `PASS`, `BLOCKED` (missing piece named), `FAIL`, or `SKIPPED` (journey 8, embed §6 v1.1). BLOCKED is not a pass.

## Cleanup

```sh
.cursor/skills/verify-gram/scripts/cleanup.sh
```

Then confirm evidence is still present:

```sh
ls .cursor/skills/verify-gram/evidence
```

Run cleanup after a failed iteration too. Leave the shared `5432`/`gram` test database alone unless you are sure no test is running.

## Helpers

All of these are executable:

```sh
.cursor/skills/verify-gram/scripts/launch.sh
.cursor/skills/verify-gram/scripts/seed-session.sh
.cursor/skills/verify-gram/scripts/doctor.sh
.cursor/skills/verify-gram/scripts/drive-send-dm.mjs
.cursor/skills/verify-gram/scripts/drive-embed-messaging.mjs
.cursor/skills/verify-gram/scripts/probe-self-test.mjs
.cursor/skills/verify-gram/scripts/cleanup.sh
```

Optional env: `GRAM_VERIFY_INSTANCE=b`, `GRAM_VERIFY_ROOT`, `GRAM_VERIFY_PGPORT`, `GRAM_VERIFY_API_PORT`, `GRAM_VERIFY_WEB_PORT`, `GRAM_VERIFY_HOST_PORT`, `GRAM_VERIFY_UNREG_PORT`, `GRAM_VERIFY_DB`, `GRAM_VERIFY_EVIDENCE`, `GRAM_VERIFY_CHROME`.
