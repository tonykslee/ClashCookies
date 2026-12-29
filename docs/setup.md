# Setup

## Install hosted Dusk in your server

Use this section to add the operator-run Dusk bot to a Discord server. It is separate from the [self-host setup](#base-setup) below, which runs your own application and requires its own configuration and services.

Get the current least-privilege Dusk server-install link from the Dusk owner or operator. This guide does not provide an invite URL. In Discord, choose **Add to Server** and select the intended server. The link must use **Guild Install** and request both the `bot` and `applications.commands` scopes. The person installing the bot must own the server or have **Manage Server**. If the authorization prompt requests **Administrator** for the bot, stop and ask the Dusk operator for a least-privilege link. Discord's [bot quick start](https://docs.discord.com/developers/quick-start/getting-started) explains server installs and scopes.

A user install adds the app to an individual's account. A server install using only `applications.commands` can create a server integration without adding a bot member. Neither is the same as a Guild Install that requests the `bot` scope and adds Dusk's bot user to the server. Use the Guild Install / **Add to Server** path for server-wide bot features. See Discord's guide to [using apps on Discord](https://support.discord.com/hc/en-us/articles/21334461140375-Using-Apps-on-Discord).

For a basic smoke test, grant Dusk only the bot permissions it needs in one test channel:

- **View Channel**
- **Send Messages**
- **Read Message History**
- **Embed Links**
- **Attach Files** only if the command you are testing sends files

Do not grant the bot **Administrator** for this test. Prefer channel or role-specific access. **Add Reactions** can help with reaction-driven workflows, but it is not needed for the `/help` smoke test. Members who run commands also need **Use Application Commands** in that channel and permission to use the command. Discord separates app command access from the bot user's permissions; see [OAuth2 scopes and permissions](https://docs.discord.com/developers/topics/oauth2).

After installation, confirm Dusk's bot user appears in the server member list and check **Server Settings → Integrations → Bots and Apps** for the app and its commands. In a channel where the bot can view and send messages, run `/help`; use `/accounts` only if your account is linked and you want to check that command too.

Some features need extra permissions beyond this baseline. Grant those only when the feature is available in the Dusk version you use and its feature documentation requires them. Role management is optional. A feature that renames other members needs **Manage Nicknames**, and Dusk's highest role must be above the members it renames. **Change Nickname** lets Dusk change only its own nickname; it does not authorize renaming other members. Features that manage other roles need **Manage Roles** and Dusk's highest role above the roles it manages. Forum features may also need additional forum permissions. Do not grant broad permissions solely to make the basic smoke test work.

If commands or replies are missing, check this path:

1. Confirm Dusk is a bot member in the server, rather than only installed to a user's account.
2. In **Server Settings → Integrations → Bots and Apps**, confirm the app's commands are available to the intended members. Check the channel's **Use Application Commands** access.

**Clan transfers** are off by default; see the [transfer pilot runbook](runbooks/dusk-transfer-pilot.md) for `DUSK_TRANSFER_*` and their preconditions.

**Weight Lab reward linkage** is also off by default. `/weight-lab-link receipt-id:<id> evidence-id:<id> player-tag:<tag>` privately asks for separate reward-link consent after verified player ownership; leaving all three options empty returns a one-time private challenge. Receipt processing requires `DUSK_WEIGHT_LAB_REWARD_ENABLED=true`, `DUSK_WEIGHT_LAB_REWARD_GUILD_ID` matching the primary `GUILD_ID`, an existing `DUSK_EARNING_GUILDS` program, active production runtime, `DUSK_WEIGHT_LAB_ADMISSION_TRANSPORT=private-network`, and separate high-entropy `DUSK_WEIGHT_LAB_INTERNAL_SECRET`, `DUSK_WEIGHT_LAB_PLAYER_REF_SECRET` and `DUSK_WEIGHT_LAB_ADMISSION_SECRET` values (at least 32 characters each). The bot contacts only the fixed `weight-research-intake:8767` private service endpoint; no endpoint URL can be configured. The HMAC request and signed response follow the private adapter contract in the merged Weight Lab intake. The bounded worker retries pending staff review and persists a received signed claim before ledger work, then clears the richer claim proof after a durable observation. Existing earning caps and durable hold/start fences still apply. Keep all three secrets only on trusted servers. Both sides remain default-off, and this code does not activate a route or grant a live reward.

**Testing in an additional server:** Keep `GUILD_ID` pointed at the primary server. `DISCORD_TEST_COMMAND_GUILD_IDS` continues to allow up to five explicit pilot servers. A broader public install remains **off by default**; `DUSK_PUBLIC_GUILD_COMMANDS=true` opts joined, non-denied servers into the same audited set (`/help`, `/announce`, `/dusk`, `/link`, `/accounts`, `/todo`, `/remindme`). Invalid or unset values stay off. Registration fetches current commands and creates or edits only those names, preserving unrelated registrations and the primary guild's full registry. Startup uses one fresh owner-policy snapshot across joined guilds; each later join refreshes before registering. Slash, autocomplete, and recognized Help/Dusk/Base Contest button, select, and modal controls re-check the rollout and platform policy, so stale interactions are rejected privately when the gate is off or policy state is unknown. To revoke one server, use `!guild-access ban ID reason`; this blocks its guild work while leaving all other servers available. To explicitly turn the public rollout off and remove the additional-guild commands from allowed non-pilot guilds on startup, set `DUSK_PUBLIC_GUILD_COMMANDS=false`; the explicit pilot list is preserved, and denied guilds are skipped. `/base-contest` and the Dusk Market/transfer controls retain their independent feature gates. This does not activate FWA schedulers, expose shared clan/layout/sheet/raid/staff domains, or change primary-server permission policy. Dusk Market runtime holds are documented in the [operator runbook](runbooks/dusk-market-runtime-control.md); its separate `DUSK_MARKET_RUNTIME_CONTROL_GUILD_IDS` allowlist only adds a fail-closed durable hold and never activates sales. Dusk Market roles are configured per server as `DUSK_MARKET_ROLE_IDS=<primaryServerId>:<roleId>,<testServerId>:<testRoleId>`; there is no default, and Rising Dawn's role is rejected on any server other than `GUILD_ID`. Use a separate permissionless role in the test server, placed below the bot's highest role. Membership and war evidence is collected only for `GUILD_ID`, so a test server on the shared bot can check configuration and the preview but shows eligibility as unavailable. To exercise purchase and win consumption, use the isolated [synthetic-data dry-run](runbooks/dusk-market-test-guild-dry-run.md); never copy Rising Dawn evidence. For rollback while the app remains installed, delete the registered commands for that server through the operator’s Discord command registration tools; removing the config alone stops future registrations but does not remove existing Discord commands. Leaving or uninstalling the app removes access.
3. Check the bot role and channel overrides for **View Channel** and **Send Messages** (plus **Embed Links** or **Read Message History** when the command needs them).
4. If the install was commands-only, ask the Dusk operator for the official server-install link and repeat **Add to Server**. If the bot is present but commands remain absent, contact the operator to check the app's command registration.

## Base Setup
1. Create a `.env` with required Discord, CoC API, and database values.
2. Install dependencies.
3. Run migrations.
4. Build and start.

```bash
npm install
npx prisma migrate deploy
npm run seed:fwa-layouts
npm run seed:heatmap-ref
npm run build
npm start
```

## Optional Owner Bypass
- `OWNER_DISCORD_USER_ID` - single Discord user ID with full command access override in all guilds.
- `OWNER_DISCORD_USER_IDS` - comma-separated list of Discord user IDs with full override.

## Optional ClashKing Link Lookup
- `CLASHKING_LINKS_URL_TEMPLATE` - ClashKing links endpoint URL (supports either fixed `POST /discord_links` or a `{tag}` URL template).
- `CLASHKING_API_TOKEN` - bearer token for private ClashKing API (if required).

Behavior:
- `/accounts` renders from persisted `PlayerLink`, `PlayerCurrent`, FWA current-membership, and activity state; opening it remains DB-only.
- Activity observe loop checks unresolved tracked-member links via ClashKing at most once every 6 hours and caches matches in `PlayerLink`.
- Each active 30-minute activity-observe cycle performs bounded linked-player `PlayerCurrent` reconciliation: detected tracked-clan departures are refreshed immediately, while stale external, confirmed-clanless, and unknown-membership rows use the default 60-minute freshness threshold. It allows at most 100 extra linked-player refreshes per cycle and does not fetch current tracked members twice.

## Optional War Event Poll Setting
- `WAR_EVENT_LOG_POLL_INTERVAL_MINUTES` - interval for war-state event listener polling (default: `15` minutes).
  - A longer cadence reduces repeated full-cycle queue pressure while the war-event producer now staggers linked-player refreshes internally.

## Polling Ownership Mode (Prod Polls, Staging Mirrors)
- `POLLING_MODE` - `active` (default) or `mirror`.
  - `active`: runs normal external pollers/schedulers.
  - `mirror`: disables duplicated upstream pollers and runs prod->staging snapshot sync.
- `MIRROR_SOURCE_DATABASE_URL` - required in `mirror` mode; source/prod DB URL used for one-way sync.
- `MIRROR_SYNC_INTERVAL_MINUTES` - mirror scheduled sync cadence (default: `15` minutes).
- `MIRROR_SYNC_BATCH_SIZE` - createMany batch size for mirrored table writes (default: `500`).
- `POLLING_ENV` (or `DEPLOY_ENV` / `APP_ENV`) - set to `staging` for mirror instances; mirror sync is safety-blocked in `prod`.

Mirror mode behavior:
- Disables duplicated external polling owners (activity observe, war-event poll, FWA feed scheduler, user-activity reminder scheduler).
- Runs scheduled full-overwrite sync for mirrored runtime tables:
  - `FwaClanCatalog`
  - `CwlEventInstance`
  - `CwlEventWarTag`
  - `CwlEventClan`
  - `CwlPlayerClanSeason`
  - `CwlSeasonRosterState`
  - `CurrentCwlRound`
  - `CurrentCwlPrepSnapshot`
  - `CwlRoundMemberCurrent`
  - `CwlRoundHistory`
  - `CwlRoundMemberHistory`
  - `TrackedClan`
  - `TrackedClanRep`
  - `CurrentWar`
  - `WarAttacks`
  - `ClanPointsSync`
  - `ClanWarHistory`
  - `SyncCycle`
  - `SyncClanReadinessSnapshot`
  - `ClanWarParticipation`
  - `WarPlanComplianceEvaluation`
  - `WarPlanViolation`
  - `WarLookup`
  - `ExternalPlayerWeightCurrent`
- Sync direction is always source/prod -> target/current DATABASE_URL.
- The mirror schema gate is strict for FB-002 P2: the production source must already be migrated with the `HeatMapRefBucketTarget` table before staging mirror sync can read and copy the parent/child projection. A pre-P2 production source is rejected before any target writes.
- Staging is currently decommissioned. Do not provision, access, or claim staging mirror validation without a separately approved operational request.

Manual sync now:
```bash
npm run sync:mirror
```

## Optional Optimized Points Polling
- `FWA_OPTIMIZED_POINTS_POLLING` - enable lifecycle-based routine fetch gating for points checks (default: `true`).
- `FWA_POST_WAR_CHECK_WINDOW_MINUTES` - how long post-war delayed-update checks may run after war end (default: `240`).
- `FWA_POST_WAR_CHECK_INTERVAL_MINUTES` - minimum interval between post-war delayed-update checks (default: `30`).
- `FWA_ADMIN_ADJUSTMENT_CHECK_INTERVAL_MINUTES` - routine recheck interval for possible manual admin adjustments (default: `360`).
- `FWA_PRE_FWA_VALIDATION_WINDOW_MINUTES` - preparation-window size for pre-FWA validation checks (default: `90`).
- `FWA_PRE_FWA_VALIDATION_INTERVAL_MINUTES` - minimum interval between pre-FWA validation checks while in the window (default: `20`).

Notes:
- The FWA-vs-FWA auto-adjust timing is still treated as unverified; the default policy keeps conservative periodic validation checks.

## FWA Stats Weight Health and Alerts
- `/fwa weight-health` is the canonical read path for persisted `FwaClanCatalog.weightSubmitDate` populated by the active Clans.json feed owner.
- Commands remain DB-backed and do not scrape or authenticate to FWAStats; mirror runtimes consume the mirrored catalog state.
- `/fwa weight-alert` stores optional per-tracked-clan thresholds in `FwaWeightAlertConfig`; `TrackedClan.leaderChannelId` owns the destination and `TrackedClan.repRoleId` is the only role ping target after send-time validation. The status response distinguishes a missing leader channel (delivery unavailable) from a missing rep role (delivery without a ping) and labels configured rep roles unverified until delivery. Missing or invalid rep roles send without a role ping, with no clan/lead fallback. `FwaWeightAlertDelivery` stores one durable claim/outcome per clan and persisted `weightSubmitDate`; enabled policies are evaluated after fresh Clans.json syncs. No configuration row is created by deployment, and mirror/staging runtimes never send.

## Google Sheets (OAuth)
This project is currently set up to use OAuth refresh token auth.

Required env vars:
- `GOOGLE_OAUTH_CLIENT_ID`
- `GOOGLE_OAUTH_CLIENT_SECRET`
- `GOOGLE_OAUTH_REFRESH_TOKEN`

Notes:
- Refresh token scope: `https://www.googleapis.com/auth/spreadsheets.readonly` for read-only flows. `/cwl rotations export` and any sheet write path require `https://www.googleapis.com/auth/spreadsheets` plus `https://www.googleapis.com/auth/drive.file`.
- The Google account tied to the refresh token must have access to the source sheet for imports.
- Viewer access is enough for `/cwl rotations import`; `/cwl rotations export` requires writable Sheets auth.

Optional fallback auth (not required for current setup):
- `GOOGLE_SERVICE_ACCOUNT_JSON`
- `GOOGLE_SERVICE_ACCOUNT_JSON_BASE64`
- `GOOGLE_SERVICE_ACCOUNT_EMAIL`
- `GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY`

When using the service-account path, make sure the token scopes include writable Sheets and Drive file permissions so the CWL planner export can create and publish a brand-new sheet.

## Optional FWAStats Feed Ingestion Scheduler
These control the JSON-feed ingestion foundation used by the DB-backed `/compo` ACTUAL and WAR state flows.

Feed toggles:
- `FWA_CLANS_SYNC_ENABLED` (default `true`)
- `FWA_CLAN_MEMBERS_SYNC_ENABLED` (default `true`)
- `FWA_WAR_MEMBERS_SWEEP_ENABLED` (default `true`)
- `FWA_TRACKED_CLAN_WARS_WATCH_ENABLED` (default `true`)
- `FWA_GLOBAL_CLAN_WARS_SWEEP_ENABLED` (default `false`)
- `FWA_MATCHUP_CAPTURE_ENABLED` (default `false`; `true` or `1` records per-clan opponent and roster sightings for matchup evidence (#2297) on the active polling runtime only, using the existing WarMembers sweep with no extra requests; production activation needs separate owner approval; unset it to stop capturing, which keeps already-captured rows; see `docs/diagnostics/compo-matchup-capture-operations.md`)

Cadence controls:
- `FWA_CLANS_SYNC_CRON_OR_MINUTES` (default `360`; clamped to minimum 15 minutes)
- `FWA_CLAN_MEMBERS_SYNC_MINUTES` (default `15`; minimum 15)
- `FWA_SWEEP_TICK_MINUTES` (default `15`; minimum 15)
- `FWA_TRACKED_CLAN_WARS_WATCH_TICK_MINUTES` (default `5`; minimum 5)

Sweep chunk controls:
- `FWA_WAR_MEMBERS_SWEEP_CHUNK_SIZE` (default `6`)
- `FWA_GLOBAL_CLAN_WARS_SWEEP_CHUNK_SIZE` (default `20`)

Request/concurrency controls:
- `FWA_FEED_REQUEST_TIMEOUT_MS` (default `5000`)
- `FWA_FEED_RETRY_COUNT` (default `1`)
- `FWA_FEED_MAX_CONCURRENCY` (default `4`)
- `FWA_FEED_JOB_JITTER_MS` (default `30000`)

Operational notes:
- Normal feed polling is bounded by source freshness (minimum 15 minutes).
- Tracked-clan `Wars.json` watch is the only 5-minute exception and only runs inside active watch windows.
- During tracked watch windows, tracked-clan `WarMembers.json?warNo=1` sync also refreshes the latest-only `FwaTrackedClanWarRosterCurrent` / `FwaTrackedClanWarRosterMemberCurrent` owners.
- Members polling uses tracked clans only.
- Global WarMembers / optional global Wars use cursor-based distributed sweeps from `FwaClanCatalog`.
- `HeatMapRef` is an explicit seed/import owner and is not refreshed by per-clan watch jobs.
- FB-002 P2 also persists the additive `HeatMapRefBucketTarget` child projection. The migration backfills the exact legacy nine-bucket values, including zeroes and historical low-TH aggregation, without changing `HeatMapRef` parents. The legacy parent remains the v1 authority; the shared resolver requires exact child parity plus validated global provenance before target use. A missing child delegate, failed child query, or missing/malformed child evidence leaves factual observations and historical display available but makes target counts, deltas, readiness, placement, replacement, and fill UNKNOWN/withheld. `/compo state` may use the exact checked-in `bootstrap-2026-08-21` baseline for explicitly labeled informational historical comparisons when current provenance is unavailable, but those rows never authorize current-reference operations. No TH19 target is created.
- `/compo heatmapref` derives its displayed reference columns from the active composition profile. It includes TH19 as explicitly unavailable (`—`), preserves supported zeroes, and uses the same profile-derived columns for the PNG and Copy Table CSV. The reference banner distinguishes validated current, verified historical, blocked, and unavailable provenance; historical output remains informational only.
- `/compo state mode:war` now reads persisted feed-backed tracked-clan roster state only.
- `/compo place` now reads persisted ACTUAL FWAStats current-member state from `TrackedClan` + `FwaClanMemberCurrent` + `HeatMapRef`, using the higher of FWA Stats and deferred/manual weight before falling back to lower-confidence sources like tracked WAR effective weight.
- `/compo place` includes an explicit inline refresh button that refreshes tracked-clan ACTUAL feed-backed current-member/weight state plus live CoC member counts for all tracked clans before rerendering from persisted state.
- `/compo state mode:actual` now reads persisted ACTUAL FWAStats current-member state from `TrackedClan` + `FwaClanMemberCurrent` + `HeatMapRef`, using the higher of FWA Stats and deferred/manual weight before falling back to lower-confidence sources like tracked WAR effective weight.
- `/compo state mode:actual` keeps its inline refresh button and now refreshes tracked-clan ACTUAL feed-backed current-member/weight state plus live CoC member counts for all tracked clans before rerendering from persisted state.

Manual/dev feed operations:
```bash
npm run sync:fwa-feeds -- status
npm run sync:fwa-feeds -- run --feed=clan-members --tag=#2QG2C08UP
npm run sync:fwa-feeds -- run --feed=war-roster --tag=#2QG2C08UP
npm run sync:fwa-feeds -- run-global --feed=clans
npm run sync:fwa-feeds -- watch-status --tag=#2QG2C08UP
npm run seed:heatmap-ref
```

Migration recovery note: `prisma migrate deploy` applies the additive P2 SQL forward. Reverting application code does not undo the child table or backfill. If reconciliation is needed, repair derived child rows through a reviewed forward migration or seed/rebuild transaction; never rewrite historical parent rows or clear `heatmapref_reference_integrity` merely because the child backfill completed.
