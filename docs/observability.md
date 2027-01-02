# Observability

## Production backup monitoring — 2026-11-14 operator checkpoint

The independent [production backup readiness roadmap](roadmaps/production-backup-readiness.md) and [backup runbook](../ops/backup/README.md) govern backup activation. The operator configured an external Healthchecks.io `ClashCookies Production Backup` check for UTC cron `15 2 * * *`, with paired HTTPS POST success and `/fail` URLs stored only in root-owned `/etc/clashcookies/backup.env` (0600). A harmless `/log` POST and a simulated failure POST from the restricted backup account both returned HTTP 200; the operator confirmed corresponding events and receipt of the failure email. The check was reported **paused** afterward.

**Updated 2026-11-15 operator evidence (supersedes the historical 2026-11-14 limitations above):** A separately authorized corrected manual runner completed encrypted daily and Sunday weekly B2 objects, delivered a real Healthchecks.io success ping, and the operator received a real missed-schedule email while the timer remained disabled. An earlier encrypted daily archive was independently retrieved and restored into disposable PostgreSQL 17. Independent B2 expected-object/freshness monitoring, unattended scheduled success, recovery-key disaster retrieval, and release readiness remain unverified. The timer remains disabled; the service is inactive after the completed run. Do not infer that the new daily/weekly objects were independently restored. Never issue a success ping merely to clear a test failure or claim a backup occurred.

**Historical deployment caveat:** Uptime Kuma and Dozzle were previously preserved, while staging and Netdata were retired. That snapshot is retained as migration evidence only. The active observability configuration is VictoriaLogs-only; do not recreate the retired services.

## Historical participation backfill

The one-time operator utility emits bounded, structured lines with the prefix `[membership-participation-backfill]`. Per-war lines include guild, sync, clan, canonical war ID, action, archive/reconstruction/existing/planned counts, the compatibility `expected_team_size` field (derived from distinct canonical participant tags when the roster is complete), projected coverage, and reason codes. The summary includes selected syncs, canonical FWA candidates, validated/dirty point evidence, exact-tuple canonicalization and stale-ID repair counts, unmatched/ambiguous tuple counts, planned rows, unreconstructable rows, COMPLETE/PARTIAL/UNKNOWN projected rosters, skips, and conflicts. `canonical_roster_complete`, `canonical_roster_unreconstructable`, `missing_canonical_participants`, and `malformed_participant` explain roster completeness decisions. The backfill is all-or-nothing per canonical war: incomplete or malformed archives plan no participation inserts. Dry runs perform no writes; apply mode prints a post-write verification summary against the derived canonical roster count.

ClashCookies currently uses two observability layers:

1. Internal app observability
2. External droplet observability

## Internal App Observability

The application itself provides:

- structured startup, poller, and scheduler logs
- always-on CoC queue priority logs for interactive vs background dispatch
- telemetry aggregate tables and scheduled Discord reports
- health endpoints for liveness and readiness

Built-in health endpoints:

- `/livez` for process liveness
- `/healthz` for readiness

Readiness returns HTTP `200` only when:

- every expected Discord shard is `Ready` (not only `client.isReady()`, which stays true after a fatal shard close)
- process startup in `ready.ts` has finished (otherwise `reason: "starting"`)
- the database probe succeeds within 2 seconds
- the process is not shutting down (`reason: "shutting_down"`)

When the Node process receives `SIGTERM` or `SIGINT`, it fails readiness, stops taking Discord events and Dusk API requests, clears scheduler timers, waits up to 6 seconds for running work, then closes the Discord and database clients and exits `0`. The container entrypoint runs migrations before replacing itself with Node using `exec`; this ensures the runtime process receives the container stop signal. A 9.5 second hard deadline exits `1`. `[runtime] event=shutdown_drain_timeout` reports abandoned work. A reminder send that fails during shutdown leaves its exact `FAILED/errorMessage` claim marker intact and logs `[reminders] event=send_interrupted`; the corrected application retries it after the 2 minute claim lease. A rollback to the previous application version can read the unchanged schema but treats this marker as a terminal failure and will not retry it; restore the corrected version to resume delivery. A crash after Discord accepts the message but before `SENT` persists can still produce a duplicate after Discord's short nonce-dedupe window.

Configured by environment:

- `HEALTHCHECK_ENABLED`
- `HEALTHCHECK_HOST`
- `HEALTHCHECK_PORT`
- `HEALTHCHECK_LIVE_PATH`
- `HEALTHCHECK_READY_PATH`

The optional [Dusk REST API](api/README.md#limits-and-telemetry) logs one `[dusk-api] event=request` line per request and records API timing under namespace `dusk_api`. The protected `members_me` operation also rolls up unavailable Discord, link or profile sources on partial responses. Request IDs and fixed source labels allow correlation without recording member identifiers, credentials or payloads. API telemetry is independent of health and readiness.

Internal telemetry surfaces:

- `/telemetry report`
- `/telemetry schedule set`
- `/telemetry schedule show`
- `/telemetry schedule disable`
- `/telemetry schedule run-now`

### Application log levels

App-owned log lines are normalized to stable level tokens. The helper retains
its historical `dozzleLogger` name for compatibility; no Dozzle runtime is
required or provisioned.

- `fatal`: boot-blocking or process-ending failures
- `error`: failed command, job, API, or database operations
- `warn`: recovered failures, skipped work, stale config, slow waits, retry exhaustion
- `info`: startup milestones, readiness, command invocation/completion, scheduler lifecycle, successful side effects
- `debug`: routine scheduler summaries, telemetry success samples, config and payload summaries
- `trace`: high-volume loop churn such as CoC queue enqueue and dispatch events

Representative examples:

- `[info] [startup:login] start ...`
- `[warn] [coc-queue] event=degraded_delay ...`
- `[debug] [telemetry-v2] ...`
- `[trace] [coc-queue] event=enqueue ...`

Filtering by `level` hides high-volume trace chatter while keeping startup,
command usage, scheduler milestones, and important side effects visible.

Owner decision (2026-12-12): keep useful `debug` and `trace` diagnostics available in
production; there is no blanket production level filter. Reduce volume under #2323 by
aggregating redundant events at the source while preserving diagnostic fidelity.

### User-activity reminder scheduler failure containment (FB-026)

The active-only `user_activity_reminder_scheduler` keeps its existing immediate startup run and 60-second interval. Both automatic entry points attach a local rejection handler that emits one bounded `[remindme] event=automatic_cycle_failed` record with `scheduler`, `trigger` (`startup` or `interval`), and a sanitized/truncated `failure_code` (for example, `P2024`). The handler contains the automatic rejection; directly awaited `runCycle()` calls still reject so callers and tests can observe the failure. The cycle's existing `finally` guard release, queue-skip handling, poll-job `started`/`succeeded`/`failed` reporting, and safe status-write isolation remain unchanged. No immediate retry is added; the next ordinary interval is the recovery opportunity.

Delivery claims remain durable before external dispatch. If Discord accepts a reminder and the follow-up delivery-state persistence fails, the claimed `(rule,event)` identity is not dispatched again when a later cycle observes the existing claim. This preserves the existing at-most-once delivery limitation across the dispatch/persistence window rather than attempting an unsafe retry. Mirror and staging ownership boundaries remain enforced by the ready listener, which starts this scheduler only for active polling.

### FWA composition reference containment

HeatMapRef rebuild summaries must distinguish supported, partial/excluded, and unavailable evidence. The shared rebuild helper reports explicit exclusion codes including `unsupported_th19`, `roster_size`, `missing_weights`, `no_reference_band`, and `unresolved_effective_weights`. Ordinary legacy eligibility exclusions do not block a replacement when another supported roster remains; the supported cohort may publish with partial evidence. An effective TH19 exclusion is different: it blocks global publication even when supported rosters exist, because the legacy schema cannot represent that evidence safely. A source set with no qualifying evidence, or no source rosters, is also blocked. Existing rows remain intact and seed-only data is never labeled freshly validated.

The scheduled checkpoint records a blocked evaluation with its actionable reason and reason code (`th19_integrity`, `no_qualifying_evidence`, or `no_source_evidence`), preserves the prior `lastSuccessAtIso` and content hash, and treats the cycle as terminal until the next sync cycle. A genuine unchanged rebuild requires current supported evidence and records `no_op` success semantics. Manual evaluation uses the same blocked/success distinction and may be explicitly retried; scheduled polling does not repeatedly mutate a blocked cycle. Ready-time diagnostics log only an actual evaluation, with bounded exclusion summaries; not-due and already-handled ticks remain quiet.

Blacklist sample generation reuses the same effective-weight containment and reports skipped reason codes. Blacklist profile aggregation requires `rosterSize=50`, raw nonnegative integer bucket counts, and an exact bucket sum of 50 before normalization. Malformed or incomplete samples are rejected, never clamped or truncated; if no complete samples remain, existing blacklist profile rows are preserved.

Downstream contract: the physical global `HeatMapRef` table has one versioned integrity/provenance record in `BotSetting` under `heatmapref_reference_integrity`; the guild-scoped checkpoint remains scheduler cadence/attempt metadata only. A successful replacement writes the rows and matching SHA-256 content hash in one PostgreSQL transaction under a transaction-scoped advisory lock. Each evaluation also persists a unique generation/fencing token in its pending record; finalization rechecks that token under the same lock and a superseded evaluation fails before publishing rows or changing provenance. The pending marker is conservative: initial rollout, an in-progress evaluation, malformed/missing provenance, or unreadable evidence withholds target use as UNKNOWN. A global blocked record persists across new sync cycles, running/failed checkpoints, manual evaluations, restarts, guilds, and unscoped reads until a genuinely safe supported success or no-op validation records `validated`. Readers require the version, strict timestamps, valid hash, and a hash match against the actual rows used for target calculations; a mismatch fails closed. Blocked, malformed, missing, or unreadable provenance withholds retained rows from target projection while factual observed composition, vacancies, and filler availability remain visible; target deltas, deviation, readiness, automated zero-deviation goals, placement, replacement surplus, and fill recommendations remain UNKNOWN/unavailable. Historical `/compo heatmapref` rows remain viewable with a truthful warning. Seed/upsert and mirror writers do not write provenance; mirror-side missing provenance and independently changed rows therefore fail closed. Complete database unavailability cannot provide an atomicity or fencing guarantee and is reported as an operational failure rather than a successful validation.

P4a placement/replacement telemetry and rendering must preserve this distinction: persisted ACTUAL observations, `CLAN_MEMBERS` sync-state-backed roster evidence/coverage, target availability, placement eligibility, and replacement evaluation availability are separate facts. Complete-count authority requires a `SUCCESS`/`NOOP` `FwaFeedSyncState` row with ordered nonfuture timestamps, configured cadence freshness, a matching row count, and a content hash bound to the exact persisted roster snapshot; source adapters reject missing identities, malformed/discarded rows, contradictory declared counts, and over-capacity payloads before the sync owner records success. FWA and CoC writers hash the canonical rows read back from their transaction, preserve source-specific fields, verify persisted coherence before NOOP, and do not publish a superseded attempt. Stale, partial, contradictory, missing, same-cardinality-changed, or discarded member evidence remains visible but fails closed. Replacement outcomes are classified as evaluated-with-candidates, evaluated-empty, unavailable, or partial; empty contexts and empty arrays are not a complete availability signal. Unsupported TH19 input, incomplete/missing roster coverage, lower-confidence fallback weights, and invalid reference provenance may retain bounded factual rows but cannot emit target-derived deltas, surplus recommendations, or healthy/no-candidate claims. Discord factual rows are field/embed-bounded and retain every clan's status; `/compo place` delivers one page embed per message with requester-owned navigation so the aggregate 6000-character message limit is not exceeded. Diagnostics remain aggregate and must not include player details or private Discord response bodies.

Bounded read-only production verification plan (not executed): read the global `BotSetting` value `heatmapref_reference_integrity` and, separately for each configured guild, read scheduler checkpoint keys `heatmapref_rebuild_state:<guild>`; read current FWA roster members and source timestamps for configured clan tags; derive effective weights with the shared helper and record TH19/exclusion reasons; read persisted `HeatMapRef` rows (`sourceVersion`, `refreshedAt`, bands, counts) and blacklist samples (`createdAt`, `confidence`, `rosterSize`, raw counts); then compare dry-run supported/excluded evidence to the global integrity record, persisted reference timestamps, and downstream UNKNOWN behavior. Limit the review to the latest current snapshot plus bounded persisted reference/sample rows, with no writes, rebuilds, seeds, backfills, repairs, or spreadsheet access.

P2 adds a bounded `[heatmapref-resolver]` read boundary. It records only aggregate state (`verified`, `missing`, `invalid`, or `unavailable`) and allowlisted failure codes (`child_delegate_missing`, `child_query_failed`) or bounded validation reasons such as incomplete coverage, extra bucket, parent-child mismatch, or invalid band continuity; raw database exception text is never logged and target payloads are never logged. The nine legacy child targets must be present, explicit, nonnegative, unique, and exactly equal to the hash-validated parent columns. A missing normalized delegate or failed child read retains factual parent observations but never reuses v1 provenance to authorize targets. A future bucket identifier is representable but is treated as an unexpected extra in the v1 profile until a new provenance version and source-approved profile exist. Migration/backfill completion is not emitted as validation, and a blocked record is never cleared by schema, seed, mirror, or reconciliation alone.

Scheduled native regeneration (#2296) logs one `[heatmapref-native]` line per state transition (`status`, `cycle` id, `mode`, `attempt`, `reasons`, `gate_policy`, `duration_ms`), plus `tick_failed`, `evaluation_error`, `approval_audit_unreadable` or `alert_failed` errors. The cycle id is derived from the sync time, so logs and `regen-status` output are private operator diagnostics. When a cycle ends held, rejected or failed, one generic message goes to the primary guild's bot-log channel at the next 00:00 or 12:00 UTC, without cycle id, reasons or times. Operator commands: `npm run native-reference -- regen-status`, `regen-mode --mode <disabled|evaluate_only|publish> --confirm`, `regen-approve-hold --cycle-id <id> --review-id <id> --confirm` (both ids come from `regen-status`). Local measurement on synthetic data (421 clans, compiled code, standalone process, local PostgreSQL, 4 cores, 3 runs each): at 4,395 observations an evaluation tick took 2.8-3.1s and a publishing tick (evaluation plus revalidation) 5.3-5.8s, peak RSS 419-444MiB; at 12,630 observations 6.1-6.3s, 12.0-12.2s and 474-545MiB. The same process used 107MiB before any work. The longest event-loop stall was about 0.6s at both sizes. Production host cost and the effect on the sync jobs have not been measured; check memory headroom and measure in `evaluate_only` before enabling publication.

### Automatic sync-status lookup

`/sync post status` and `/sync spin status` emit one bounded `[sync-status] automatic_lookup` event for automatic discovery. The event records the guild, resolution result (`active`, `expired`, `deleted`, `missing`, `unavailable`, `format_mismatch`, `no_active_tracked_announcement`, or `stale_saved_pointer`), selected root identity/status, saved-pointer identity, and whether the saved pointer matched the DB-selected root. Discord permission, temporary API, and format failures preserve `TrackedMessage`; only a definitive missing-message response may mark the tracked root deleted. Message contents and unbounded exception text are not logged.

### Sync Spin Status leader-account button

The persistent `My Leader Accounts` button emits bounded `[sync-leader-accounts]` events with `STARTED`, `SUCCESS`, `FAILURE`, and `INVALID_CONTEXT` outcomes. Success records only clan count, matched-account count, page counts, and duration; failures record a bounded reason/code and duration. The flow reads tracked sync metadata and performs one bulk persisted roster/`PlayerLink` lookup for the clicking user. It never logs player names, tags, links, account details, or ephemeral response content, and it does not call live CoC APIs or write state.

### Tracked-clan leaders view

`/clan list display:leaders` emits bounded `[tracked-clan] event=leaders_refresh` lines for manual refresh lifecycle (`STARTED`, `SUCCESS`, `PARTIAL`, `FAILURE`, or `SKIPPED reason=mirror_mode`). Events contain only displayed and failed counts; player names, links, and Discord message content are not logged. Initial leaders rendering is DB-first and performs no CoC/FWAStats request. Manual refresh uses the interactive CoC queue with bounded clan concurrency, deduplicates normalized tags across registries, and preserves persisted results with explicit freshness labels when a clan refresh fails. Mirror mode remains read-only, preserves the persisted freshness state, and does not call CoC.

### FWA weight-alert delivery

The existing FWA Clans.json scheduler invokes weight-alert evaluation only after a fresh catalog sync reports `SUCCESS` or `NOOP`. Delivery is failure-isolated from feed synchronization and uses the durable `FwaWeightAlertDelivery` row keyed by clan and persisted `weightSubmitDate` for claims, retries, and terminal `SENT` state. Bounded `[fwa-weight-alert]` events include `cycle_complete`, `cycle_skipped`, `routing_missing`, `rep_role_ping_skipped`, `delivery_sent`, and `delivery_failed`; cycle events contain aggregate counts, while per-event lines identify the affected clan and destination without logging message content. The evaluator bulk-reads enabled `FwaWeightAlertConfig` rows, `FwaClanCatalog.weightSubmitDate`, and `TrackedClan` routing; it does not perform FWAStats HTTP work. Missing or invalid rep-role validation is logged and the reminder proceeds without a role mention.

Only an active runtime may send to the configured `TrackedClan.leaderChannelId` and mention its configured `TrackedClan.leadRoleId`. Mirror and staging runtimes skip delivery, and there is no separate alert timer, scheduler, or `BotPollJobStatus` entry.

### Layout expiration-alert delivery

`LayoutAlertSchedulerService` runs an immediate startup cycle and then one active-production cycle per hour. Mirror, staging, development, and unknown runtimes skip the timer and send path. `LayoutAlertDeliveryService` evaluates `LayoutRecord.lastConfirmedAt ?? submittedAt`, requires complete canonical Discord provenance, and claims independent DM and CHANNEL rows keyed by the immutable freshness anchor. Default-channel routing is resolved at send time from the canonical post guild's typed `layout-alerts` setting; missing routing has no generic fallback. A final layout/config re-read can supersede a stale episode or leave a policy-changed delivery retryable.

### Roster lifecycle reconciliation

`RosterLifecycleSchedulerService` runs one startup cycle and then every 60 seconds in active production only. It selects only OPEN/ACTIVE rosters with non-null `endsAt <= now`, conditionally transitions each due `Roster` row to CLOSED, and refreshes the tracked roster post from DB-backed state. Mirror, staging, development, and unknown runtimes do not close rosters or edit Discord posts. Bounded `[roster-lifecycle]` events include `scheduler_started`, `cycle_complete` counts (`due`, `closed`, `closure_failed`, `refreshed`, `refresh_skipped`, `refresh_failed`), `post_refresh_skipped`, and `post_refresh_failed`; one Discord refresh failure is isolated from other due-roster closures. The `roster_lifecycle_scheduler` `BotPollJobStatus` row reports the display name, 60-second interval, runtime guard outcome, and actionable failure state.

### FWA checklist automatic refresh

The existing `fwa_match_checklist_auto_post_scheduler` also evaluates current-sync Mail and Bases checklist posts for a durable 15-minute refresh cadence. It records the attempt, completion, and six-hour safety-stop state in checklist-owned tracked-message metadata, so restarts do not replay a due interval. Each cycle establishes a background CoC queue context. When Mail lookup evidence is unavailable, a prior row is reused only after exact CurrentWar context-key and sync-identity validation; successful live updates and verified war transitions are never replaced by the baseline. Bounded `[fwa-checklist-auto-refresh]` events include `guild`, `sync_identity`, `view_type`, `message_id`, `result`, `reason`, `unresolved_count`, and `changed`; checklist baseline diagnostics include `guild`, `clan`, `view`, `sync_identity`, and one of `lookup_unavailable`, `previous_identity_matched`, `previous_identity_mismatch`, `previous_row_missing`, or `verified_war_transition`. Logs do not include full checklist bodies. Mirror and staging runtimes do not refresh, and an Unknown Message target is marked deleted so it is not retried.

Manual checklist button refresh uses bounded `[fwa-checklist-manual-refresh]` events with `guild`, `message`, `view`, `phase`, `duration_ms` when available, `outcome`, and `reason`. The `prepare` phase covers the tracked-message read and checklist state build and is capped at 30 seconds. The `apply` phase gives the existing tracked-message refresh write a separate 30-second user-visible wait; a timeout does not cancel that write or release its per-guild/message guard until the original promise settles. Events include `started`, `duplicate`, `prepare_timeout`, `prepare_failed`, `apply_timeout`, `apply_completed`, `apply_failed`, and `expired`. Manual diagnostics never include message bodies or unbounded error text.

Mail checklist completion is event-driven: `checkedClanTags` in `TrackedMessage` metadata is authoritative. Ordinary refreshes, automatic refreshes, opponent/match updates, and incomplete reaction-cache observations preserve that set. Only a matching non-bot reaction add changes one clan to checked; a matching remove clears it only when the remaining human reaction count is authoritatively zero. `[fwa_checklist_reaction_observation]` with `action=preserve_completion` means the remove could not be resolved safely. Tracked-message diagnostics distinguish `initial_cas`, `reconciliation_cas`, `reconciliation_failed`, and edit/recovery phases; a CAS conflict merges concurrent checked-tag changes instead of applying last-writer-wins.

FWA mail preview and final confirmation emit bounded `[fwa-mail-gate]` reason-code events for blocked sends. `reason=match_type` means the active match type is still inferred, `reason=outcome` means FWA WIN/LOSE is still unresolved, `reason=war_identity` means the exact current-war identity or revision changed during revalidation, `reason=permissions` means the requester is not authorized, and `reason=duplicate_mail` means an up-to-date or in-flight lifecycle claim already exists. Manual WIN/LOSE selections remain transient revision drafts until the existing final confirmation and are never treated as fresh points-site evidence.

Bounded `[layout-alert]` events include `cycle_complete` aggregate counters (`configs`, `eligibleLayouts`, `eligibleTargets`, `claimed`, `sent`, `failed`, `deduped`, `retryDeferred`, `recentClaims`, `superseded`, `unknownFreshness`, `notDue`, `missingRouting`, `skipped`), `delivery_sent` identifiers, `delivery_failed` with target/attempt/failure code, `routing_missing`, `episode_superseded`, and `cycle_skipped`. Logs do not include raw Clash links, full message bodies, temporary image data, or unbounded exception text. The five-minute claim lease and six-hour failed retry delay prevent normal replay, while the unavoidable Discord-accepted-before-`SENT` commit window remains bounded by the retry policy.

## CoC request queue fairness (#2287 R4)

The shared CoC queue sends one request at a time. Interactive requests go first, but while background work is waiting it receives one dispatch after every four interactive dispatches, so sustained command demand cannot hold pollers until they expire. `COC_REQUEST_QUEUE_INTERACTIVE_BURST` changes the four. Request spacing, the single in-flight request, stale-task skipping and 429 backoff are unchanged by this. The cost is that commands issued while pollers are waiting can take up to about a quarter longer. `tests/cocQueueWorkload.test.ts` compares this with strict priority on a synthetic workload; set `COC_QUEUE_WORKLOAD_REPORT=1` to print the measurements. They are not production measurements.

At most 1000 interactive reads wait at once (`COC_REQUEST_QUEUE_MAX_INTERACTIVE`); further ones fail with `CoCQueueFullError`, logged as `event=queue_full`. Background reads are not limited. An interactive read whose caller set `freshnessDeadlineMs` is dropped unsent once that time passes (`event=interactive_skipped`). Interactive reads time out after 5 s and background reads after `COC_API_REQUEST_TIMEOUT_MS` (15 s by default).

A 429 or 503 with `Retry-After` (seconds or date) stops new requests until that time; repeated answers extend the one pause (`event=provider_paused`). While more than 10 s of it remain, waiting and new interactive reads fail at once with a 503-shaped error; background reads wait. Queue status reports `degraded` during a pause or maintenance. A maintenance 503 (`event=maintenance_started`) fails every waiting and new read with the same 503 and sends one probe every 30 s (`COC_REQUEST_QUEUE_MAINTENANCE_PROBE_MS`, or `Retry-After`) until the API answers (`event=maintenance_ended`). A rejected Dusk key logs `event=key_rejected` and reaches callers without an HTTP status, so it is never mistaken for a private war log or a wrong player token. Clash errors are copied without the request, key or player token.

Each dispatched read records two timings: its queue wait (`coc_queue` `interactive_wait` or `background_wait`) and the provider's response time (`coc_provider`, by operation). Neither carries a tag.

Every read needs a queue context (`runWithCoCQueueContext`: priority, source and, for scheduled work, a deadline). Without one it is refused before any request with `COC_QUEUE_CONTEXT_MISSING:<operation>`. Timers, web requests and Discord component collectors start outside any context and must set their own; `tests/cocQueueContextCallers.test.ts` checks files that own a timer or server. Any such error in telemetry is a code defect, not a provider fault.

## Server clan collection

The 15-minute pass over server-listed clans reports to the `server_clan_evidence_cycle` row of `/bot poll-status` and logs one `[guild-clan] event=run` line, also when there was nothing to read. Row metadata counts each source (`war`, `cwl`, `members`) as:

- `answered`: the game answered, including "no war now" and "not in CWL".
- `unavailable`: there is nothing to read, because the war log is private or the clan does not exist. Not a failure.
- `failed`: no usable answer, part of it was missing, or it could not be stored. The usable part is kept; the missing part stays unknown and never becomes zero. A regular or league war counts only when both lineups list as many different players as its reported size (a league war in preparation too; a regular war is not collected before battle day). Otherwise what is stored stays as it was, including the league days already counted for each player. Other examples are a member without a donation count, an attack without its result, and a CWL round that was announced but whose war the game did not return. A finished regular war with such an attack stays in progress, so nobody is shown as having missed it.

Any failure makes the pass `failed` (`partial: war_failed=… clans=…`, with up to 10 `failedClanTags`). A pass that ran out of time (`clans_deferred=n`) or did not yet know its servers (`joined_servers_unknown`) is `skipped`. `lastSuccessAt` therefore moves only when every read was answered or unavailable.

A pass stores what the game shows now: the current or just-ended regular war, CWL rounds the league group still serves, and member counters. The first sighting of a member is a baseline, so donations and active days before it stay unknown. A stored CWL round that cannot be read again is kept until a newer round takes its place after its end.

## Player collection cycles (#2287)

Scheduled Todo player refreshes run in chunks of 25 with no delay between chunks. The shared CoC queue still provides request spacing, interactive-first dispatch, stale-task skipping and 429 backoff. The first war poll after startup does not block other schedulers.

**Startup notification fence.** After a restart, war-dependent notifications are held until this process has reconciled the relevant war: a successful live war fetch in the same poll cycle that was persisted (WAR), or a persisted CWL refresh in which every round could be read (CWL). Each scheduler decides readiness before reading its candidates, so a clan reconciled mid-cycle is released on the next cycle. CWL clan reminders also need a Todo snapshot rebuilt since reconciliation. It covers clan reminders, `/remindme` WAR and CWL rules (which also need a Todo snapshot rebuilt since reconciliation), base-swap DM reminders, bases checklist reminders, and the match checklist auto-post (every polled clan in the guild). Nothing is claimed while held, so a later cycle sends it if it is still due; a clan reminder whose catch-up window closes first is not sent late. RAIDS and GAMES reminders are unaffected. A clan whose fetch keeps failing stays held, as does that guild's checklist auto-post. The fence is process-local.

**Cycle status.** `activity_observe_cycle` and `war_event_poll_cycle` record `idle` (succeeded) only when nothing failed or was left out. Any failed player request or substage records `failed`; a cycle that only skipped or deferred work (overlap, queue backlog, stale background task) records `skipped`. A CWL refresh keeps the clans it could read and reports the others, so the war poll records `cwl_clans_failed=n` as failed and `cwl_clans_deferred=n` as skipped. A linked tag the API reports as not found (404) is not a failure: scheduled refreshes retry it with a delay that doubles from 30 minutes to 24 hours, and on-demand refreshes always request it.

**Request counts.** `attempted` reached the CoC API and ends as `succeeded`, `failed` or not found (`notFound`, `not_found_count`, `refresh_not_found`). `deferred` was never sent. Reconcile batch-limit and retry-backoff deferrals are expected and do not change cycle status: a capped cycle is `succeeded` with `coverage.complete=false` in poll metadata (`coverage_complete=false` in the summary log), with `deferredByBatchLimit` and `deferredByRetryBackoff` counts.

**Membership.** A live clanless observation is not refilled from older Todo or roster data, and an older observation cannot replace a newer live `PlayerCurrent` row, including under concurrent writes and first inserts (`event=superseded_write_skipped`). Each observation is dated when its API response arrives. Retry backoff is process-local and resets on restart. `/accounts` tracked-roster precedence is unchanged.

**Production verification** (after an approved release, compare with the same window before it):

| Check | Existing telemetry | Expected |
| --- | --- | --- |
| Cycle duration | `activity_observe_cycle_summary duration_ms`; `/bot` poll status start/finish for the war poll | Well under the configured interval |
| Overlap skips | `[poll-cycle] event=overlap_skipped` per job | Near zero |
| Collection coverage | `activity_observe_cycle_summary outcome` and `player_requests_*`; `event=war_event_player_refresh_complete`; `event=linked_player_current_reconcile` | Failed and deferred counts explainable; backoff stops the same tags filling each batch |
| Queue pressure | `event=war_event_player_refresh_deferred`; `[coc-queue] event=background_skipped`; `coc_queue` interactive wait | No sustained increase |
| Rate limits | `[coc-queue] event=rate_limited` (HTTP 429) | No increase |

## CWL historical-member persistence (#2323)

Filter `component:cwl-state event:tracked_cwl_persist phase:history_members`.
The `status=complete` record is emitted after commit and includes
`compared_round_count`, `unchanged_round_count`, `replaced_round_count`,
`deleted_row_count`, `inserted_row_count`, and `duration_ms`. The row
counters are the database-reported effects of the committed replacement.
Each attempt reads the observed round days for the event and clan in one
query. An empty set of observed rounds needs no member query.

Per-round success records are replaced by these phase totals. The
`status=retry` and `status=failed` records include the last block, elapsed time,
attempt count, and sanitized error. Retry and failure records carry no
committed counters. Historical-member row timestamps describe writes and
remain stable on identical replay. Seasonal CWL mapping ranks current persisted
evidence above history. Among historical rows, the highest round day wins.
On an equal day, the existing earlier-time preference uses the exact
event/clan/day header's `CwlRoundHistory.sourceUpdatedAt`. Equal round day and
equal header observation time still have no defined cross-event or cross-clan
tie-breaker.

## Home Away sync alerts

The existing scheduled-sync scheduler runs the Home Away alert lifecycle as a failure-isolated sibling. Useful bounded lifecycle events include:

- `[home-away-sync-alert] schedule_created` for a newly persisted randomized fire time
- `[home-away-sync-alert] evaluated` for a due HomeRoster evaluation and recipient count
- `[home-away-sync-alert] delivery_failed` for a claim failure classified as retryable or terminal
- `[home-away-sync-alert] completed`, `schedule_cancelled`, and `schedule_expired` for terminal lifecycle transitions

Logs contain identifiers, counts, status, and failure codes; schedule lifecycle logs may include operational epochs, but never DM bodies. Exact sync timing is not exposed in Discord. The immutable message content and delivery claims remain in the alert tables for restart-safe auditing; mirror mode only copies those rows.

At runtime, the app installs a console shim so existing app-owned `console.*` call sites are normalized without changing their structured fields.

Queue observability now includes:

- interactive vs background CoC queue depth in runtime status/logs
- queue wait timing telemetry for interactive and background CoC work

- stale background skip counts and logs
- degraded-delay and 429 recovery logs from the shared CoC pacing owner
- bounded `[raids-overview]` history and dependency summaries with clan/request counts, successful/empty/failed history counts, failure codes, selected weekend, defender metadata duration, layout-mark lookup duration, and defender-upgrade lookup duration; `[raids]` overview completion/failure events include source, clan count, selected weekend, outcome, and total command duration
- CoC requests use an abortable bounded request timeout that starts when a task begins HTTP execution after queue dispatch; queue wait is reported separately, so normal raid-overview pacing cannot create false network timeouts, and timeout failures retain the existing API timing/error taxonomy
- autorole scheduler cadence decision logs with `guild_id`, `cadence_anchor_started_at`, `next_due_at`, `current_time`, `interval_minutes`, and `cadence_reason`; completed scheduled guild runs anchor the cadence, manual refreshes do not reset it, failed scheduled runs do not reset it, and overdue scheduled runs still dispatch with a fresh CoC queue deadline
- autorole run lifecycle logs with persisted `run_id`, `guild_id`, `run_scope`, `run_trigger`, `scope_target_id`, and final `status` so refresh outcomes are visible without inferring trigger correctness from telemetry
- configured CWL autorole live-membership logs such as `event=cwl_role_roster_loaded`, `event=cwl_role_roster_failure`, `event=live_clan_fetch`, and `event=refresh_start` include scope, live/persisted membership source, roster fetch count, failed clan tags, candidate/member counts, role mutation counts, and elapsed time; failed or inconsistent live rosters are fail-closed before mutations and do not emit per-member fetch noise
- guild-wide autorole member hydration `event=member_hydration` (only when the member cache is incomplete or a previous bulk request did not return a full list) reports `outcome` (`complete`, `incomplete`, `failed`, `rate_limited`, `shared_in_flight` with `shared_outcome`, `skipped_cooldown`), `duration_ms`, `bulk_request_count` (0 or 1 gateway requests), guild/initial/cached member counts, `coverage_complete` (verified from the returned list, not cache size), `fetched_count` on a returned fetch, `retry_in_ms` during cooldown and `error` on failure. Targeted fallback request counts stay on `event=refresh_member_source_summary`
- autorole member state is written per member for role/nickname changes and failures, and in batches of up to 200 for skipped/no-op members (flushed before a run completes or fails). A batch write failure fails the run. A process crash can lose up to 199 buffered rows, or all 200 rows of a batch that was sent but not committed; a later run writes them again. `event=member_state_flush_failed` (WARN) appears only when the flush made while handling another error also fails
- autorole refresh passes end with `event=member_pass_summary` (`run_id`, `run_trigger`, `status=completed|failed`, candidate/processed/evaluated/applied/unchanged/failed/excluded/missing member counts, role and nickname change counts, `skip_reasons` as `reason:count`, `duration_ms`, `evaluate_ms`, `apply_ms`; `failed` is WARN and means the pass stopped early or its final state flush failed, with `abort_stage=evaluate|apply|persist|persist_batch`). `processed_count` counts members with an outcome; `state_written_count` counts member-state rows in writes that succeeded (missing members have no row). `failure_reason` is redacted, single-line and truncated. A throw during a member's evaluation, apply or immediate state write logs a WARN `event=evaluate outcome=error stage=…` with `run_id` and `user_id`; a failed batch write names no member. Scheduled guild runs emit per-member `event=evaluate` only for changed or failed members, with `run_id`, `outcome`, roles, nickname status and `failure_reason`; unchanged and excluded members are counted in the summary and emit no `event=evaluate`/`event=skip` line. Manual and targeted (user or role) refreshes still log every member, so run one to inspect an unchanged or excluded member; the last persisted reason is also in `AutoRoleMemberState.lastError`
- war-event producer logs such as `war_event_player_refresh_plan`, `war_event_player_refresh_chunk`, `war_event_player_refresh_stagger`, `war_event_player_refresh_deferred`, and `war_event_player_refresh_complete`
- maintenance-window notices from active war polling, routed to the typed `/bot-logs type:maintenance` channel when configured and otherwise to the generic bot-log channel; dedupe state is persisted per guild by `MaintenanceWindowService`
- automatic sync retrospective reconciliation emits compact `[retrospective-auto-post]` events: `event=delivered` is INFO with guild, sync, participant, channel, and message identifiers; completed-before-enable suppression is DEBUG; incomplete/terminal/disabled skips are DEBUG; unavailable destinations are WARN; and claim, render, send, or delivery-state failures are ERROR. It runs inside the existing scheduled sync reconciliation loop and does not emit one INFO line per polling cycle. Candidate skip lines are emitted on first occurrence and when the reason changes, and the cycle summary (with `skip_<reason>` counts) is emitted when it changes or the cycle delivers, suppresses, or fails, so a missing summary means unchanged state rather than a stopped scheduler. That comparison state is in memory and resets on restart.
- FB-020 accountability delivery emits bounded `[fwa-accountability]` diagnostics for claim, missing/inaccessible destination, delivered, failed, expired-claim, finalization-unknown, and ambiguous Discord delivery outcomes. Durable rows are keyed by guild, event type, normalized clan, and authoritative event identity: bases/manual checklist confirmations use complete current-war identity when provable and suppress notification for incomplete sync-only identity, while mail publication uses the successful Discord channel/message pair so legitimate resends remain independently loggable. Notification failures never roll back the source checklist or mail state; ambiguous and post-send-finalization uncertainty is fail-closed as `UNKNOWN`, and retry acquisition only considers `FAILED` rows.
- automatic sync all-spun delivery emits bounded `[sync-all-spun]` events. `event=evaluation_incomplete` is DEBUG with the distinct claimed and participating clan counts plus `invalid_child_identity_count`; `event=delivery_revalidation_failed` is DEBUG with a bounded reason code when the canonical root, participant snapshot, or active claim coverage changes; `event=delivery_suppressed` is DEBUG for a concurrent or already-terminal `SyncEvent`; `event=delivered` is INFO with guild, root message, exact sync time, participating-clan count, destination channel, and announcement message identifiers; routing, root ownership, metadata, expiry, and non-production skips are WARN/DEBUG as appropriate; and evaluation, claim, Discord-send, or delivery-state failures are ERROR. The one-minute tracked-message recovery pass emits `event=recovery_summary` only when it delivered, suppressed, or failed work. The delivery payload is the plain text `all spun`; logs do not include claim users, message bodies beyond that fixed value, or reaction timestamps. Mirror and non-production runtimes do not send.
- sync reaction history emits bounded `[sync-reaction-history] event=transition_recorded` DEBUG lines only after a current-state ADD/REMOVE transition and transaction commit, with guild, canonical root message, actual message, exact metadata sync time, observation phase, action, and clan tag. Failures emit a bounded `transition_failed` ERROR without Discord user identifiers or reaction payloads. `observedAt` is bot observation time; `eventOrder` is sequence allocation order only and must not be treated as commit order, verified Clash search timing, or a Discord event ID.
- CWL event-resolution and persistence logs such as `event=event_resolution_unresolved`, `event=event_resolution_collision`, `event=event_war_tags_attached`, `event=clan_current_event_changed`, `event=tracked_cwl_persist`, and `event=tracked_cwl_season_roster_reconcile`
- finalized war-plan history logs such as `event=evaluation_completed`, `event=evaluation_failed`, `event=evaluation_terminalized_non_fwa`, `event=evaluation_claim_unavailable`, `event=evaluation_canonical_reset`, `event=evaluation_reactivated`, `event=evaluation_claim_lost`, and `event=reconcile_complete`, which should include `guild`, `war_id`, `clan_tag`, `status`, `violation_count`, `attempt`, `duration_ms`, and `failure_code` when applicable
- final war-end persistence should keep the canonical history/enrollment transaction boundary silent on success and only emit follow-up logs after `WarLookup`, participation, and finalization steps complete
- FWA tracked-war roster summaries such as `event=tracked_war_roster_sync` and `event=war_members_tracked_roster_refresh`, which show the exact current-war identity that was stamped onto the derived tracked roster after each successful WarMembers fetch
- Matchup evidence capture (#2297, only when `FWA_MATCHUP_CAPTURE_ENABLED=true`): `[fwa-feed] event=matchup_sighting` is logged only when a run starts (`INSERTED`) or ends (`SEALED`) with its seal reason, and `event=matchup_sighting_failed` (warning) when a capture failed without affecting the roster sync. Extensions are not logged.
- active FWA sync resolution emits bounded `[sync-cycle] event=active_resolve` outcomes for exact, derived, ambiguous, terminal-schedule, and conflict decisions; these include guild, reason, and counts rather than points-site payloads, so local chronology failures remain visible while stale external data cannot silently rewrite `SyncCycle`
- internal point estimates emit at most one bounded `[points-estimate] event=resolve` line per resolver call, identifying the selected provenance (`validated_same_war`, `history_reconstruction`, last-known, or unavailable) and reason. The typed result coverage is authoritative for projection safety; the reason is diagnostic only. Fetch time alone is not post-war balance evidence, and the history writer's website-derived `pointsAfterWar` is not a numeric proof. A successful fetch after canonical war end cannot establish whether the overwritten balance is pre-war or post-war; without a retained pre-war anchor or independently verified post-war balance, the resolver retains it only diagnostically. Baseline lifecycle ambiguity, unresolved-baseline termination, checkpoint/result disagreement, absent balance anchors, absent baseline history, unverified actual-outcome or checkpoint provenance, opponent-history absence, and sync conflicts remain diagnostic conditions rather than implicit current-balance claims. `/fwa match` may render a complete same-sync pair as explicitly labeled persisted/projected points/outcome while the website is stale; resolver `isEstimate` remains provenance metadata and does not authorize treating that fallback as current website evidence. A complete, exact-war, same-sync, projection-safe pair may additionally provide an inferred FWA outcome for mail eligibility, but it never authorizes estimated points, bypasses inferred-match-type/manual-confirmation/live-identity/final-send gates, or creates a write. The resolver performs scoped, baseline-bounded read-only database queries, no points-site work, and no database writes, and estimate logs do not present an estimate as confirmed current-matchup evidence.
- bounded `[fwa-mail-outcome]` diagnostics identify whether a rendered WIN/LOSE came from confirmed current-war state, validated current website evidence, a safe persisted projection, or remained unresolved. They are emitted only when the source/signature changes for the same stage, guild, clan, and war, so routine refreshes do not produce per-poll info noise.
- Partial FWA point display reuses the bounded `[points-estimate] event=resolve` provenance diagnostics; it does not emit a new per-clan or per-refresh telemetry stream. Last-known/history-incomplete and unavailable participants remain diagnostic labels and never appear as inferred outcome sources.
- todo snapshot WAR owner resolution logs such as `event=todo_war_owner_resolution_summary` and `event=todo_war_owner_resolution_ambiguous`, which summarize live-verification outcomes and surface ambiguous multi-clan matches when stale roster state needs correction
- alliance membership interval collection logs such as `[alliance-membership-history] event=reconcile_cycle`, which provide one bounded per-cycle summary with `monitored_clans`, `fwa_rosters_reused`, `cwl_only_fetches`, `failed_clans`, `observed_players`, `opened`, `refreshed`, `transferred`, `departed`, `tracking_stopped`, `ambiguous`, and `duration_ms`; failed interval transactions are logged as `event=reconcile_cycle_failed` and do not abort the rest of activity observation
- membership tenure analytics emits a bounded `[membership-streak] event=bulk_resolution` summary for guild/player/boundary counts plus `cwl_neutral_boundaries`, `cwl_neutral_players`, `cwl_candidates_rejected`, `cwl_ambiguous`, `bl_mm_accepted`, `bl_mm_rejected`, and `bl_mm_conflicting`; `bl_mm_accepted` records verified continuity proofs only—BL/MM never increments S/A. One `[membership-streak] event=historical_canonicalization` aggregate reports validated/dirty point, exact-tuple recovery, stale-ID, unmatched/ambiguous tuple, canonical-history, and negative-coverage-uncertainty counts; active-war roster identity/read failures, BL/MM evidence read failures, and CWL continuity read failures are WARN-level and fail closed, with no player-level roster payloads logged.

### Dusk memory attribution (M1, #2259)

When explicitly enabled, the runtime emits bounded `[memory-attribution]` idle and scheduler-workload records. Idle means no workload instrumented by this service is active; it does not mean the whole process is inactive. Records contain process RSS, V8 heap used/total, external memory, array-buffer memory, aggregate Discord cache cardinality, existing application-cache cardinality, CoC queue depths, before/after deltas, sampled within-workload maxima, and workload-specific overlap counts. RSS is the process envelope; heap total includes heap used; array buffers may be included in external memory. These categories are intentionally not additive. Diagnostics are disabled by default; no payloads, identifiers, heap snapshots, new tables, or optimization policy changes are part of M1. The reproducible non-production procedure and current evidence are in `docs/diagnostics/dusk-memory-attribution.md`.

CWL alliance activity logs should stay structured and compact. The active read-only report emits one bounded summary such as `[cwl-alliance-activity] event=activity_summary` with `season`, `cwl_clans`, `resolved_events`, `pre_fwa_clans_covered`, `pre_fwa_accounts`, `cwl_participants`, `both`, `fwa_only`, `cwl_only`, `post_fwa_clans_covered`, `duplicate_reconciliations`, and `duration_ms`. It must not log or imply external API work, and it does not emit view/page/guild counters.

CWL camping logs should stay to one bounded invocation summary: `[cwl-camping] event=report_summary` with `guild_id`, `season`, `tracking_coverage`, `interval_rows`, `attributed_accounts`, `campers`, `unattributed_accounts`, `currently_camping`, `overlap_reconciliations`, and `duration_ms`. The service is read-only and emits no per-player success logs.

## VictoriaLogs evaluation and external observability

The checked-in Compose base describes configuration, not active production
state. Its default profile contains only the pinned VictoriaLogs single-node
service. Grafana remains an opt-in profile and is not enabled by the base
configuration; this base does not mount the Docker socket or configure
continuous Dusk log ingestion.

The latest dated operator checkpoint for [issue #2290](https://github.com/tonykslee/ClashCookies/issues/2290#issuecomment-7658810937)
reported VictoriaLogs ingesting logs and secure Grafana ingress activated on
2026-12-12. This records the verified state at that checkpoint; current live
service and ingress status have not been rechecked. The Compose defaults below
remain configuration defaults, and the checkpoint does not change the loopback
and SSH access instructions or Grafana's configured access allowlist. Owner
acceptance for GitHub sign-in, dashboard/Explore, and SSH recovery remained
pending at that checkpoint.

The current Docker `json-file` logging configuration remains authoritative for
Dusk recovery and rotation. This reviewed slice adds an independently optional
least-privilege host forwarder that invokes `docker logs --follow`; it does not
mount the Docker socket, tail Docker-managed files directly, or change the
Docker logging driver.

### Independent health watchdog

A repository-managed systemd timer (`ops/observability/watchdog/`, `ops/observability/scripts/health-watchdog.js`) checks the forwarder, VictoriaLogs, ingestion freshness, loss indicators and disk headroom independently of Dusk and the log pipeline, and separates application downtime from ingestion failure. Installation, notifications, rollback and limits are in the [observability watchdog runbook](runbooks/observability-watchdog.md). It is inactive until an administrator enables it.

### Pinned evaluation service

`ops/observability/docker-compose.yml` pins VictoriaLogs `v1.55.0` to the
verified Linux/amd64 image digest and binds its UI only to
`127.0.0.1:9428`. The container is read-only, drops capabilities, disables
swap for its 384 MiB container limit, and gives VictoriaLogs an internal
256 MiB memory budget. Search concurrency and duration are bounded.

The 14-day retention and 5 GiB disk setting is a cleanup threshold, not a
filesystem quota. VictoriaLogs may temporarily exceed it while old partitions
are removed. Acceptance must measure actual data-directory growth and preserve
the configured free-disk reserve.

### Complete operational-log forwarder

`ops/observability/scripts/stream-docker-logs.js` follows both stdout and stderr
from ordinary `docker logs --timestamps` output or Docker JSON log records and
forwards the complete application log message plus generic `key=value` fields.
It performs normalization only: timestamp, level, component, application name,
Docker stream, and numeric timing/count fields are made searchable. It has no
event allowlist and does not discard unknown operational fields, identifiers,
exception text, or command names. Discord IDs, player/clan tags, war/sync IDs,
and correlation IDs remain fields rather than VictoriaLogs stream labels.
The first application value for a repeated key stays searchable under that key.
Later values and application keys reserved by the collector are recorded in the
JSON string `structured_conflicts`. `source:docker-jsonfile` still selects
Docker input, and the original application `source` is searchable as
`app_source`. The complete application message remains available in `_msg`.

Partial lines are capped at 64 KiB. One batch of up to 100 records and 256 KiB
can accumulate while one request is in flight. If the next line cannot fit,
the forwarder pauses both Docker pipes and retains the unconsumed part of the
current chunk. It retries that line first once the pending batch starts, then
resumes the pipes. This preserves order within each pipe and leaves unread
data with the Docker follower and its existing source. Oversized, malformed,
and CLI diagnostic lines still produce counters without forwarding raw CLI
text. A Docker CLI close or error reconnects with `--since` set to the latest
consumed source timestamp. Docker may repeat records at that inclusive
boundary. `source_gap` and `ingest_loss` events and systemd stderr expose
failures. The legacy `dropped_busy` field remains available for comparison
with older releases.

Credential and private-payload protection belongs at the application source.
`src/helper/logRedaction.ts` is used by `dozzleLogger` for every application
console line and by `formatError` for exception summaries. It redacts actual
credentials, authentication material, explicit private message/payload fields,
including Bearer/Bot/Basic scheme credentials, credential-bearing URLs, PEM
blocks, and JWTs. `formatError` retains useful
message/code/status/HTTP/error-description details but does not serialize an
arbitrary response body. This avoids a second ingestion policy and keeps
VictoriaLogs useful for private operations.

Representative fidelity check:

```text
Before: [info] [interaction] stage=handler_run_done command=fwa subcommand=match handler=fwa.run guild=123 user=456 interaction=789 runId=789:abc durationMs=123
Before: [error] [interaction-error] stage=handler_run_failed command=fwa subcommand=match guild=123 user=456 interaction=789 runId=789:abc durationMs=123 error={"url":"https://discord.com/api/v10/interactions/789/secret-token/callback","responseData":{"private_message_content":"do-not-forward"}}
After:  [error] [interaction-error] stage=handler_run_failed command=fwa subcommand=match guild=123 user=456 interaction=789 runId=789:abc durationMs=123 error={"url":"https://discord.com/api/v10/interactions/789/[REDACTED_AUTH]/callback","responseData":{"private_message_content":"[REDACTED_PRIVATE_PAYLOAD]"}}
```

The `After` message remains searchable by command, Discord user, clan/player,
war, timing, and actual exception detail. The forwarder keeps the Docker
`json-file` source as the recovery record and only bounds in-memory batch size;
it does not create a second raw-log queue. A failed VictoriaLogs batch is
reported to systemd with its total and application record counts. The forwarder
does not replay uncertain writes. `unconfirmed_source_records` counts records
in batches without a complete successful response, so it can include records
already stored by VictoriaLogs. Compare against Docker logs to measure loss.

Example evaluation procedure, using the existing authorized Docker access. The
continuous unit is optional and is not enabled by this change:

```bash
node ops/observability/scripts/stream-docker-logs.js \
  --source=authorized-helper \
  --helper=/usr/local/libexec/clashcookies-docker-logs \
  --endpoint='http://127.0.0.1:9428/insert/jsonline?_msg_field=message&_time_field=timestamp&_stream_fields=app,level' \
  --since=1s

```

The forwarder does not write a sample file or retain a second raw-log queue.
Do not point this procedure at an unreviewed production log stream or expose
the ingestion endpoint. The systemd unit uses the fixed root helper and a
dedicated non-Docker-group identity; verify the helper, sudoers rule, checkout
path, and source-redacted application release before enabling it.

The disposable runtime round trip is path-gated into the existing GitHub-hosted
Linux `Real Docker lifecycle` job through
`ops/observability/scripts/accept-disposable-runtime.sh`. The script creates a
fresh synthetic Grafana password, unique project/ports and disposable volumes,
seeds source-redacted `accounts`/`todo` records through real Docker stdout and
stderr, queries Grafana's real datasource API using the provisioned panel
targets, and verifies source replacement/reconnect, restricted helper
allow/deny, no-data, and Grafana restart persistence. It must not be run on
OVH or a live host, never enables the host unit, and does not use
`docker compose down -v`.

### Private UI access and useful queries

Use an SSH tunnel, then open `http://127.0.0.1:9428/select/vmui` locally:

```text
ssh -N -L 9428:127.0.0.1:9428 clash-ovh
```

The following LogsQL searches use fields already emitted by the application and
retained by the normalization-only forwarder:

```logsql
{app="clashcookies"} level:error
| fields _time, level, component, stage, command, subcommand, user, guild, runId, durationMs, failure_code, _msg
```

```logsql
{app="clashcookies"} (level:warn OR level:error OR level:fatal)
| fields _time, level, component, stage, command, subcommand, user, guild, runId, durationMs, failure_code, reason, _msg
```

```logsql
{app="clashcookies"} (failed OR failure OR timeout OR error)
| fields _time, level, component, stage, command, subcommand, user, guild, runId, failure_code, durationMs, _msg
```

```logsql
{app="clashcookies"} source:docker-jsonfile component:interaction stage:command_outcome durationMs:*
| stats by (command, subcommand) count() as samples, max(durationMs) as max_ms
```

```logsql
{app="clashcookies"} source:docker-jsonfile component:interaction stage:command_outcome status:failed
| stats by (command, subcommand, errorCategory) count() as failures, avg(durationMs) as avg_ms
```

```logsql
{app="clashcookies"} (event:cycle_complete OR event:reconcile_cycle OR event:scheduler_started)
| stats by (component, event, job) count() as runs, max(_time) as last_seen
```

```logsql
{app="clashcookies"} (api OR fetch OR request OR 429 OR timeout) (failed OR error OR unavailable)
| fields _time, component, event, status, failure_code, duration_ms, _msg
```

```logsql
{app="clashcookies"} source:docker-jsonfile component:interaction stage:command_outcome (command:accounts OR command:todo) user:123456 guild:987654
| fields _time, stage, command, subcommand, user, guild, interaction, runId, durationMs, status, outcome, _msg
```

```logsql
{app="clashcookies"} (clan_tag="#ABC123" OR clan="#ABC123" OR player_tag="#PLAYER")
| fields _time, command, clan_tag, player_tag, war_id, sync_id, correlation_id, _msg
```

To correlate a log identifier, copy the emitted `correlation_id`, `war_id`, or
`sync_id` from a result and search it directly. These high-cardinality values
are searchable fields, never stream labels:

```logsql
{app="clashcookies"} correlation_id:<value>
| fields _time, level, component, event, command, correlation_id, durationMs, _msg
```

Every slash command also emits one bounded source record from the existing
`handleSlashCommand` lifecycle owner:

```text
[info] [interaction] stage=command_outcome command=accounts subcommand=root guild=987654321098765432 user=123456789012345678 interaction=111111111111111111 runId=111111111111111111:abc durationMs=42 status=completed outcome=handler_completed
```

This replaces the old option-bearing `[cmd]` diagnostic, so arguments,
usernames, and guild names are not duplicated into logs. `handler_completed`
means the handler returned; it is not a claim that every business side effect
succeeded. Compo's slow-handler watchdog remains a separate bounded diagnostic.

### Optional Grafana evaluation

Grafana is disabled by default through the `grafana` Compose profile. When
explicitly enabled, it is an independently stoppable UI over VictoriaLogs;
VictoriaLogs ingestion, storage, the built-in UI, Dusk, and backup monitoring
do not depend on it.

The optional service uses the official Grafana `13.4.0` image and the official
VictoriaLogs datasource plugin `0.35.0`, both pinned in Compose. It persists
Grafana data and dashboards in `grafana_data`, provisions the internal
VictoriaLogs datasource, binds only to `127.0.0.1:3000`, requires an owner-set
password file, and has a 512 MiB memory/swap ceiling. See
`ops/observability/grafana/README.md` for the owner-controlled password and
start/stop boundary.

Enable only for review:

```bash
docker compose -f ops/observability/docker-compose.yml --profile grafana up -d grafana
docker compose -f ops/observability/docker-compose.yml --profile grafana stop grafana
```

### Acceptance and rollback

Before enabling continuous ingestion in an evaluation environment, review the
complete operational records in the built-in UI and verify:

- command failures, user/clan/player/war/sync identifiers, timings, and actual
  exception details remain searchable;
- credentials, authentication material, explicit private payload fields, and
  arbitrary response bodies are absent from source logs and VictoriaLogs;
- scheduler events expose execution evidence without being presented as data
  freshness;
- API failures, queue pressure, and latency fields are searchable;
- source timestamps and unknown structured operational fields survive ingestion;
- the service stays within its in-memory batch bound and host headroom;
- restart persistence, cleanup-threshold behavior, and Docker json-file
  recovery are observed in a disposable evaluation;
- Dusk, PostgreSQL, backup scheduling, and the source fence are unchanged.

Rollback stops only the newly added VictoriaLogs and, if enabled, Grafana
containers. Do not use `docker compose down -v`, delete `grafana_data`, delete
`victoria_logs_data`, delete the retained Kuma data volume, alter Dusk’s Docker
logging, or restore a retired observability service.

### Forwarder-only rollout

The OVH observability activation updates the forwarder and the provisioned
Dusk Operations dashboard in one operator session. It restarts only the
forwarder. Obtain owner approval after review and exact-head CI. Stage the
reviewed forwarder and dashboard from the approved commit with their expected
SHA-256 digests. Use a root-owned, release-specific directory under `/opt`
for the staged files and rollback copy.

1. **Preflight on OVH.** Record UTC time and the Dusk, Grafana, and VictoriaLogs
   container IDs and start times. Read the effective forwarder command with
   `systemctl show victorialogs-ingest.service -p User -p MainPID -p WorkingDirectory -p ExecStart -p DropInPaths`.
   The live Node executable is `/opt/clashcookies-node24/bin/node` (v24.22.3).
   Run that executable with `--check` on the staged forwarder. Verify both file
   checksums, parse the staged dashboard as JSON and check UID
   `dusk-operations`. Use `docker inspect clashcookies-grafana` with a
   mount-only format to confirm the host directory mounted read-only at
   `/var/lib/grafana/dashboards`. The current host directory is
   `/opt/clashcookies-observability-52dc2f08/ops/observability/grafana/dashboards`.
   Save the read-only mounted dashboard's original host file outside the
   watched directory and record its checksum. Retain the original
   forwarder release and unit.
2. **Apply as the authorized operator.** Add a new release-specific drop-in
   under `/etc/systemd/system/victorialogs-ingest.service.d/`. Point
   `WorkingDirectory` to the staged release, clear `ExecStart` with an empty
   assignment, and copy the effective command with the staged script path.
   Retain `/opt/clashcookies-node24/bin/node`, the service identity, the
   authorized helper, the loopback endpoint and `--since=1s`. Run
   `systemd-analyze verify victorialogs-ingest.service`, then
   `systemctl daemon-reload` and read back the effective command.
   Capture the UTC time immediately before and after
   `systemctl restart victorialogs-ingest.service`. Atomically replace the
   dashboard JSON in the confirmed host directory using a temporary file
   beside the target and a same-directory rename. The mounted directory
   exposes the new file to Grafana's 30-second file provider. Read back the
   SHA-256 inside the running Grafana container with
   `docker exec clashcookies-grafana sha256sum /var/lib/grafana/dashboards/dusk-operations.json`.
3. **Verify the cutover.** Check the new forwarder PID, service health,
   memory and restart counts. Read the precise UTC journal from immediately
   before the restart through the new `source_connected`. Require the old
   process's `event=stopped` followed by a single new connection. Investigate
   `source_stop_timeout`, `source_gap`, `ingest_failed`, and `ingest_loss`.
   Match Docker and VictoriaLogs by full message and nanosecond source
   timestamp, including multiplicities. Compare a half-open window beginning
   at least 10 seconds before shutdown and ending at least 10 seconds after
   startup. Repeat after pending batches settle and emit aggregate counts
   only. The one-second startup lookback can overlap already ingested rows
   or leave a gap when the follower is offline longer than a second.
   Restart duration and a clean journal alone cannot establish coverage.
   Require zero missing and zero extra rows before marking cutover verified.
4. **Verify the dashboard and sustained coverage.** Using the authorized
   private Grafana session, read back the provisioned `dusk-operations`
   dashboard after the provider refresh. Check that **Last forwarded
   record** renders an actual latest timestamp in a populated window and
   no data in an empty window. Recheck the Dusk, Grafana and VictoriaLogs
   container identities and start times. Compare source coverage and loss
   counters over at least 30 minutes of ordinary traffic and a burst
   comparable to the 301-record incident. A window without such a burst
   leaves the production burst check pending.
5. **Rollback and evidence.** For an unhealthy forwarder, remove the specific
   new drop-in and reload and restart only that unit. For a dashboard
   regression, atomically restore the saved dashboard in the mounted
   directory and verify it after provisioning. Verify the restored files,
   service, dashboard and rollback boundary. For a coverage discrepancy,
   retain the Docker logs and record the exact missing or extra counts.
   A further restart opens another boundary, so reconcile a settled
   discrepancy before attempting data recovery. Request authorization for
   any missing-record replay and restrict it to confirmed missing records.

Read-only preflight on Dec 11 verified the runtime path and Grafana mount.
The last observed forwarder start was at 06:57:53 UTC. All 647 Docker records
from 06:57:35 through 06:58:15 UTC matched VictoriaLogs with zero extras.
This measures that restart of the deployed revision. The new revision's
shutdown and boundary checks remain part of production activation.

### Historical migration and retirement evidence

The former Kuma/Dozzle deployment notes and the #2246 retirement evidence are
historical records, not provisioning instructions. Netdata remains retired.
The retained Kuma data volume and prior host evidence are not deleted by this
repository change.

### Deployment-candidate diagnostics (FB-027)

The deployment procedure emits bounded `[deploy-prod]` records for attempt
identity, lock/reconciliation, resource admission, health admission and
monitoring, candidate/artifact phase status, timeout versus container exit,
and verified cleanup. Candidate and artifact logs are kept under the private
deployment diagnostics directory with bounded tails; they do not include
production env-file contents or credentials. A cleanup failure is an
operator-intervention condition, not a successful cleanup, and the next
deployment must reconcile or refuse the owned resource before preparation.

Resource admission records observed available memory, swap pressure, load per
CPU, host/cgroup PID headroom, and the configured policy decision. Missing,
malformed, contradictory, or unenforceable measurements fail closed. These
records are evidence about the host at admission time only; they do not
establish that the host can safely compile, and they must not be replaced by a
claim that additional timeout or swap is safe. Repeated production readiness
failures during preparation are recorded as a resource/health abort after the
configured consecutive-failure threshold. Container exit 124 (like 137) is
retained as an observed exit unless the wrapper itself recorded a deadline
status. Docker query failures are recorded as unknown rather than absence;
cleanup and reconciliation refuse ambiguous resources. SIGKILL and power loss
remain untrappable; the attempt journal only enables bounded next-start
reconciliation. The real-Docker lifecycle test is a required CI job; local
Docker-unavailable runs are not evidence of lifecycle coverage.

**Historical snapshot (2026-11-14, reconfirmed 2026-11-30):** Uptime Kuma and Dozzle were reported as running/preserved; Netdata and staging were retired. This is retained migration evidence only. The active Compose configuration is now VictoriaLogs-only and must not be used to recreate any retired service.

## Files and operational boundaries

- Compose evaluation service: `ops/observability/docker-compose.yml`
- Continuous optional forwarder: `ops/observability/scripts/stream-docker-logs.js`
- Fixed-scope host reader: `ops/observability/clashcookies-docker-logs` and
  `ops/observability/clashcookies-observability.sudoers`
- Optional systemd unit: `ops/observability/victorialogs-ingest.service`
- Source redaction: `src/helper/logRedaction.ts`, `src/helper/dozzleLogger.ts`, and `src/helper/formatError.ts`
- Optional Grafana provisioning: `ops/observability/grafana/`
- Grafana password is owner-controlled and never stored in the repository.
- Do not change Dusk’s Docker log driver or execute a production ingestion trial without separate approval.
- Dusk health remains `/livez` and `/healthz`; migration, backup, and deployment workflows remain separate.

## FB-028B runtime artifact validation measurements

The non-production Runtime Artifact Round Trip reports bounded validation measurements as JSON and in the workflow summary where available: elapsed validation/extraction time, archive bytes, extracted footprint bytes, estimated temporary disk bytes (`snapshot + extracted footprint`), configured compressed/expanded/header/metadata limits, and peak memory only when the host exposes a reliable measurement. These values describe the GitHub-hosted validation job and are not evidence that the live droplet has equivalent headroom.

FB-028B-2a additionally reports authenticated provenance only after the official GitHub CLI verifier has validated the archive subject. The authenticated envelope records the subject digest/size, repository and stable repository ID, source ref/SHA/event, signer workflow/revision, run/attempt, GitHub-hosted runner, platform, pinned image digest, predicate type, and whether run metadata was independently checked. Certificate claims are treated as authenticated; predicate fields remain workflow-controlled correlation data. Missing, conflicting, ambiguous, unsupported, or unavailable attestation evidence is a validation failure. A valid development envelope is deliberately rejected by the isolated production eligibility policy; no production authorization or delivery telemetry is emitted by this workflow.

FB-028B-2b-1 adds a non-production exact-selection observation: the exact run-attempt API response, source/head/PR correlation, run-scoped artifact ID/name, artifact-service ZIP digest/size, and inner runtime archive digest/size are recorded as separate boundaries. Selection output is explicitly non-authoritative; metadata-only selection is distinct from byte verification. The stable release identity owner is the typed provenance contract; independent authorization must bind that complete identity, including repository IDs, `refs/heads/main`, the main-push SHA, signer workflow/revision, run/attempt, both artifact identities, platform/image, and authorization context. Expiry, replay, retry, and recovery decisions are authorization outcomes, not artifact authentication outcomes. GitHub protected-environment approval is not treated as durable exact-artifact proof; the signed authorization-record alternative remains proposed and unavailable.

FB-028B-3a adds a versioned main-push candidate profile and a bounded handoff evidence record. Candidate records explicitly report `authoritative=false`, `productionEligible=false`, `authorizationRequired=true`, and `bearerCredential=false`, and retain the authenticated provenance and hardened validation measurements alongside the exact byte-verified selection. They are evidence for a later independent authorization decision, not production telemetry, trust-root input, or delivery success. The current workflow does not claim genuine candidate issuance locally, does not observe its own completed run, and does not emit production-delivery or activation events.

FB-028B-3b adds bounded diagnostics for owner-local exact-attempt completion proof, canonical independent-verification-context digest, authorization key/revision-policy binding, replay reservation, retained evidence completeness, and historical offline authorization re-verification. These are custody and verification outcomes, never production telemetry or activation signals. Candidate fixture regressions explicitly state when genuine main-push completion or OpenSSH delivery is unavailable; no synthetic result is promoted to authoritative evidence.

FB-028B-3 adds bounded retention telemetry through explicit inventory results rather than a background service: active/previous pointers, pending/reserved/in-flight/recovery-protected roles, retired candidates, unknown ownership, and dry-run versus executed GC are separate sanitized outcomes. Storage admission reports shared-filesystem free bytes/inodes and the aggregate bounded requirement; it does not expose paths, credentials, Docker inspection, or database contents. The readiness collector emits only `PASS`, `BLOCKED`, and `UNKNOWN`; it intentionally reports live VM health, scheduler singleton, installed-wrapper parity, trust custody, and current resource compatibility as UNKNOWN until separately authorized evidence exists. No retention or readiness result changes production eligibility.

FB-028B-3d-1 adds no operational activation telemetry. The retention-owned activation record is bounded and reports only sanitized phase, pointer-generation/recovery fence, exact runtime and preparation digests, and whether forward, delivery, or recovery replay proof is consumed; it never logs authorization envelopes, signatures, keys, runtime paths, Docker output, health payloads, database contents, or credentials. Intent phases and observed runtime outcomes remain separate facts, with observations bound to their exact phase subject. A successful pointer publication is emitted only by the durable transaction contract after independently bound isolated test-boundary health evidence; a phase label alone is not proof that a process stopped, started, or became healthy. Failed-candidate compensation and post-activation recovery remain separately authorized. Unresolved, ambiguous, or historically referenced operations remain recovery-protected and production remains `NO-GO`.

Validation failures are fail-closed and should include the rejected boundary: source input type, sidecar stability, pre-parser metadata/header bound, unsupported PAX or physical type, physical header checksum/padding, gzip/tar termination, manifest/checksum binding, entry contract/content digest, trusted destination-parent ownership/mode/identity, workspace descriptor identity, or extraction publication. The producer explicitly emits GNU tar; PAX global/local headers are rejected before `tarfile` dispatch, and Linux publication requires descriptor-anchored `renameat2(RENAME_NOREPLACE)`. Missing atomic no-replacement support is a validation failure. The validator uses a private descriptor-backed snapshot so pathname replacement or in-place source mutation after snapshot creation cannot change bytes consumed by later validation or extraction passes. Deterministic mutation and cleanup regressions live in the import-level test harness, not in environment-controlled normal validator execution. This is defense-in-depth against ordinary path races, not protection from a same-UID/root actor with access to the trusted ancestor or private workspace.

## FB-002 P4b calculation diagnostics

Composition calculation policy is identified by the immutable, deeply validated `legacy-v1` profile and its policy version inside code; this is diagnostic context, not reference provenance. The shared profile core validates original factual observations before aggregation, rejects contradictory calculation overrides and malformed generic reader values, checks safe count/weight/deviation arithmetic and missing-slot bounds, and centralizes unavailable projection construction so stale target deltas, scores, and recommendations cannot survive failed validation. Auto reports supported status only with finite deviation arithmetic and a safe resolved-plus-added total; Custom clears target-derived fields when its score is unavailable, while Raw retains its intentional null-score behavior. Member-count and unresolved-weight metadata are validated before both allocation and no-missing projection paths, and missing-slot execution is bounded to the 50-member roster contract. It keeps factual observations while reporting target-dependent results as UNKNOWN when normalized target evidence, global integrity, roster evidence, representative evidence, or profile coverage is unavailable. Generic profiles may provide an independent reference/count reader through every projection, scoring, and action-simulation path; advice diagnostics retain calculation identities, grouped swaps use a deterministic populated factual source, display deltas derive from calculation-space counts, display mappings are explicitly unambiguous, and Best Fit uses profile-derived upper bounds to add previously absent supported display buckets. Unavailable action evaluations are excluded from ranked alternatives. Diagnostic native profile/candidate artifacts remain non-authoritative and must never be logged or treated as active targets solely because they contain a profile name or populated counts. P4b does not add persistence, scheduler, source-ingestion, or native activation behavior.

The operator command `native-reference advice-status` also reports `similarShares` (roster count, 10th and 25th percentile, median and 75th percentile of each reference clan's similar share against the others), the live yardstick for the advice health labels. It is computed only on that command, never per request.

`/compo advice` reference decisions log `[compo-reference] status=ELIGIBLE generation=<id> fence=<n> age_days=<n> rosters=<n>` or `status=UNAVAILABLE reason=<code>` once per enabled request; a disabled switch logs nothing. A read failure logs at error level with `reason=reference_load_failed`, a switch change logs `event=activation_changed state=<enabled|disabled>`, and a failed returner lookup logs `[compo-advice] event=cwl_returners_unavailable`; a WAR summary that disagrees with its member rows logs `[compo-advice] event=war_snapshot_inconsistent clan=<tag>`. No player or weight data is logged.

## FB-002 P4c source-evidence diagnostics

`[fwa-feed] event=war_members_tracked_roster_refresh` now includes bounded source-evidence statuses for structure, completeness, direct weights, exact-war binding, source generation, and sorted reason codes. The evidence contract also distinguishes raw rows, ordinary parser-accepted rows, parser-rejected/discarded rows, and parsed rows ineligible for native evidence. These fields describe the fetch observation only; they do not authenticate the source, authorize a native target, or expose member payloads. Missing source-declared size/total is `UNAVAILABLE`; malformed rows, declared mismatches, invalid direct weights/positions, duplicate identities/positions, and contradictory opponents are `CONFLICTING`. Whole-source weight proof requires no parser-rejected rows, and completeness requires distinct player identities and exact positions with no discarded rows. The live source is expected to report exact-war and generation authority as `UNAVAILABLE` until an approved upstream proof and durable history owner exist. Persisted candidate generation remains read-only and reports UNKNOWN for the current source category.

## November 24 — Bases reminder acceptance and deployment evidence

- For FB-016, correlate `[fwa bases-check reminder]` candidate and scheduler records by guild, clan, war/sync, bucket and completion message identity. Existing reasons include `bases_completion_exists`, `bases_completion_exists_after_claim`, `bases_completion_exists_before_send`, and `completion_lookup_failed`; compare these with `reminder_sent`. A persisted acknowledgment is not independent base correctness. Verify completed and unchecked clans during a real sync after release; do not claim the historical incident was reconstructed from synthetic regression tests.
- For FB-015 diagnosis, compare `[sync-all-spun] event=evaluation_incomplete` claimed/participating counts and delivery records against the canonical root's persisted participant snapshot and active root/status-child claims; do not log private actor details. A single-clan denominator may be legitimate only if that is the complete authoritative participant set. Missing/malformed participant evidence requires investigation, not a blanket minimum-clan rule.
- For downtime diagnosis, use the live deployment log's actual OLD_SHA, NEW_SHA and mode selection. Repository main `5bdba1e4` included FB-020 Prisma changes, qualifying for the documented intentional downtime path. Non-migration builds should keep the old runtime active until build succeeds; live wrapper parity and actual health are separate operational evidence.

## FB-028B-3d-2 runtime lifecycle evidence

Lifecycle evidence is bounded and transaction-owned. It records phase subject,
release/preparation binding, runtime tree digest, actual container and image
IDs, process start incarnation, effective read-only mounts, external
configuration digest, and fresh health response digest/provenance. The health
server adds runtime identity fields only when the lifecycle binding variables
are supplied, preserving ordinary readiness output and Discord/database
semantics. `fixture` health is visibly distinct from `application` health
and does not prove Discord readiness, production eligibility, attestation, or
VM state. Logs and evidence never include secrets, authorization envelopes,
trust roots, replay contents, raw Docker output, or health payload contents.

Unknown, conflicting, stale, wrong-container, wrong-process, substituted-image,
ambiguous-stop, or incomplete-mount observations are recovery-required rather
than positive lifecycle signals. Automatic restart is disabled; explicit
committed-runtime restart emits refreshed identity-bound evidence only after
same-image and same-runtime verification. The production wrapper remains
unchanged and production remains `NO-GO`.

## `/fwa match` stage timings

Each alliance or scoped overview build records `command_stage` timings for command `fwa match`: `match_war_lookup`, `match_state_reads`, `match_clan_rows`, `match_points_wait` (the part of the row loop spent waiting for points pages) and `match_total` (`failure` status if the build throws). They cover overview builds, including those made for buttons and checklists, not the Discord defer or reply.

Live points pages for match rendering are limited to three in flight per process. A lookup started ahead of its row is used only for the same matchup, war and source sync, and is refetched once it is 90 seconds old. `tests/fwaMatchLatency.test.ts` benchmarks the build with stubbed dependencies and assumed latencies; set `FWA_MATCH_LATENCY_REPORT=1` to print it. The figures are not production measurements.
