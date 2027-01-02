# Settings

## Sub-features

- Settings root `/settings`
- Search settings
- Chats section `/settings/chats` (theme, enter-to-send)
- Theme radios Light / Dark / System

## How to get to it (user POV)

1. Sign in.
2. Open **Settings** in the rail, or go to `/settings`.
3. Open **Chats** (or `/settings/chats`) to change theme.

## Driving it with Playwright

1. Sign in as Alice with the verify fixture.
2. `goto /settings`. Expect heading `Settings` and textbox `Search settings`.
3. `goto /settings/chats`. Expect radiogroup `Theme`.
4. Click radio `Dark`. Expect `document.documentElement` `data-theme=dark` (or the stored theme key `gram-theme`).

Observable end state: Settings is visible while signed in, and choosing Dark updates the theme on the page.

## Gotchas

- Signed-out `/settings` shows the HashPack login copy. That is not a settings proof.
- Theme is stored in `localStorage` (`gram-theme` via `persistTheme`). Confirm the DOM theme, not only the radio click.
