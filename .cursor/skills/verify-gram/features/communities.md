# Communities (servers / channels)

## Sub-features

- Communities home `/servers`
- Create community (New chat → New community)
- Community home `/servers/:serverId`
- Channel thread `/servers/:serverId/:channelId`

## How to get to it (user POV)

1. Sign in.
2. Open `/servers`, or start **New chat** and choose **New community**.
3. Complete **Create a new community** → **Get started** → name the community → create.
4. Open the community, then a channel.

## Driving it with Playwright

1. Sign in as Alice.
2. `goto /servers`. Signed-in empty state or community list should render (signed-out shows `Connect to open communities`).
3. Open New chat (`New chat`), choose `New community`.
4. Click `Get started`, fill the community name, submit.
5. Expect `[data-testid=community-home]` and a URL `/servers/:serverId`.

Observable end state: the new community home is visible with the chosen name, and `servers` / `channels` rows exist for Alice's account.

## Gotchas

- Creating a community needs a linked device and the local API. If device linking failed, `/servers` stays unusable.
- Seed data includes no communities. The journey must create one; do not treat an empty list as proof that create works.
- Channel posting uses the same composer textbox `Message`.
