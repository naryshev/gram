# `@gram/embed`

Host loader for the Gram chat widget. The widget runs on `https://app.usegram.app`. The host never receives message text, sender names, or keys.

## Rules the widget follows

- `state` is sent only after the user consents to this app.
- `unread` counts only threads tagged with this app.
- `threadOpened` fires only for a thread the host opened through `open`, and carries only that peer.
- Host `context` is unverified and is rendered as plain text labeled `From <app>, unverified`.
- A host message never opens a wallet prompt or consent dialog.
- Before consent, the only events are `ready`, `consentRequired`, `resize`, and `error`.
- `ORIGIN_NOT_ALLOWED` and `APP_NOT_APPROVED` stay inside the frame.

## Size

`pnpm --filter @gram/embed build` writes the gzipped IIFE size to `dist/SIZE.txt`.
