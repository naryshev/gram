# Embed Chromium e2e

`pnpm --filter @gram/web test:e2e` runs `e2e/embed-chromium.mjs` against `apps/web/dist` in headless Chromium, so CI does not need a display. The page viewport is 1280×900 so the framed embed is fully on screen.

1. Install dependencies with `pnpm install`.
2. Install the Playwright browser with `pnpm --filter @gram/web exec playwright install --with-deps chromium`.
3. Build the production embed with a WalletConnect project ID:
   `VITE_REOWN_PROJECT_ID=... pnpm --filter @gram/web build`
4. Run `VITE_REOWN_PROJECT_ID=... pnpm --filter @gram/web test:e2e`.

CI does the same in `.github/workflows/embed-e2e.yml` on `ubuntu-24.04`, because Playwright 1.57 cannot install Chromium on `ubuntu-26.04`. The workflow uses the `VITE_REOWN_PROJECT_ID` repository secret when it is set. Otherwise it uses the public Reown project ID that `app.usegram.app` already ships.
