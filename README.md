# Vault Hunters Rewards Lookup

A lightweight web app to look up a Minecraft player and display their Vault Hunters rewards, sets, and Patreon tiers. It serves a static frontend with Cloudflare Pages and implements API routes as Pages Functions.

Live site: https://vh-rewards.massuus.com/

This repository contains the website, its Pages Functions API, database migrations,
leaderboard snapshot publisher, and the scripts that build its reward models.

The Discord updater and companion collector/automation live separately in the private
[Vauthunters-Tools](https://github.com/massuus/Vauthunters-Tools) repository. They
communicate with this site's API over HTTP and are deployed independently.

## API documentation

- `/swagger/` — self-hosted Swagger UI with GET request execution for the app API.
- `/openapi.json` — OpenAPI 3.0 spec for the app's public lookup endpoints.

These files are included in production builds. The app spec does not cover authentication, administration, collector ingestion, or mining workflows.

## Features

- **Username Search**: Resolves Mojang UUIDs and fetches Vault Hunters rewards and Patreon tiers.
- **Set Art & Details**: Set images and descriptions from the wiki when available (`public/data/set-art.json`); expanded reward cards support multiple images per set. Individual cards prefer 3D previews and fall back to set artwork for exact single-item reward paths; multi-item sets can define `individualImages` by resource path.
- **Extra Info Panel**: Two‑column table (Name, Path) for individual rewards with sensible path mapping (e.g., `the_vault:gear/armor/<set>/<piece>` or `the_vault:gear/<type>/<name>`).
- **Responsive Design**: Long paths wrap on mobile; panels scroll horizontally as a safety net.
- **Recent Searches**: Clickable head+name chips for the last 4 players you've looked up, persisted in localStorage.
- **Share Link**: Copy a direct URL with the username query and share with others.
- **Reward Codes Page**: Browse all unlockable reward codes with descriptions, VOD links, and reveal buttons (access via search: "codes").
- **All Rewards Browse**: Browse every unlockable reward in the game with images and descriptions (access via search: "all").
- **Unlock Leaderboard**: Browse players ranked by total unlocked sets with Vault Hunters + Iskall85 tier columns (access via search: "leaderboard").
- **Mining event archive**: Old mining searches show the event-ended notice; public clue and submission APIs return HTTP 410.
- **Patreon Tier Badges**: Visual badges for each Patreon tier (Dweller, Cheeser, Goblin, Champion, Legend) with color coding.
- **Service Worker Caching**: Cache‑first images and short‑TTL caching for `/api/profile`.
- **New Unlock Detection**: Highlights newly obtained sets with a "New" badge per player.
- **Rate Limiting**: API endpoints are rate-limited to prevent abuse (60 requests/minute).
- **Retry Logic**: Failed API requests automatically retry with exponential backoff.
- **Offline Support**: Custom offline page with graceful degradation.
- **Lazy Image Loading**: Reward images use native browser lazy loading; profile requests show a loading skeleton.

## Prerequisites

- Node.js 20.x LTS (recommended for Wrangler Pages local dev)
- npm
- Internet access for upstream APIs

## Install & Run (Wrangler Pages dev)

```bash
npm install
npm start
```

This uses `wrangler pages dev dist` via `npx` after an optimized local build and serves:

- Frontend at `http://127.0.0.1:8788/`
- Functions under `/api/*` and `/img`

Compatibility date is set in `wrangler.toml`.

While the local server is running, use `npm run build:local` to rebuild. Local
builds preserve older hashed chunks for already open tabs. `build:prod` creates a
clean deployment output and can remove chunks still referenced by an open tab;
reload the tab after switching builds. Development and watch builds also preserve
existing chunks.

### Local API key setup

Rewards requests use the `REWARDS_API_KEY` secret in Pages Functions.

For local development with `wrangler pages dev`, add it to `.dev.vars`:

```bash
cp .dev.vars.example .dev.vars
```

Then edit `.dev.vars` and set:

```dotenv
REWARDS_API_KEY=your-real-key
```

Notes:

- `.env` is not used as a Pages Function binding source in this setup.
- `.dev.vars` is gitignored to avoid leaking secrets.

### Leaderboard DB setup (Cloudflare D1)

The leaderboard uses a D1 binding named `LEADERBOARD_DB`.

1. Create a D1 database:

```bash
npx wrangler d1 create vh-leaderboard
```

2. Add the returned binding details to `wrangler.toml`:

```toml
[[d1_databases]]
binding = "LEADERBOARD_DB"
database_name = "vh-leaderboard"
database_id = "<your-d1-database-id>"
```

3. (Recommended) protect batch refresh calls with a secret token in Pages environment variables:

- `LEADERBOARD_SYNC_TOKEN` = a long random value

The schema is managed exclusively through checked-in migrations. Apply them before deploying
updates so tables, companion identity columns, triggers, and indexes are present:

```bash
npm run db:migrate:remote
npm run deploy
```

For the initial snapshot rollout, follow the publisher setup below **before** deploying Pages.

Without an R2 snapshot binding, migration `0004_companion_page_indexes.sql` adds indexes for both companion sort orders.
Companion pages select at most 50 players before calculating ranks, count higher scores once
per page, and reuse the streamer summary instead of running a separate player count.
The public leaderboard uses canonical cache keys: extra query parameters, `refresh`, and
request `Cache-Control: no-cache` do not bypass the shared five-minute edge cache.
Streamer summaries are also cached for five minutes across pages and metrics. Player updates
can take five minutes to appear; totals and streamer update timestamps can lag by up to ten
minutes because summaries can be included in a subsequently cached page. Cache entries are
local to each Cloudflare data center and may be evicted, so this reduces database usage but
does not enforce a hard daily read budget.

After deployment, compare D1 `rows_read` for the companion page query and the streamer summary
over comparable traffic periods. The SQLite query regression test in
`tests/leaderboard-db-budget.test.js` runs on Node 22+; on Node 20 it is skipped, while the cache
regression test still runs.

Migration `0005_unlock_page_indexes.sql` applies the same page-first ranking strategy
to the unlocked-sets leaderboard and indexes case-insensitive placement lookups.
Unlock totals are cached across pages for five minutes, with the same potential ten-minute
lag for totals included in cached pages. Search suggestions share cache entries across
capitalization, surrounding whitespace, and unrelated query parameters. Profiles do the
same with a two-minute edge cache; `bust` and request `no-cache` no longer bypass it.
Mock profiles remain separate from the real profile cache.

Repeated imports and profile views no longer rewrite unchanged player stats or Minecraft
identities. `updated_at` and `source` now describe the last actual data change, rather than
the last view or identical import. Armory sync reports unchanged records separately from
`upserted`. The additional SQLite write/ranking checks in
`tests/extra-db-optimizations.test.js` also require Node 22+.

### Leaderboard snapshots

Unlocked-set ties share the same rank and display the oldest `updated_at` first,
then username (ignoring case), then UUID. Apply migration
`0013_unlock_oldest_first_index.sql` to align the page index with this ordering.
Deploy both Pages Functions and the snapshot Worker; the publisher rebuilds older
snapshots on its next tick even if no player data changed.

Production public leaderboard pages use the private `LEADERBOARD_SNAPSHOTS` R2 binding.
They read a small manifest and the required 250-player chunk(s), with shared edge caching.
Target-player lookups use a saved name-to-position index and keep the actual player visible
even inside a large tied rank. Public browsing never queries D1 when this binding is present.
Autocomplete and the leaderboard rank/companion-progress portions of profile lookups use
the same snapshot. Their public read paths do not query D1 when the R2 binding is present.
Profile refreshes may still perform small indexed, idempotent writes when newly fetched
upstream data differs from the stored leaderboard record.

Profile searches use precomputed, sharded snapshot data to avoid scanning every streamer's
boards on each cold lookup. Deploy the snapshot publisher and allow one successful publication
before deploying Pages to enable this fast path. Existing snapshots remain readable during
rollout. The publisher rebuilds older snapshots even when the database revision has not changed.
Profile responses include a `Server-Timing` header with identity, rewards, tier, snapshot, and
total durations; cached responses report only work performed by the current request.

A scheduled publisher runs every 15 minutes and delegates the rebuild to one SQLite-backed
Durable Object. This coordinates rebuilds and avoids the Workers Free cron CPU limit.
Migration `0006_leaderboard_snapshot_revision.sql` maintains a one-row revision counter via
insert/update/delete triggers, including direct SQL imports. Unchanged ticks read only that
row from D1. Changed ticks export the two player tables once in a transaction and generate
all rankings in memory. Each changed player write adds a revision-counter update.

New chunks are uploaded before the manifest is replaced using an R2 ETag precondition.
Failed or overlapping publications cannot replace the last completed version. Cleanup
removes up to 1,000 obsolete objects older than a day per tick and always preserves the
active snapshot. Do not add a blanket bucket expiry rule: the last good snapshot must
survive long periods with no changes or database outages.

The page shows when its data was generated. Normal update visibility is approximately
15–25 minutes, including caches. During publisher failures it continues showing the last
successful snapshot, which can be older. Missing snapshots return a retryable 503 rather
than sending every visitor back to D1. Removing the Pages R2 binding restores the optimized
SQL path if an explicit rollback is necessary.

Initial production setup (bucket creation is needed only once):

```bash
npx --yes wrangler@4.131.0 r2 bucket create vauthunters-leaderboard-snapshots
npm run db:migrate:remote
npm run snapshots:deploy
```

Wait for the first scheduled run and verify the manifest exists before deploying Pages:

```bash
npx --yes wrangler@4.131.0 r2 object get vauthunters-leaderboard-snapshots/leaderboards/v1/current.json --remote --file .wrangler/snapshot-manifest.json
npm run deploy
```

The publisher uses Wrangler 4.131.0 for its newer compatibility date. It exposes no public
HTTP endpoint. Inspect its logs with:

```bash
npx --yes wrangler@4.131.0 tail --config workers/leaderboard-snapshots/wrangler.jsonc
```

For local testing, apply migrations with `npm run db:migrate:local`, run `npm run snapshots:dev`,
and request its local `/__scheduled` URL. Use the same absolute `--persist-to` directory for
the migration commands, publisher, and Pages dev process when running both together.
`tests/leaderboard-snapshots.test.js` checks ranking parity, chunk boundaries, focus lookup,
revision triggers, idle ticks, failed publication, conditional writes, and safe cleanup.
Its SQLite coverage requires Node 22+; snapshot-reader and R2 failure tests also run on Node 20.

The publisher rejects exports over 50,000 rows per table or 700 output objects, keeping the
previous snapshot and reporting an error instead of doing unbounded work. Review those
limits and the 15-minute schedule if the dataset grows substantially. Savings shift work
from per-visitor D1 reads to periodic export reads, R2 operations, and brief publisher runs;
these services retain their own usage limits.

Runtime functions intentionally do not execute `CREATE TABLE` or `CREATE INDEX`. This avoids
schema queries each time Cloudflare starts a new isolate and makes applying migrations a
required deployment step.

### Administrator login setup

The administrator dashboard uses the existing `LEADERBOARD_DB` D1 binding (or
`MINING_DB` when configured). Apply the checked-in migrations before starting it:

```bash
npm run db:migrate:local
npm run db:migrate:remote
```

Copy `.dev.vars.example` to `.dev.vars` for local configuration.

#### Twitch login

1. Create a Twitch application in the [Twitch developer console](https://dev.twitch.tv/console/apps).
2. Add `http://127.0.0.1:8788/api/auth/twitch/callback` as a local OAuth redirect URL and `https://your-domain.example/api/auth/twitch/callback` for production.
3. Set `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`, and `TWITCH_REDIRECT_URI`.
4. Generate a long random `TWITCH_TOKEN_ENCRYPTION_KEY` (at least 32 characters). It encrypts stored Twitch tokens.
5. Set `ADMIN_TWITCH_USER_IDS` to the numeric Twitch user IDs allowed to sign in to the administrator dashboard. Multiple IDs are comma-separated.
6. Set `APP_ORIGIN` to the exact public origin, without a trailing slash.

Only Twitch users in `ADMIN_TWITCH_USER_IDS` can create a login session. Login returns to `/admin`.

#### Legacy Discord moderation

1. Create a Discord application and bot in the [Discord developer portal](https://discord.com/developers/applications).
2. Add the bot to the private server with permission to view the review channel, send messages, and embed links.
3. Set the application's Interactions Endpoint URL to `https://your-domain.example/api/discord/interactions`.
4. Set `DISCORD_APPLICATION_ID`, `DISCORD_PUBLIC_KEY`, `DISCORD_BOT_TOKEN`, `DISCORD_GUILD_ID`, and `DISCORD_CHANNEL_ID`.
5. Set `DISCORD_MODERATOR_ROLE_IDS` and/or `DISCORD_MODERATOR_USER_IDS` to comma-separated IDs allowed to use Accept, Decline, and Block.

The retained Discord integration can moderate existing submissions and retry delivery from the admin API; public submissions are closed. Discord requests are verified with the application's public key, and the configured guild/channel/moderator allowlists are checked before a decision is applied. A Gateway connection is not required.

Keep `TWITCH_CLIENT_SECRET`, `TWITCH_TOKEN_ENCRYPTION_KEY`, and `DISCORD_BOT_TOKEN` in Cloudflare Pages secrets. The IDs, public key, redirect URI, origin, admin list, and rate-limit settings can be regular environment variables. For example:

```bash
npx wrangler pages secret put TWITCH_CLIENT_SECRET --project-name vauthunters-rewards
npx wrangler pages secret put TWITCH_TOKEN_ENCRYPTION_KEY --project-name vauthunters-rewards
npx wrangler pages secret put DISCORD_BOT_TOKEN --project-name vauthunters-rewards
```

The retired public submission limits are no longer used.

## Build for Production

For production deployment with optimized assets:

```bash
# Install dependencies (includes esbuild, PostCSS, autoprefixer, cssnano)
npm install

# Build optimized production bundle
npm run build:prod

# Or deploy directly to Cloudflare Pages
npm run deploy
```

The build process:

- Minifies JavaScript with esbuild
- Minifies and autoprefixes CSS with PostCSS
- Enables code splitting for optimal loading
- Removes console.log/debug statements in production
- Generates bundle size analysis in `dist/meta.json`

For development builds with sourcemaps:

```bash
npm run build:dev
```

## Usage

1. Open `http://127.0.0.1:8788/`.
2. Enter a Minecraft username (3–16 characters) and click Search.
3. The result shows the player head, unlocked sets (with art), Patreon tiers, and an Extra Info panel for reward items.
4. Recent Searches appear under the search bar; click any chip to search again.
5. Search for `leaderboard` to open the unlock leaderboard with infinite scrolling (10 players per page).
6. Old mining searches (`mining`, `mining clues`, `clues`, or `mine`) show the event-ended notice.

## API

Route: `GET /api/profile?username={minecraftUsername}`

Response:

```json
{
  "id": "f00538241a8649c4a5199ba93a40ddcf",
  "name": "massuus",
  "head": "https://mc-heads.net/avatar/f00538241a8649c4a5199ba93a40ddcf",
  "rewards": { "shield": ["Golden Kappa", "Spring Shield"], "helmet": ["royale_crown"] },
  "sets": ["golden_kappa", "i85_spring_set"],
  "tier": [{ "name": "Vault Dweller", "id": "9220744" }]
}
```

Errors:

- 400 for missing/invalid username
- 404 when player cannot be resolved
- 500 for unexpected upstream failures

### Leaderboard API

Route: `GET /api/leaderboard?limit=10&offset=0`

Ranking notes:

- Players with the same `setsUnlocked` share the same rank position.

Response:

```json
{
  "total": 312,
  "limit": 10,
  "offset": 0,
  "nextOffset": 10,
  "hasMore": true,
  "players": [
    {
      "rank": 1,
      "playerUUID": "49b6ec8c-d319-4eb0-b9de-a72823abdfd4",
      "playerNickname": "19Null7",
      "setsUnlocked": 14,
      "vaultHuntersTier": "Vault Goblin",
      "iskall85Tier": "Gold",
      "updatedAt": "2026-04-26T10:21:43.111Z"
    }
  ]
}
```

Route: `POST /api/leaderboard-refresh`

Purpose:

- Pull a batch of players from `https://api.vaulthunters.gg/armory/player/search`
- Fetch unlock/tier data for each player
- Upsert players with at least 1 unlocked set into D1

Body options:

- `offset` (default `0`)
- `limit` (default `100`, max `300`)
- `concurrency` (default `6`, max `20`)
- `source` (optional label)

Auth:

- If `LEADERBOARD_SYNC_TOKEN` is configured, send either:
  - header `x-leaderboard-sync-token: <token>`
  - or `Authorization: Bearer <token>`

Example:

```bash
curl -X POST https://your-site.example/api/leaderboard-refresh \
  -H "content-type: application/json" \
  -H "x-leaderboard-sync-token: $LEADERBOARD_SYNC_TOKEN" \
  -d '{"offset":0,"limit":200,"concurrency":8}'
```

Run this multiple times (e.g. offsets `0`, `200`, `400`) to seed ~500 players.

### Weekly refresh of known players

The existing snapshot Worker also starts an unlocked-set count refresh every Monday
at **02:00 UTC** (`0 2 * * MON`, 03:00 Amsterdam in winter / 04:00 in summer).
See [Cloudflare Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
and [Durable Object alarms](https://developers.cloudflare.com/durable-objects/api/alarms/)
for the scheduling mechanisms.
It scans players already present in `leaderboard_players`; it does not crawl the
Armory or discover new accounts. Existing player lookups continue to update entries.

- Each Durable Object alarm handles at most **5 players**, sequentially, with
  **2 seconds between requests** and at least **60 seconds between batches**.
- Progress and the next allowed attempt are persisted, so restarts and duplicate
  schedule deliveries do not start concurrent scans or reset the rate limit.
- Failed lookups retain their previous counts and are retried up to twice later,
  with a minimum 15-minute cooldown. HTTP `Retry-After` is respected. Authentication
  failures or six consecutive service failures stop the scan; an unfinished run
  also stops after six days. The following week's scan starts afresh.
- Malformed responses cannot clear counts. Concurrent player lookups take
  precedence over background writes. Unchanged counts do not cause database writes.
- This job refreshes set counts only. Names, supporter tiers, and companion
  statistics retain their existing update paths. The 15-minute publisher makes
  changed rankings visible as the scan progresses.

The **snapshot Worker** needs its own `REWARDS_API_KEY` secret, in addition to the
Pages application's copy. Configure it using Cloudflare's secret input, never a
committed config value:

```bash
npx --yes wrangler@4.131.0 secret put REWARDS_API_KEY --config workers/leaderboard-snapshots/wrangler.jsonc
npm run snapshots:deploy
```

The `secret put` command changes the deployed Worker immediately; run it as part of
the intended production rollout. No additional D1 or Durable Object migration is
needed: the job uses the publisher's existing SQLite-backed Durable Object storage.
Worker logs emit `weekly-rewards-refresh` progress/completion summaries. Test the
weekly trigger locally with `npm run snapshots:dev` and
`/__scheduled?cron=0%202%20*%20*%20MON`, using an isolated local database and a test
API transport when exercising nonempty batches. Never run a live bulk refresh as
part of the automated test suite.

### Authentication and retired mining API

- `GET /api/auth/me` returns the current administrator session and CSRF token.
- `GET /api/auth/twitch/login?returnTo=/admin` starts administrator Twitch login.
- `POST /api/auth/logout` signs out.
- All `/api/mining/*` requests return HTTP 410 with `Cache-Control: no-store`.

The retained admin routes under `/api/admin/mining/*` support legacy clue editing,
submission review, Discord delivery retries, and unblocking. Mutating requests
require the CSRF token from `/api/auth/me` in the `x-csrf-token` header.
The database history and migrations remain intact.

### Mock mode (local testing)

You can bypass upstream calls during development:

- Add `&mock=1` to the request: `GET /api/profile?username=anything&mock=1`
- The frontend forwards `mock` from the page URL to the API, so visiting:
  - `/?username=anything&mock=1&bust=1`
    will render predictable mock data.

### Cache busting and service worker

- The Service Worker caches images and `/api/profile` for a short TTL.
- Add a `bust` query param to the page URL to force a fresh API request (different URL → different cache key), e.g. `&bust=2`.
- To fully reset during dev, clear `Application → Storage` and unregister the Service Worker, then reload.

## Frontend structure

- `public/pages/` - Application shell, Swagger UI, and offline page.
- `public/js/core/` - Application startup, logging, and error handling.
- `public/js/handlers/` - Search and special-page routing.
- `public/js/components/` - Profile rendering and shared UI components.
- `public/js/components/special-pages/` - Individual page entry points.
- `public/js/features/` - Browser data access and feature behavior.
- `public/js/utils/` - DOM, storage, clipboard, and tier helpers.
- `public/js/loaders/` - Template loading and rendering.
- `public/css/main.css` - Stylesheet entry point.
- `public/data/` - Reward codes, set art, and generated model data.
- `public/templates/` - The four runtime-loaded HTML fragments: player card,
  recent searches, sets help, and loading skeleton.
- `public/sw.js` - Service worker for assets and API caching.

See [the maintenance guide](docs/maintenance.md) for ownership and cleanup decisions.

## Functions

- `functions/api/profile.js` – Aggregates PlayerDB (UUID), Vault Hunters rewards, and Patreon tiers. Supports `mock=1` for local dev.
- `functions/api/auth/` – Twitch login, callback, session lookup, and logout routes.
- `functions/api/mining/` – Retirement response for all old public mining routes.
- `functions/api/admin/mining/` – Twitch-admin clue, submission, and blocked-user management routes.
- `functions/api/discord/interactions.js` – Verified Discord button interaction handler.
- `functions/utils/` – Shared authentication, Discord, D1, validation, cryptography, and HTTP helpers.
- `functions/img.js` – Image proxy for approved hosts to avoid 3rd‑party cookies and enable caching.

## Special Pages

### Codes Page

Search for **"codes"** to view all unlockable reward codes:

- Each code card displays name, description, VOD link, and reveal button
- Support for multiple images per reward
- Expiry dates shown when available
- Direct link to the official redeem page

### All Rewards Browse

Search for **"all"** or **"rewards"** to browse every unlockable reward:

- Grid view of all rewards with images and descriptions
- Shows total count of available rewards
- Multi-image support for rewards with multiple items

### Unlock Leaderboard

Search for **"leaderboard"** to view ranked players by unlocked set count:

- Loads players in chunks of 10 as you scroll
- Uses API + browser caching to reduce repeated requests
- Clicking a row searches that player profile immediately

### Mining event ended

Search for **"mining"** to see the event-ended notice. Public clue searches and
submissions are closed. Legacy admin and Discord APIs remain for existing records.

## Verification

```bash
npm test
npm run lint
npm run build:prod
```

To verify that all Pages Functions compile as a Worker bundle:

```bash
npx wrangler pages functions build
```

## Customization tips

- **Set Metadata**: Add or adjust set data in `public/data/set-art.json`, including labels, single/multiple images, descriptions, and alt text.
- **Codes Data**: Manage reward codes in `public/data/codes.json` with VOD links, expiry dates, and multi-image support.
- **Reward Labels**: Customize display labels in `public/js/features/reward-utils.js` and set metadata in `public/data/set-art.json`.
- **Styling**: Update `public/css/main.css` (and its imported modules) for responsive grids, expanded reward cards, and special pages layout.
- **Templates**: Modify template fragments in `public/templates/` for structural changes to profile cards and loading states.

## Troubleshooting

- **Nothing loads or stuck on old data**:
  - Clear site data and unregister the SW; reload with a new `bust` value.
  - Open DevTools → Application → Storage, then unregister the Service Worker and clear all storage.
- **`wrangler` not found**:
  - The start script uses `npx` to run Wrangler; no global install required.
- **`std::terminate()` / `The Workers runtime failed to start` on `pages dev`**:
  - Use Node 20 LTS for local development (`node -v` should show `v20.x`).
  - This project includes `.nvmrc` with `20` and an `engines.node` range in `package.json` to make this explicit.
- **Images broken when hotlinking**:
  - Use `/img?url=...` (the app does this automatically for allowed hosts).
- **Modal or special pages not rendering**:
  - Ensure template files exist in `public/templates/`.
  - Check browser console for template loading errors.

## License

ISC License. See `package.json` for details.

## Disclaimer

This tool is fan‑made and for fun. It uses the [vaulthunters.gg](https://vaulthunters.gg/) APIs and images from [wiki.vaulthunters.gg](https://wiki.vaulthunters.gg/). There’s no guarantee of continued support.

## Rewards code redemption

The codes page shows Unlocked badges for rewards owned by the signed-in Minecraft
account and disables their redeem buttons. Visitors can sign in to load this
status. GET `/api/rewards/status` reads only the server-verified account and
returns its Minecraft name and unlocked set IDs with no-store caching. Status
refreshes after redemption. Legacy codes use explicit rewardSetIds mappings.

Active homepage cards offer **Redeem here**. On `/?codes`, visitors can also
reveal a code manually. Clicking Redeem here shows only redemption
feedback and never reveals additional code controls. Feedback identifies the
signed-in Minecraft username.
Redeem here starts Minecraft login when the visitor has no Rewards session.
After returning, the visitor clicks the reward again to redeem it. Homepage logins
return home, while codes-page logins return to `/?codes`. Only these two local
return destinations are supported. Both screens use the same redemption handler.

Pages Functions own these routes, covered by `/api/*` in `_routes.json`:

- `GET /api/auth/rewards/login` creates one-use, ten-minute state and sends the
  visitor to Rewards `/connect/login?redirect=?`.
- `GET /api/auth/rewards/callback/<state>` validates the browser-bound state,
  consumes it atomically, and verifies the returned MinecraftAuth JWT using
  `jose` and the public key from `https://minecraftauth.me/rsa`.
- `POST /api/rewards/redeem` accepts only `{ "code": "?" }` from the browser,
  checks Origin and `X-Rewards-Request: 1`, and posts the code and server-held
  token to Rewards `/codes/redeem-user` using its documented DTO.

A controlled browser login on 22 December 2026 confirmed that Rewards appends
`?token=<jwt>` to the external return URL. Existing query parameters are therefore
unsuitable for login state. The callback puts state in its path so the provider's
appended query works. The token is handled by the Function, never frontend code.

The callback verifies RS512, issuer `MinecraftAuth.me`, audience
`daNIp4ZTaMqgcS8b` (the application used by Rewards), issue time, expiry, and
linked Minecraft and Twitch identities. An arbitrary callback token cannot create
a session. Tokens are encrypted in D1 and sessions use hashed opaque IDs with an
HttpOnly, SameSite=Lax cookie, Secure on HTTPS. Session lifetime is capped at the
provider token expiry (ten minutes) and one hour. Ordinary sign-in never submits a code. If an explicit Redeem here request needs
sign-in, an encrypted HttpOnly `vhr_rewards_action` cookie carries that request
through the one-time login flow. The callback makes one redemption attempt after
verifying login; its encrypted receipt is read and cleared by `GET /api/rewards/result`
and displayed on the original home/codes card. Actions and receipts expire after
ten minutes. Cancelled or expired login does not redeem, and refreshes do not
retry a redemption. No code or authentication token is saved in browser storage.

The [MinecraftAuth return contract](https://minecraftauth.me/developers/docs/access-requests)
and [Rewards OpenAPI](https://rewards.vaulthunters.gg/openapi.json) describe these
interfaces. Credentials are excluded from application responses and error messages.
Auth and Rewards routes bypass service-worker caching and return no-store.

Apply `migrations/0012_rewards_redemption.sql` to the app database selected by
`MINING_DB` or `LEADERBOARD_DB`. Configure `APP_ORIGIN` to match the browser's
exact origin, and a dedicated `REWARDS_TOKEN_ENCRYPTION_KEY` secret of at least
24 characters. Missing configuration returns a clear availability error.

The local migration and encryption key were configured on 22 December 2026.
Local `APP_ORIGIN` is `http://127.0.0.1:8788`. Production login configuration
and migration `0012_rewards_redemption.sql` were applied on 23 December 2026,
followed by a Pages redeployment and a successful live Minecraft sign-in.
Production `APP_ORIGIN` is `https://vh-rewards.massuus.com`; the production
encryption secret is generated separately from the local development key.

Focused tests cover signed mock tokens, state/replay protection, callback path
handling, encrypted sessions, authorization checks and upstream failures:

`node --import ./tests/register-json-loader.mjs --test tests/rewards-redemption.test.js tests/codes-page.test.js`

Live browser testing confirmed Minecraft login, encrypted session creation,
and authenticated redemption requests. A private browser window signed in to a
second Minecraft account redeemed Linahun-LCL2 successfully with HTTP 200. A
read-only Rewards profile lookup confirmed the Pride Keepers Wand is unlocked
on that second account. The already-claimed case was also tested on the first
account and displays a fixed already-claimed message.

Cloudflare fetch requires manual redirect handling. Both upstream requests use
redirect: manual and reject unsuccessful responses. Duplicate browser callback
loads return safely to the codes page without creating another session.
