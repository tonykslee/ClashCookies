<div align="center">
  <img src="assets/ClashCookies_logo_master_alpha.png" alt="Logo" width="200">
</div>

# ClashCookies
ClashCookies is the TypeScript code behind Dusk, a Discord bot and operations tooling platform for Clash of Clans clan management. It tracks player activity, to-dos, rosters, CWL, raids and linked accounts, with FWA war operations as one part of the bot.

The project is designed as a maintainable application, not a one-off bot script: it has clear service boundaries, Prisma-backed persistence, operational scripts, and a broad automated test suite. The intent is reliable ongoing iteration for real clan operations.

## Product roadmaps

- [Dusk Economy & Alliance Mobility](docs/roadmaps/dusk-economy.md) — living vision, decisions, phased implementation and open questions for Duskits, rewards, giveaways, and the voluntary transfer pool. The bot-side Weight Lab reward-link slice uses a fixed authenticated private admission client matching the published intake contract; both sides remain default-off and no live reward activation is included.
- [FB-028B-3c immutable runtime preparation](docs/diagnostics/fb-028b-3c-immutable-runtime-preparation.md) — exact retained-candidate custody and unauthenticated first-legacy rollback preservation (**preparation only; production NO-GO**).

## Highlights

Other servers can be given `/help`, `/announce`, `/dusk` setup, `/todo`, `/remindme`, `/accounts` and `/link` (verified, or by tag alone for your own account). Public availability is off until the owner switches it on; see [docs/commands.md](docs/commands.md).
- TypeScript + Node.js application with a command-first Discord UX
- Reporting and operational visibility for leaders and staff
- FWA workflow automation for war lifecycle, mail refresh, and sync flows
- Prisma-backed data ownership with explicit lifecycle/state modeling
- Active production runtime plus mirror-mode staging support
- Built-in health endpoints, telemetry reports, and external observability support
- Test coverage, scripts, docs, and deployment/configuration support
- Built for maintainability, determinism, and operational reliability

## Tech Stack
- TypeScript, Node.js
- Discord API via slash commands and interactive message components
- Prisma ORM with PostgreSQL-backed persistence
- Vitest test suite + TypeScript type-checking
- Scripted local/dev workflows and droplet-oriented container deployment paths
- Self-hosted observability on the droplet via Uptime Kuma, Dozzle, and Netdata

## What It Does
### Clan management tooling
- Manages tracked clan configuration, mail channels/roles, and war plans.
- Supports TH19+ canonical FWA layout lookup, posting and relocation, player-linking, TH19/future-level autorole rules, unknown-league removal safeguards, autorole role/nickname sync, roster-related utilities, and operational helper commands, including guild-scoped default roster display columns via `/roster show`, `/roster set`, and `/roster reset`.
- Recruitment ticket linking accepts a player tag without requiring an API token. `/link verify` is the ownership recovery path: a successful CoC player-token check can create, verify, or transfer the link, while failed checks leave it unchanged; ordinary tag-only links never overwrite an existing owner.
- `/roster season` opens an admin-only panel that drafts next month's CWL: current clans with live leagues, new seed tags, retirement proposals, editable season settings, league presets and per-clan overrides, and a preview with seed-qualification counts. One confirmation publishes the rosters and a season index with seed readiness. See [commands](docs/commands.md).
- `/roster ping` is independently configurable through `/permission` with `command:roster:ping`. It inherits `roster:manage` when no ping-specific policy exists, additive grants preserve inherited access, and the roster report button plus final confirmation enforce the same effective policy.
- `/permission add` is additive and idempotent: it preserves built-in defaults and existing roles. `/permission remove` removes only the selected role or records a role/default exclusion, while Discord Administrator bypass remains unconditional; `/permission list` shows the effective policy and legacy restrictive state.
- Includes `/fillers` for marking linked player accounts as filler accounts and listing filler accounts by guild, linked user, or current clan.
- Includes `/accounts` and `/link list` rep-badge rendering from persisted `TrackedClanRep` + `TrackedClan.clanBadge` data, placing the clan badge before the TH icon in `/accounts` and replacing the linked checkmark in `/link list`. `/link list` supports optional `Compo` indicators from the shared persisted ACTUAL Auto-Detect Band projection: `+N` surplus, `-N` deficit, `=` on target, and `?` unavailable, with partial-data limitations called out in the legend. It also supports a derived, read-only `Tenure` column: `C` counts canonical syncs observed on the active Home clan FWA war roster, `S` counts verified FWA boundaries in the same physical clan while exact BL/MM roster proof may preserve continuity without incrementing, and `A` counts verified FWA boundaries in tracked-alliance clans with the same BL/MM continuity rule. BL/MM proof is never relabeled FWA, so it does not change C or Home semantics. Pending roster evidence leaves existing values unchanged; tenure counters are not persisted, temporary Away periods do not reset C, lower bounds use `+`, and no active Home leaves C unavailable when physical streak evidence exists. `visibility:public` remains a shared, channel-visible roster where any server member can use the controls.
- Home return alerts are sent once per continuously Away account episode: linked Away accounts are aggregated into one DM per Discord user, successfully sent accounts remain suppressed across later sync schedules, and a later unambiguous exact Home sync snapshot re-arms the account. Present, Unknown, unlinked, failed, and expired cases do not create a permanent suppression; mirror mode does not evaluate or send alerts.
- Includes `/sync readiness` for posting the shared FWA readiness dashboard, `/sync retrospective` for a private-by-default persisted alliance summary with explicit coverage and ephemeral per-clan drilldowns, plus `/sync time post` for immediate sync announcements that also schedule the companion readiness dashboard 2 hours before sync. Sync Spin Status includes a persistent `My Leader Accounts` button that any guild member can use for an ephemeral, viewer-specific persisted leader/co-leader account list. `/sync post status` retains its owner-only DB-first `Leaders` toggle for claimed clans. The Battle Day dashboard takes clan claims and 💤 unavailability, and its `View Availability & Claims` button opens the same private status view.
- Provides FWA-focused tooling for points, match handling, layouts, and related workflows.
- `/clan configure` can persist an optional clan-owned designated `chat-channel`, and `/clan list tag:<tracked-clan>` inspects one tracked FWA clan's complete persisted configuration without external API calls. `/clan list display:leaders` provides a DB-first FWA/current-season-CWL/RAIDS leadership view using only current persisted roster roles, groups linked accounts by Discord user, labels stale or unavailable rosters honestly, and offers an owner-only manual `Refresh Leaders` action with bounded CoC refreshes.
- Adds persisted CWL round tracking plus `/cwl activity`, `/cwl camping`, `/cwl members`, `/cwl rotations`, and CWL sheet import/export planner flows on top of seasonal CWL clan tracking. `/cwl activity` remains independent of membership intervals; `/cwl camping` is the DB-first, read-only observed-history report over persisted CWL timing/home attribution and `AllianceClanMembershipInterval`, with partial/unavailable coverage shown explicitly.

### Reliability and maintainability support
- Uses explicit data ownership boundaries across lifecycle/persistence tables.
- Includes force/repair commands for operational recovery without bypassing core state rules.
- Includes tracked-message lifecycle handling, telemetry rollups, and reminder schedulers as first-class runtime concerns.
- Maintains contributor documentation, setup guides, and script-based workflows.

### Command-driven workflows
- Runs a large slash-command surface for war operations, roster tasks, compliance checks, and admin tooling.
- Supports interactive command flows (buttons/modals/selects) for in-channel operational actions.
- Keeps command behavior deterministic with DB-first command rendering where possible.

### Reporting and visibility
- Produces matchup, sync, activity, and compliance views for tracked clans.
- Supports leadership-focused summaries such as inactivity and clan-health snapshots, including tracked-clan full reports with Home Roster, Inactive, Unlinked, Compo, Violations, War History, and Trends drilldowns. Home Roster is a read-only account/playerTag-level view: active Home periods reserve slots even while Away, Present/Away is derived only from fresh persisted current-roster coverage, and stale or unavailable coverage remains Unknown. View Transfers is an authorized, ephemeral review panel with Keep Home and Confirm Transfer actions; every decision is revalidated transactionally against guild and Home-clan scope. Keep Home leaves the current Home unchanged and requires three fresh qualifying syncs before another candidate, while Confirm Transfer preserves the old Home history and creates the successor Home period. Mirror mode remains read-only. Current unassigned occupants do not silently become Home, and pending transfers are otherwise annotated read-only. Omitted history uses the latest 30 sync numbers; explicit windows use days. War History reads persisted ended wars from the selected historical window, while Trends reads captured sync-boundary readiness history; external active FWA clan snapshots remain persisted-data views.
- Includes telemetry reporting and scheduled report delivery in Discord.

### Operational automation
- Polls and reconciles war-related state with explicit lifecycle ownership.
- Refreshes tracked war-mail posts and applies guarded reconciliation rules for missing/stale targets.
- Uses bounded feed-sync/watch loops for external data ingestion and update timing.
- Established Home accounts can receive a randomized, persisted pre-sync return DM when authoritative Home state is AWAY; UNKNOWN is suppressed, linked accounts for one user are grouped, exact sync timing is deliberately hidden, and normal replay is restart-safe/idempotent.
- Supports mirror-mode staging via guarded prod-to-staging runtime snapshot sync.
- Includes `npm run diagnose:membership-history-backfill`, a one-time strictly read-only historical evidence audit that executes the compiled `dist/scripts/auditMembershipHistoryBackfill.js` artifact. Production deploys build `dist` normally; for a local/manual checkout, run the normal build (`npm run build` or `yarn build`) first so the diagnostic does not run against a missing or stale artifact. It classifies recoverable guild/sync boundaries from persisted canonical owners, reports ambiguity and missing mappings, and prints diagnostic-only player streak and potential Home-tenure impact without writing data or consulting current-state tables as historical evidence.
- Includes `npm run backfill:membership-history-participation`, an explicit-sync, dry-run-by-default, append-only repair for missing `ClanWarParticipation` rows. It uses existing `SyncCycle` plus conservative canonical `ClanPointsSync`/`ClanWarHistory` ownership and persisted `WarLookup` evidence; use `--apply` only after reviewing the bounded plan. It never creates SyncCycles or writes snapshots, Home rows, counters, or external data.
- Exposes `/livez` and `/healthz` for liveness/readiness checks.

## Detailed Capability Notes
- `/layout post link:<link> [title] [description] [image] [img-url]` is the generic tracked-layout poster; the old `/layout link:<link> ...` root syntax is now `/layout post`. `/layout update message-id:<Discord message ID or URL> link:<replacement link>` replaces an expired link in the existing bot-authored post without creating another post or changing its title, description, or image. A successful replacement preserves the stable `LayoutRecord` and resets freshness to the replacement submission; an identical layout ID is a no-op. `/fwa layout` remains the exclusive FWA `(Townhall, Type)` catalog management/view surface: rows show canonical `[View Post]` links or `Not posted`, and verification freshness is graded 🟢 under 15 elapsed days, 🟡 at 15-27 days, 🔴 at 27+ days, or ⚪ when unknown—not as a claim that the Clash link has expired. New FWA assignments default titles to `TH{n} - R`, `TH{n} - BASIC`, or `TH{n} - ICE` unless customized; `/fwa layout-retitle [type]` repairs existing bot-authored canonical titles in place without creating posts or changing freshness/provenance. Administrator-only `/fwa layout-move type:<RISINGDAWN|BASIC|ICE> [target-channel:<text channel|public forum post>] [min-th:8-18] [max-th:8-18] [order:<ascending|descending>]` sequentially relocates existing canonical FWA posts without recreating records or resetting freshness; omitted order is descending, and omitting the destination uses the invoking public forum post. It reports moved/skipped/failed Town Halls and leaves old posts as redirects after a durable provenance rebind.
- `/fwa match` and its Send Mail preview/final-confirmation flow share active-war mail freshness gating and only treat same-war, same-outcome references as up to date. Match parity is shown as unknown until exact same-war points evidence or unambiguous evidence-backed active-cycle evidence is available; a complete exact-war same-sync persisted projection may supply the FWA WIN/LOSE outcome for Send Mail eligibility, but never validated points or a bypass of match-type, identity, permission, or final-confirmation gates. When FWA is explicitly confirmed but the outcome remains UNKNOWN, an authorized leader can select WIN or LOSE in either the match card or mail preview; the choice is a same-war draft and is revalidated again before posting. Unequal points still resolve normally while equal-point tie-breaks wait for parity. `/fwa match copy_paste:true` posts the compact copy view directly without buttons, and `/fwa match copy_paste:true checklist:true visibility:public` posts the reaction-driven checklist version.
- When the points site is stale or unavailable, `/fwa match` retains each independently attributed resolver or already-loaded exact-war stored balance: complete safe balances are labeled Estimated/Persisted, unresolved finite balances identify their history limitation and baseline anchor, and stored fallbacks are labeled Last known/diagnostic. Diagnostic or partial balances never produce an automatic winner, become validated website points, or weaken the explicit FWA/match-outcome, identity, permission, and final-confirmation gates; a leader's explicit WIN/LOSE selection can still authorize mail while points validation remains pending.
- Mail and Bases checklists can render safely scoped inferred active match state immediately from persisted same-war evidence; inferred rows end with `⚠️` until `/fwa match` confirmation, while inactive/no-identity clans retain the skipped state.
- Scheduled sync checklists post Mail, then Bases, then a separate unpinned `Approximate preparation time remaining` message in the configured checklist channel. It uses the earliest valid current-sync FWA preparation end with Discord relative and absolute timestamps, and reports unavailable or expired timing explicitly. The countdown has no visible sync link. Individual clan war-mail embed footers show `Sync#<number>` only when exact current-war sync identity is verified; Mail checklist content has no sync label.
- FWA Bases checks carry forward: an unchanged war roster after a human `Bases checked and all good` confirmation shows `Base check not required (carried forward)` with no reminders, while newly added players are listed (position and name; `New players` button for long lists) for leaders to confirm through the existing command/reaction flow. Confirmations are bound to the roster reviewed, and unresolved base issues, explicit unchecks or unproven continuity always fall back to the full check. See [commands](docs/commands.md).
- Manual Mail/Bases checklist refresh keeps the public `Refresh` control enabled, bounds preparation and the user-visible write wait to 30 seconds, and serializes concurrent refreshes per guild/message while allowing other checklist posts to proceed. Mail completion is owned by persisted tracked-message metadata and changes only from matching user reaction events; refreshes do not infer completion from reaction-cache presence.
- `/fwa police` includes canonical per-violation template management (`Custom -> Default -> Built-in`), warplan-aware applicability preview (`show`/`show-default`/`show-all`), and sample test-send (`DM`/`LOG`) through the same renderer used by live enforcement.
- `/bot-logs type:fwa-police-mirror` optionally mirrors each newly handled FWA Police log violation, best-effort and without an extra mention ping, to a clan-lead, clan-log, generic bot-log or custom same-guild text channel. It is disabled by default, requires the clan's Police log toggle, never falls back when the selected destination is unavailable, and sends nothing extra when it resolves to the Police log destination; DMs, primary logging and dedupe are unchanged.
- `/warplan` and `/fwa compliance` share plan-aware compliance resolution: FWA WIN exposes the 3-star opening gate, FWA LOSE TRADITIONAL exposes the 2-star opening gate plus the 100-star cap, FWA LOSE TRIPLE_TOP_30 stays fixed, and BL/MM keep automated compliance disabled.
- `/fwa violations` player-history attack evidence shows each listed attack's persisted war-time remaining, and legacy or malformed evidence falls back to `unknown left`.
- Explicit Post to Channel buttons republish visible content and embeds without notifying users, roles, `@everyone`, or `@here`; copied mention tokens remain visible in the published message while notifications stay suppressed.
- `/fwa base-swap clan:<tag> [war-bases:<positions>] [base-errors:<groups>] [fwa-bases:<positions>] [swap-reminder:<true|false>]` posts the tracked base-swap acknowledgement flow. FWA posts containing `fwa-bases` show a live `## {n} / 50 war bases` progress line after the FWA-base note; it starts from the number of war bases not covered by the unique listed FWA-base positions and rises as affected members acknowledge, reaching `## 50 / 50 war bases` when all listed FWA bases are acknowledged. CWL posts and posts without `fwa-bases` do not show this line. `base-errors` can group positions with an optional note after the leading positions. Commas separate groups and cannot appear inside explanations; use semicolons or dashes instead if you need punctuation inside a note. The same note can apply to multiple positions in one group. Normal FWA affected-player DMs are automatic for linked, unacknowledged entries. `swap-reminder` controls the separate FWA battle-day reminder sent to the tracked clan's mail channel for `fwa-bases` posts, pings the tracked clan's configured `clanRoleId`, and defaults to true when `fwa-bases` is supplied for a tracked FWA clan. The original post keeps the usual TH layout links and DM copy lines, without any reminder section or custom role ping.
- Active-war mail lifecycle reconciliation handles missing/inaccessible tracked references and keeps lifecycle state aligned with usable message targets.
- `/force sync mail` validates supplied mail `message_id` against current-channel active-war identity before writing `WarMailLifecycle`.
- `/force mail update` reconciles tracked references before in-place refresh and resumes/stops refresh tracking based on validity.
- Match state rendering supports deterministic active-war inference and explicit confirmation persistence for BL/MM/FWA decisions.
- Sync validation uses war-scoped persisted snapshots (`ClanPointsSync`) with explicit force-sync paths for refresh-scrape operations.
- `/todo` renders from precomputed per-player snapshots (`TodoPlayerSnapshot`) so high-traffic reads stay fast and avoid live per-player multi-source aggregation on command execution, with grouped WAR/CWL sections, shared top timer for RAIDS, and phased GAMES rendering (active earning, latest-results reward collection through the full claim window, then post-reward lifetime totals) plus CWL context resolved from a seasonal CWL clan registry/player mapping layer instead of assuming home FWA clan. WAR battle-day FWA WIN clan headers show a DB-backed ⚠️ warning with the current clan star count while below 100★. The snapshot keeps current membership separate from event-owned WAR/RAID/CWL context, while GAMES keeps its lifecycle state but still uses current membership for clan ownership.
- CWL now has parallel persisted owners for live/prep rounds, ended round history, and planner state so `/todo cwl`, `/cwl activity`, and `/cwl ...` commands stay DB-first when persisted state exists. `/cwl activity` reads persisted activity and CWL history without external API calls; `/cwl camping` reads observed membership-duration history owned solely by `AllianceClanMembershipInterval`.
- `/reminders` now supports preview-first create/list/edit flows with FWA+CWL clan targeting, persisted reminder configs, and background scheduler dispatch with dedupe fire logs.
- Reminder deliveries now send plain-text Discord messages so inline user mentions actually notify, with whole-line overflow splitting capped at 3 messages.
- Unlinked tracked-clan member alerts use dedicated persistence instead of `BotSetting`, support one guild-level alert channel with tracked-clan log fallback, and expose `/unlinked list` for current unresolved FWA plus active CWL members.
- Staging mirror sync now includes the runtime-owned CWL round/history tables plus CWL planner tables so `/todo cwl` and `/cwl rotations` render consistently against mirrored prod data. CWL sheet import reads public published sheet URLs without Google Sheets credentials, while export uses writable Google Sheets auth.
- War-mail and match embeds use consistent effective-state color mapping for BL/MM/FWA/unresolved states.
- Notification and posting flows include operational logging controls (`/bot-logs`, `/say`, telemetry report + schedule commands).
- `/bot-logs type:clan-goals` configures live-war, canonical war-end, and scheduled-sync clan-goal notification routing with clan-log, clan-lead, clan-chat, generic bot-log, custom, or disabled destinations; `enable:clan-chat channel` resolves each clan's destination from its persisted `TrackedClan.chatChannelId`, skips clans without one, and never falls back to another route. It defaults to disabled and only uses `channel` for custom routing. Goal notifications remain non-pinging. Scheduled-sync zero-deviation eligibility is captured from immutable ACTUAL readiness snapshots at the sync boundary and delivered with sync-scoped idempotency.
- `/bot-logs type:sync-retrospective-clan enable:clan-lead channel` posts one retrospective per clan per sync to that clan's leader channel; disabled by default (see [command reference](docs/commands.md)).
- `/bot-logs type:sync-retrospective channel:<channel>` or `enable:bot-log channel` enables automatic public retrospective output after every `ClanPointsSync` participant has a canonical ended war. It is disabled by default, does not backfill syncs completed before enablement, and uses the same summary/dropdowns as manual `/sync retrospective`; `enable:false` disables it.
- `/bot-logs type:bases-checked`, `type:mail-posted`, and `type:mail-confirmed` independently route FB-020 accountability notifications. All default to each tracked clan's clan-lead channel and support clan-log, clan-lead, generic bot-log, custom channel/thread, or disabled routing. Bases notifications report the actual user acknowledgment; mail publication notifications distinguish initial publication from legitimate resend and link the published mail; manual mail confirmation notifications remain distinct from actual mail publication and link the checklist when available.
- FWA stats and operations commands include canonical persisted `/fwa weight-health` reads from `FwaClanCatalog.weightSubmitDate` populated by the FWAStats `Clans.json` feed, plus its toggleable Weight Submission Zones view and `/fwa weight-alert` per-clan configuration, compliance checks, and layout management. The health view keeps the operational 7/30-day buckets; the zones view is a separate derived 4/6-week FWA timing/zone view, not an authoritative admin assignment. These commands no longer scrape the HTML weight page or require cookie authentication; the legacy age command and `/fwa weight-cookie` were removed, while `/fwa weight-link` remains unchanged. Enabled weight-alert policies are evaluated after fresh catalog syncs and use durable per-clan/date delivery state; routing remains on `TrackedClan` and mirror/staging runtimes do not send.
- `/potion calc type:<builder|research|pet|clocktower> time-left:<duration> [num-pots:<1-100>] [boost-remaining:<duration>] [helper-level:<1-12>] [helper-next-in:<duration>]` statelessly estimates upgrade completion timing or recommends the minimum additional potion count and returns a compact ephemeral embed. Builder's Apprentice levels 1-8 and Lab Assistant levels 1-12 recur for 1 hour every 23 hours; helper work is additive to potion speed, and `boost-remaining` accounts for real-world time left on an already-active boost.
- FWAStats feed ingestion is DB-backed (`FwaFeedSyncState`, `FwaClanWarsWatchState`, related current-state tables) with bounded scheduler cadence.
- Autorole can apply Discord roles and ClashPerk-style nicknames from linked accounts, permanent FWA tracked-clan membership, and guild-managed autorole rules. When configured, both role-scoped and guild-wide/scheduled refreshes use the same live, validated current-season CWL clan rosters for the CWL clan role, resolve PlayerLink rows in bulk, and fail closed before mutations on incomplete data. The role-scoped path is limited to CWL-role holders and eligible users; it does not perform player lookups, unrelated FWA refreshes, unrelated role reconciliation, or nickname updates. Without a configured CWL role, guild-wide behavior is unchanged.

## Quick Start
```bash
npm install
npx prisma migrate deploy
npm run build
npm start
```

## Native composition reference diagnostics

FB-002 P3 includes a read-only native candidate inspector. It requires explicit evaluation and era-window parameters plus an explicit source mode:

```bash
npm run diagnose:heatmap-ref-native -- --evaluation-at 2026-11-21T00:00:00.000Z --era-start 2026-11-01T00:00:00.000Z --era-end 2026-11-30T23:59:59.999Z --fixture path/to/fixture.json
# Or use the explicitly requested local persisted-source diagnostic:
npm run diagnose:heatmap-ref-native -- --evaluation-at 2026-11-21T00:00:00.000Z --era-start 2026-11-01T00:00:00.000Z --era-end 2026-11-30T23:59:59.999Z --db
# Or read immutable WarMembers observations and quality revisions as-of the cutoff:
npm run diagnose:heatmap-ref-native -- --evaluation-at 2026-11-21T00:00:00.000Z --era-start 2026-11-01T00:00:00.000Z --era-end 2026-11-30T23:59:59.999Z --retained-observations
# Or run the aggregate, read-only cohort qualification audit:
npm run diagnose:heatmap-ref-native -- --evaluation-at 2026-11-21T00:00:00.000Z --era-start 2026-11-01T00:00:00.000Z --era-end 2026-11-30T23:59:59.999Z --cohort-audit
```

The report is versioned and fail-closed. The retained-observation mode processes the complete window and selects the newest usable 50-player roster per clan as-of the explicit cutoff, stepping back only past clean rosters with the wrong member count, and refuses same-time ambiguous or malformed-available coverage. Rosters whose clan weight submission is older than 30 days with no observed weight change are excluded as stale. Only clans present at the latest catalog sync contribute to targets. A roster first seen earlier stays usable when new source evidence confirms it inside the window, without changing its weight dates. Publication requires a window of exactly 30 days. The opt-in cohort audit adds coverage of the whole active FWA catalog with one category per clan, TH19 counts, the effect of excluding age-unknown clans, accuracy checks (independent target recalculation, half-sample stability, hidden-weight estimation baseline), selection-stage exclusions, band summaries, and diagnostic threshold sensitivity; it does not approve or activate a qualification policy. Add `--replay` to evaluate an earlier cutoff without catalog submission dates (automatic for cutoffs over 24 hours old; replay results cannot be published). Add `--compare-evaluation-at ISO` to `--cohort-audit` to compare coverage and composition between two replayed cutoffs; `--max-moved-accounts` sets the warning threshold (default 3). Repeated identical polls are not independent samples. It revalidates stored 50-position member rows and reuses the shared RAW/deferred/estimated inference precedence. It does not publish references, alter settings or scheduler state, call feeds, contact Discord, or make composition recommendations. Fixture results carry an explicit synthetic marker and are not real-world support evidence. Retained observations still lack exact upstream-war binding and source-generation proof; their authority therefore remains `UNKNOWN_UNVERIFIED` even when diagnostic bands are supported. Native candidates remain separate from the active legacy HeatMapRef v1 contract. See [FB-002 P4d-1d cohort qualification audit](docs/diagnostics/fb-002-p4d-1d-cohort-qualification-audit.md).

## Deployment Model
Production and staging are designed for a droplet-based container deployment. The deployment guide records staging as decommissioned in an operator observation dated 2026-11-14; its present state has not been verified.

When provisioned, production uses `POLLING_MODE=active` and owns upstream pollers/schedulers. A staging deployment uses `POLLING_MODE=mirror` with guarded prod-to-staging runtime snapshot sync to avoid duplicating upstream polling. Current host state and staging availability are unverified. Near-zero-downtime deploy behavior, Prisma migration downtime handling, and health-gated promotion are documented in [Deployment and Install Links](docs/deployment.md). Health endpoints are built into the app, and the droplet observability stack is documented in [Observability](docs/observability.md).

FB-028 off-host runtime compilation and the immutable production release path are implemented. A SHA-bound runtime is built and attested in GitHub Actions, independently retrieved and validated, then selected and delivered through the existing SSH receiver under separate delivery and activation authorization. See [deployment evidence and boundaries](docs/deployment.md#fb-028-release-evidence-checkpoint-2026-12-20) for the latest exact-main Actions checkpoint and remaining limits. The workflow evidence proves the tested build, artifact, wrapper, and deployment paths; it does not by itself establish current live VM health, backup freshness, or release approval for another promotion.

A separate, opt-in [owner console](docs/runbooks/owner-console.md) process lets the platform owner read and save the platform feature policy without the bot running. Its server setup is prepared, not applied.

## Documentation
- [Setup and Environment](docs/setup.md) — install the hosted Dusk bot in a server or configure a self-hosted instance.
- [Commands Reference](docs/commands.md)
- [Command Access and Permissions](docs/permissions.md)
- [Deployment and Install Links](docs/deployment.md)
- [Observability](docs/observability.md)
- [Dusk REST API](docs/api/README.md) for the command directory, FWA layouts and protected Rising Dawn member context. See [historical FWA archive coverage](docs/api/fwa-war-archive.md) for the private audit reads.
- [FB-028B-3d-2 immutable runtime lifecycle](docs/diagnostics/fb-028b-3d-2-immutable-runtime-lifecycle.md)

## Native Tickets (in progress)

`/ticket` configures guild-specific ticket types, opening panels, staff roles and a restricted transcript channel ([#2202](https://github.com/tonykslee/ClashCookies/issues/2202)). Opening private ticket channels, staff claiming, closing with text-only transcripts, configurable `!` commands with delayed closing, and ticket search are implemented. They are enabled in local development, and in production only behind the default-off `NATIVE_TICKETS_PRODUCTION_ENABLED` flag for [pilot testing](docs/ticket-production-pilot.md); elsewhere published panels are marked unavailable. See [docs/commands.md](docs/commands.md), [ticket closing, privacy and test setup](docs/ticket-closure.md) and [ticket commands and search](docs/ticket-shortcuts-and-search.md).

Recruitment-enabled ticket types keep one live applicant checklist in the opening welcome message. It tracks account evidence submission and staff approval, requires an explicit BL type or **No preference** before **Done**, and summarizes successfully recorded clan welcomes. Staff review decisions remain bound to each submitted revision; the checklist does not imply clan placement. See [recruitment onboarding](docs/ticket-closure.md#recruitment-onboarding-and-screenshots).

Typed `!` shortcuts ([#2346](https://github.com/tonykslee/ClashCookies/issues/2346)): `!th10`-`!th19` post the current canonical `RISINGDAWN` layout link, `!<clan>` (for example `!rr`) a tracked clan's link, `!welcome<CLAN>` (for example `!welcomeRR`) the guild's `welcome-template` ticket command inside an open ticket, and `!help` lists what a member can use. They are case-sensitive, answer through the existing `messageCreate` listener, are managed with the `prefix:*` targets in `/permission` (layout and clan links are Administrator-only until granted), and every recognized attempt can be audited with `/bot-logs type:prefix-commands`. See [commands](docs/commands.md), [permissions](docs/permissions.md) and [ticket shortcuts](docs/ticket-shortcuts-and-search.md#welcome-shortcut-welcomerr).

## Autorole Nickname Templates
Autorole nickname sync can render Discord nicknames from linked Clash accounts during `/autorole refresh`. The recommended ClashPerk-style template is:

```text
{player} | {trackedClans}
```

Example rendered nicknames:

```text
Elrond ♣️ | RR
Elrond ♣️ | RR | GB | RD | SE | TWC
```

Enable it with:

```text
/autorole config set apply_nicknames:true nickname_template:"{player} | {trackedClans}"
```

Supported tokens are `{player}`, `{tag}`, `{th}`, `{clan}`, `{clanTag}`, `{clanShort}`, `{trackedClans}`, `{discord}`, `{username}`, and `{role}`. `{trackedClans}` includes distinct permanent FWA tracked-clan short names from eligible linked accounts, de-duped with the primary account clan first. Nicknames are cleaned up when tokens are missing and capped to Discord's 32-character nickname limit. Unicode emoji can render in nicknames; custom Discord emoji markup does not render in nicknames.

Nickname exclusion roles are configured with `/autorole config set nickname_exclude_role:"<@&123456789012345678>, 234567890123456789"`. The list is replaced each time, and `none` or `clear` as the sole value removes every saved exclusion role. Members with a nickname exclusion role keep normal autorole role reconciliation, but nickname template rendering is skipped; stale tracked-clan suffixes are cleaned on the next scheduled or manual `/autorole refresh`.

The bot needs Discord **Manage Nicknames** and must be above the target member in role hierarchy to change nicknames. Role application still requires **Manage Roles** and role hierarchy above the managed roles. Tracked clan roles imply the family role, and either a clan role or the family role suppresses the visitor/non-member role.

## Development
See [CONTRIBUTING.md](CONTRIBUTING.md) for development guidelines and architecture documentation.
FWA command internals are split under `src/commands/fwa/` helper modules to keep `Fwa.ts` orchestration-focused and unit-testable.
Run `npm run seed:fwa-layouts` after migrations when you want to upsert the canonical layout seed rows.
Droplet deploys use cached Yarn dependency volumes and only rerun locked installs when `package.json` or `yarn.lock` changes. The immutable release path starts the exact prepared compiled runtime through the deployment wrapper; ordinary container restart does not compile TypeScript or regenerate Prisma. `yarn start` remains the local/manual build-and-start command.

## FWAStats Feed Ingestion (Phase 1)
Endpoints wired:
- `https://fwastats.com/Clans.json`
- `https://fwastats.com/Clan/<clan-tag>/Members.json`
- `https://fwastats.com/Clan/<clan-tag>/WarMembers.json?warNo=1`
- `https://fwastats.com/Clan/<clan-tag>/Wars.json`

Intentionally omitted:
- `https://fwastats.com/Weights.json` (not part of this ingestion phase)

Current-state tables:
- `FwaClanCatalog`
- `FwaPlayerCatalog`
- `FwaClanMemberCurrent`
- `FwaWarMemberCurrent`
- `FwaClanWarLogCurrent`
- `FwaFeedSyncState`
- `FwaClanWarsWatchState`
- `FwaFeedCursor` (distributed sweep cursor state)

Cadence defaults and cost controls:
- `Clans.json`: every 6 hours
- tracked-clan `Members.json`: every 15 minutes (minimum source freshness respected)
- `WarMembers.json`: distributed sweep ticks every 15 minutes with bounded chunk size/concurrency
- The active 30-minute activity-observe cycle reconciles linked-player `PlayerCurrent` state: tracked-clan departures are immediate, stale external/clanless/unknown rows use a 60-minute freshness gate, and no more than 100 extra linked-player refreshes run per cycle; current tracked members are not fetched twice.
- tracked-clan `Wars.json` watch: 5-minute cadence only inside active per-clan windows, starts 5 minutes before sync time, stops once update is acquired
- optional global `Wars.json` sweep: disabled by default, configurable and chunked
- command paths remain DB-first; `/compo state mode:war`, `/compo state mode:actual`, and `/compo place` read persisted feed-backed state instead of relying on hot-path sheet reads
- FB-002 P2 keeps legacy HeatMapRef rows backward-compatible while validating the additive normalized bucket projection before target-dependent compo output; historical references remain displayable with truthful warnings, and unsupported TH19 targets remain UNKNOWN
- `/compo place` now includes an explicit in-message refresh button that refreshes ACTUAL tracked-clan current-member/weight state plus live CoC member counts before rerendering from persisted data
- `/compo place` replacement suggestions cover full clans: same weight-band fillers, inactive and unlinked members plus any account whose swap raises the composition score, with leadership signals kept separate from that score; `Show replacements` defaults to a prioritized shortlist and can filter by clan, replacement type, or 30-day violation count
- `/compo place` keeps persisted ACTUAL observations independent from recommendations: every tracked clan has a factual row, roster coverage requires fresh, coherent `CLAN_MEMBERS` sync evidence, and recommendations come from the shared native reference (disabled by default, no legacy fallback). Large results are split into bounded pages, at most one placement embed per Discord message
- FB-002 P4d-1b retains immutable WarMembers observations from the existing active-feed sync path. The parent envelope identifies one distinct semantic clan/player/position/Town-Hall/raw-weight roster and its quality/completeness fields are first-seen historical facts, not the latest or authoritative eligibility decision. Versioned source-quality evidence revisions retain meaningful parser/quality corrections without creating another semantic sample or multiplying attack-only changes; future P4d-1c candidate evaluation must consider those revisions, so an earlier conflict cannot permanently disqualify a roster when later valid evidence exists, and later clean evidence never erases the contradiction. Repeated unchanged fetches remain one semantic sample. Zero direct weights remain unresolved rather than malformed, source authority stays explicitly unknown, and native references are never published or activated. Use `npm run diagnose:fwa-war-observations -- [--clan-tag #TAG] [--limit 20]` for bounded read-only counts, newest quality revisions, and fingerprints. Historical-war identity, source-declared totals, and FWA classification remain superseded requirements for observation capture; structural validity, discard visibility, deterministic deduplication, and raw/deferred/estimated provenance remain safeguards for any future candidate work.
- `/compo state [mode:actual|war] [visibility:private|public]` renders compact state text beside the full PNG and keeps actionable missing/partial-data warnings visible. Private remains the default; public state messages allow shared `Refresh Data` clicks with independent five-minute ACTUAL/WAR cooldowns across all users, guilds, and dashboard messages. Rejected clicks are ephemeral and leave the existing dashboard unchanged.

Manual/dev operations (script tooling):
```bash
npm run sync:fwa-feeds -- status
npm run sync:fwa-feeds -- run --feed=clan-members --tag=#2QG2C08UP
npm run sync:fwa-feeds -- run --feed=clan-wars --tag=#2QG2C08UP
npm run sync:fwa-feeds -- run-global --feed=clans
npm run sync:fwa-feeds -- run-global --feed=war-members
npm run sync:fwa-feeds -- watch-status --tag=#2QG2C08UP
```
