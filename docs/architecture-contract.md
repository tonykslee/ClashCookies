# Architecture Contract (Do Not Violate Without Explicit Approval)

You must preserve these system flows unless I explicitly approve a redesign.

## System flow

War state:

TrackedClan
    ->
WarEventLogService / active poll loops
    ->
CurrentWar
    ->
ClanWarHistory
ClanWarParticipation
WarPlanComplianceEvaluation
WarPlanViolation
WarAttacks
WarLookup
WarEvent
WarMailLifecycle
ClanPostedMessage

Points state:

points.fwafarm
    ->
PointsSyncService
    ->
ClanPointsSync

Feed-backed current state:

FWAStats JSON feeds
    ->
FwaFeedSchedulerService
    ->
FwaClanCatalog
FwaPlayerCatalog
FwaClanMemberCurrent
FwaWarMemberCurrent
FwaTrackedClanWarRosterCurrent
FwaTrackedClanWarRosterMemberCurrent
FwaClanWarLogCurrent
FwaClanMatchStatsCurrent
HeatMapRef
FwaFeedSyncState
FwaClanWarsWatchState
FwaFeedCursor

Snapshot and reminder state:

PlayerLink + CurrentWar + CurrentCwlRound/CwlRoundMemberCurrent + activity signals
    ->
TodoSnapshotService
    ->
TodoPlayerSnapshot

CWL state:

CwlEventInstance / CwlEventClan / CwlEventWarTag
    ->
CwlTrackedClan
    ->
CwlStateService
    ->
CurrentCwlRound
CwlRoundMemberCurrent
CwlRoundHistory
CwlRoundMemberHistory
CwlPlayerClanSeason

CWL planner state:

CurrentCwlRound + CwlRoundMemberCurrent + CwlPlayerClanSeason
    ->
CwlRotationService
    ->
CwlRotationPlan
CwlRotationPlanDay
CwlRotationPlanMember

CWL alliance activity reporting:

CwlEventInstance + CwlEventClan + persisted CWL round/history owners + CwlPlayerClanSeason
    + ClanWarHistory + ClanWarParticipation
    ->
CwlAllianceActivityService
    ->
read-only `/cwl activity` report

`CwlAllianceActivityService` is the active DB-first reporting consumer. It reads persisted CWL event/round/history owners, `CwlPlayerClanSeason`, `ClanWarHistory`, and `ClanWarParticipation`; it does not consume `AllianceClanMembershipInterval`. It performs no writes, external API calls, interval/current-state ownership changes, or manual/frozen baseline reads. Historical pre-CWL cohorts are derived DB-first from canonical war history.

CWL camping reporting:

AllianceClanMembershipInterval
    +
CwlAllianceActivityService historical home attribution/CWL window
    +
CwlTrackedClan
    ->
CwlAllianceCampingService
    ->
read-only `/cwl camping` report

`CwlAllianceCampingService` is a read-only analytics consumer, not a state owner. It measures observed non-home CWL-clan residence, keeps accounts without historical home attribution in a separate diagnostic bucket, and reconciles overlapping interval evidence without mutating stored history. `/cwl activity` remains independent of membership intervals.

Reminder / UserActivityReminder config
    + TodoPlayerSnapshot / CurrentWar
    ->
Reminder schedulers
    ->
ReminderFireLog / UserActivityReminderDelivery

Operational state:

TrackedMessageService -> TrackedMessage / TrackedMessageClaim
RepWorkActivityService -> RepWorkActivityEvent
TelemetryIngestService -> Telemetry aggregates / report schedules
UnlinkedMemberAlertService -> UnlinkedAlertConfig / UnlinkedPlayer

Roster lifecycle:

Roster.endsAt + Roster.lifecycleState
    ->
RosterLifecycleSchedulerService (active production only)
    ->
Roster CLOSED + DB-backed posted-roster refresh

Mirror runtime:

Prod runtime allowlist
    ->
MirrorSyncService
    ->
Staging runtime mirrors

Commands:

Read from CurrentWar + ClanPointsSync + TodoPlayerSnapshot + feed-backed tables + other persisted owners. `TodoPlayerSnapshot` keeps current membership separate from WAR lineup identity so stale WAR context can be cleared independently.

## 0) State ownership map (single source of truth)

Each domain concept must have exactly one authoritative owner.

| Concept | Owner |
| --- | --- |
| CWL event identity | CwlEventInstance |
| CWL clan-to-current-event pointer | CwlEventClan |
| CWL war-tag-to-event mapping | CwlEventWarTag |
| Tracked FWA clans | TrackedClan |
| Generic Clash layout link lifecycle, freshness, and post provenance | LayoutRecord |
| Per-layout expiration-alert policy | LayoutAlertConfig |
| Durable per-layout/freshness-episode/target expiration-alert delivery claims and outcomes | LayoutAlertDelivery |
| Canonical FWA `(Townhall, Type)` layout designation | FwaLayouts |
| Per-clan FWA weight-alert policy (enablement and stale-age threshold) | FwaWeightAlertConfig |
| Durable per-clan/date FWA weight-alert delivery claims and outcomes | FwaWeightAlertDelivery |
| Durable FB-020 accountability event identity, actor, claims, and Discord outcomes | FwaAccountabilityNotification |
| Tracked FWA clan rep accounts | TrackedClanRep |
| Tracked FWA clan rep user profile metadata | TrackedClanRepUserProfile |
| Clan-specific rep notification role ID (configuration only; membership is derived) | TrackedClan.repRoleId |
| Current player state | PlayerCurrent |
| Current FWA clan roster state | FwaClanMemberCurrent |
| Seasonal CWL tracked clans | CwlTrackedClan |
| Live battle-day CWL round identity and timing | CurrentCwlRound |
| Live battle-day CWL round member summaries | CwlRoundMemberCurrent |
| Live overlapping prep-day CWL snapshot | CurrentCwlPrepSnapshot |
| Ended CWL round canonical history | CwlRoundHistory |
| Ended CWL round member history | CwlRoundMemberHistory |
| Derived current-season CWL roster summary | CwlPlayerClanSeason |
| CWL event-scoped child rows | CurrentCwlRound, CwlRoundMemberCurrent, CurrentCwlPrepSnapshot, CwlRoundHistory, CwlRoundMemberHistory, CwlPlayerClanSeason, CwlSeasonRosterState |
| CWL event-owned planner state | CwlRotationPlan, CwlRotationPlanDay, CwlRotationPlanMember |
| Historical observed alliance clan-membership intervals | AllianceClanMembershipInterval |
| Immutable scheduled-sync persisted clan-member state snapshots | SyncClanMemberSnapshot |
| Durable Home Clan membership periods | ClanHomeMembershipPeriod |
| Proposed Home transfer and leader-decision history | ClanHomeTransferCandidate |
| Player-to-Discord links | PlayerLink |
| Guild-scoped roster default columns | RosterGuildConfig |
| Live war state | CurrentWar |
| Ended-war canonical record | ClanWarHistory |
| Canonical sync-number to scheduled-sync-time identity | SyncCycle |
| Ended-war player participation | ClanWarParticipation |
| Finalized war-plan evaluation | WarPlanComplianceEvaluation |
| Finalized war-plan player violation | WarPlanViolation |
| Current-war attack detail | WarAttacks |
| Archived war payloads | WarLookup |
| Points sync metadata | ClanPointsSync |
| War event idempotency | WarEvent |
| Scheduled-sync clan readiness snapshot and exact filler-at-sync facts | SyncClanReadinessSnapshot |
| Scheduled-sync clan-goal and sync-retrospective delivery idempotency | SyncEvent |
| Immutable bot-observed sync reaction transitions | SyncReactionHistory |
| Posted notify/mail messages | ClanPostedMessage |
| Active-war mail lifecycle | WarMailLifecycle |
| Active-runtime war-plan finalization/retry | WarPlanViolationService |
| Notify overrides | ClanNotifyConfig |
| Tracked FWA war-roster current identity | FwaTrackedClanWarRosterCurrent.sourceWarId, FwaTrackedClanWarRosterCurrent.sourceWarStartTime, FwaTrackedClanWarRosterCurrent.sourceWarEndTime, FwaTrackedClanWarRosterCurrent.sourceWarState, FwaTrackedClanWarRosterCurrent.sourceCurrentWarUpdatedAt |
| Current membership snapshot context | TodoPlayerSnapshot.clanTag, TodoPlayerSnapshot.clanName, TodoPlayerSnapshot.clanMembershipObservedAt |
| WAR snapshot context | TodoPlayerSnapshot.warClanTag, TodoPlayerSnapshot.warClanName, TodoPlayerSnapshot.warPosition, TodoPlayerSnapshot.warSourceUpdatedAt, TodoPlayerSnapshot.warOwnerSource, TodoPlayerSnapshot.warOwnerWarId, TodoPlayerSnapshot.warOwnerVerifiedAt, TodoPlayerSnapshot.warActive, TodoPlayerSnapshot.warPhase, TodoPlayerSnapshot.warAttacksUsed, TodoPlayerSnapshot.warAttacksMax, TodoPlayerSnapshot.warEndsAt |
| RAID snapshot context | TodoPlayerSnapshot.raidClanTag, TodoPlayerSnapshot.raidClanName, TodoPlayerSnapshot.raidSourceUpdatedAt, TodoPlayerSnapshot.raidActive, TodoPlayerSnapshot.raidAttacksUsed, TodoPlayerSnapshot.raidAttacksMax, TodoPlayerSnapshot.raidEndsAt |

| CWL snapshot context | TodoPlayerSnapshot.cwlClanTag, TodoPlayerSnapshot.cwlClanName, TodoPlayerSnapshot.cwlActive, TodoPlayerSnapshot.cwlPhase, TodoPlayerSnapshot.cwlAttacksUsed, TodoPlayerSnapshot.cwlAttacksMax, TodoPlayerSnapshot.cwlEndsAt |
| Clan Games snapshot context | TodoPlayerSnapshot.gamesActive, TodoPlayerSnapshot.gamesCycleKey, TodoPlayerSnapshot.gamesPoints, TodoPlayerSnapshot.gamesTarget, TodoPlayerSnapshot.gamesChampionTotal, TodoPlayerSnapshot.gamesSeasonBaseline, TodoPlayerSnapshot.gamesEndsAt |
| Todo render snapshots | TodoPlayerSnapshot (current membership, WAR, RAID, CWL, and Clan Games render state) |
| Guild reminder config and dedupe | Reminder, ReminderTimeOffset, ReminderTargetClan, ReminderFireLog |
| Personal reminder config and dedupe | UserActivityReminderRule, UserActivityReminderDelivery |
| Tracked reusable posts and claims | TrackedMessage, TrackedMessageClaim |
| Rep-work attribution snapshots | RepWorkActivityEvent |
| Read-only Dusk rep-work reward evaluation | DuskRepWorkRewardEvaluator (consumer only; no ledger or wallet writes) |
| FWA feed current state | FwaClanCatalog, FwaPlayerCatalog, FwaClanMemberCurrent, FwaWarMemberCurrent, FwaTrackedClanWarRosterCurrent, FwaTrackedClanWarRosterMemberCurrent, FwaClanWarLogCurrent, FwaClanMatchStatsCurrent |
| FWA compo reference bands | HeatMapRef |
| FWA compo normalized target projection (P2 transitional) | HeatMapRefBucketTarget, derived from and foreign-keyed to HeatMapRef |
| FWA defensive-weight scheme (ranges, native buckets, display groups, historical interpretation) | `src/helper/compoWeightScheme.ts` (code-owned, versioned, append-only registry; no table) |
| Composition roster scoring (versioned policy) and the reference population it compares against | `src/helper/compoRosterScoring.ts` (pure); `NativeHeatMapRefPopulationService` (read-only, from published generation lineage; no table) |
| Incomplete-roster completion plans and full-roster swaps (derived on request; no stored state) | `src/helper/compoRosterCompletion.ts` (pure); input from `compoActualCompletionInput.ts` |
| FWA compo reference integrity/provenance | BotSetting key `heatmapref_reference_integrity` (global table-level fact; no new table) |
| FWA feed scheduler metadata | FwaFeedSyncState, FwaClanWarsWatchState, FwaFeedCursor |
| FWA matchup evidence (per-clan opponent and roster runs as seen by the sweep; append-mostly, retained indefinitely, written only by the active runtime when `FWA_MATCHUP_CAPTURE_ENABLED=true`) | FwaMatchupSighting, referencing FwaWarMembersObservation |
| Unlinked alert routing and unresolved members | UnlinkedAlertConfig, UnlinkedPlayer |
| Telemetry rollups and scheduled reports | TelemetryCommandAggregate, TelemetryUserCommandAggregate, TelemetryApiAggregate, TelemetryStageAggregate, TelemetryReportSchedule, TelemetryReportRun |
| Police-handled dedupe | FwaPoliceHandledViolation |
| Roster signup lifecycle and deadline | Roster.lifecycleState and Roster.endsAt |
| Guild ticket settings, panels and ticket types (written only by TicketConfigService) | TicketGuildConfig, TicketPanel, TicketType |
| A ticket type's intro embeds (written only by TicketEmbedService) | TicketEmbed |
| Recruitment onboarding inside a ticket: selected accounts, claimed weights, base-screenshot references, rep decisions and the review panel (written only by TicketRecruitmentService) | TicketRecruitment, TicketRecruitmentAccount |
| Clan recruitment profiles: per guild and managed clan blacklist type A/B/C, family-friendly and accepting-recruits status, each explicitly unconfigured until leadership sets it (written only by ClanRecruitmentProfileService) | ClanRecruitmentProfile |
| Ticket identity, numbering, provisioning, claim, scheduled and actual closure (written only by TicketLifecycleService, which also advances `TicketGuildConfig.nextNumber`) | Ticket |
| Guild ticket `!` commands (written only by TicketCommandService) | TicketCommand |
| Staff-managed ticket-to-player associations (written only by TicketSearchService) | TicketPlayer |

Native ticketing (#2202) keeps configuration and ticket state in PostgreSQL while Discord owns message content: ticket tables never store message bodies or attachment URLs, and they are not part of the mirror sync allowlist. `TicketConfigService` is the sole configuration writer; `TicketPanelService` writes only a panel's published-message reference and publish claim, and keeps one Discord message per panel. It records a pending send before posting; an unrecorded send is reconciled against bounded channel history, nothing is posted while that cannot be settled, and a worker that has lost its publish claim neither writes to Discord nor reports success. A ticket type's id and key are permanent and types are disabled rather than deleted. A type's intro (`TicketEmbed`, at most 5, ordered by a contiguous 1-based `position`, written only by `TicketEmbedService`) is the whole opening content when any embed exists; otherwise the legacy `openingTitle`/`openingBody`/`openingImageUrl` render as a single embed, and a type is ready with either. Each embed is read when the opening message is built, so opening, reconciliation and recovery are unchanged: it is one message, found by the `Ticket #N` footer on any of its embeds (the last for new messages, the first for older ones). Every intro mutation first writes the type row, so concurrent mutations of one type serialize on its row lock and the cap, positions and the 6000-character budget are checked against committed state; editor forms carry the `updatedAt` they were opened at and a stale form is refused, with the version part of the saving write itself. Enabling a type and removing its last intro both write the type row first and decide from the row that write returns, so they serialize and cannot leave an enabled type with no intro. Panel forms carry their action (`create` or `edit`) and recheck that action's own permission target; forms without one are treated as create. Colors are `#RRGGBB` and resolve as the embed's own, then `TicketGuildConfig.defaultEmbedColor`, then Discord's default, identically for intro embeds, the legacy embed, the preview and panels. Nothing edits messages already posted. The transcript destination must be viewable only by the configured staff roles, administrators and the bot. Ticket opening, claiming, closing, commands, search and recovery are gated by `isTicketOpeningEnabled`: an active-mode local development runtime, or an active-mode production runtime with `NATIVE_TICKETS_PRODUCTION_ENABLED=true` (default off, for the [production pilot](ticket-production-pilot.md)). Staging, unrecognized environments and mirror runtimes never mutate ticket state; elsewhere published panels state that opening is unavailable, keep the menu disabled, and the service refuses the interaction.

`TicketLifecycleService` opens a ticket only after verifying the current guild, panel, recorded panel message, ticket type, enabled status, transcript restriction and fresh bot permissions. The ticket number and row are allocated in one transaction, and the unique `openKey` (guild, type, opener) allows one active ticket per member per type. Channel permission overwrites are supplied in the create request, so a ticket channel is never visible beyond its opener, snapshot staff roles, administrators and the bot. `Ticket` rows snapshot staff roles so later type edits do not change access to existing tickets, including during recovery; claim authorization uses the same snapshot. `channelRequestedAt` and `openingRequestedAt` are saved before each Discord create: an unconfirmed result is reconciled by the channel topic tag or the channel's history, and nothing is recreated until a settle period has passed. Before posting or marking `OPEN`, any new, recovered or recorded channel is re-read from Discord and must belong to the guild, carry the ticket's topic tag, deny `@everyone`, grant the opener and saved staff roles, grant view to no one else besides the bot and administrator roles, and be usable by the bot; otherwise, or when several channels carry the tag, the ticket stays `PROVISIONING` for an admin to repair, and no channel is deleted or created. Creating or retrying a channel requires the type to still be enabled and the setup, transcript restriction and bot permissions to pass again. A ticket whose channel was deleted, or that cannot be provisioned, becomes `FAILED` and releases its `openKey`; it is never marked `CLOSED` without a transcript. Recovery runs only in the active runtime, in bounded batches.

Recruitment onboarding (#2199, opt-in per type with `TicketType.recruitmentEnabled`, default off) is owned by `TicketRecruitmentService`, the sole writer of `TicketRecruitment` and `TicketRecruitmentAccount`; it reads but never writes `PlayerLink`, and writes weights only through the weight owner. An applicant's claimed weight is only a claim: it never reaches effective weight. A rep's approval is the only path to a write, through the shared UI-free `WeightClaimReview` module (also used by `/accounts` Add Weight, and reusable by a future standalone flow, #2213) and `WeightInputDefermentService.commitWeightEntryAtomically`, which writes the fallback `PlayerCurrent.currentWeight` and the deferment in **one transaction**, after the network work (live profile) and after a caller `guard` that claims the decision in the same transaction, and only if the entries are still the version read just before (`readWeightEntryVersion`: scope, open deferment, fallback weight). A failed write therefore leaves the claim pending and every weight unchanged, a duplicate or stale approval is declined by the guard and writes nothing, and a weight entered meanwhile is never overwritten. Existing precedence is unchanged (the higher of the authoritative FWA weight and a deferred weight; `PlayerCurrent` as fallback). Any existing entry that differs from the claim (FWA data, an external weight or an earlier deferment) must be confirmed explicitly, by both recruitment and `/accounts`, before anything is written: the confirmation carries a fingerprint of exactly the entries the rep was shown (scope, open deferment including one that loses to a higher FWA weight, fallback weight, effective weight and source) and is refused if any of them has changed, and the commit is checked against that same version; no new override rule exists. Weight and base each have their own status and monotonic revision, every decision is a conditional update on the revision shown (a base also on the exact screenshot shown), and a resubmission bumps only its own revision. The account selection is a replacement decided from rows read inside the lock (screenshot deletions are planned outside it, and a locked read needing an unplanned deletion refuses the request), so concurrent disjoint selections cannot accumulate past the cap. The weight commit only ever inserts a missing `PlayerCurrent` row inside its transaction and never rewrites an existing one from earlier-read data. Every mutation runs in a transaction whose first step is a conditional write on `Ticket.status = OPEN`, which takes the ticket row lock that closing also writes, so it either commits before a close begins or is refused; account linkage is re-read inside it, and approvals re-fetch the actor's authorization and, for a base, confirm the screenshot still exists. One review panel per ticket is posted once and edited in place, reusing the ticket reconciliation pattern: a pending marker claims the post (and records the single ping, so a deleted-and-reposted panel or a repeated Done never pings again), an unconfirmed earlier post is searched for by its `Recruitment review · Ticket #N` footer across the whole channel history before anything is sent (and nothing is posted if the history cannot be fully searched), a refused post releases the marker, and every change sets `reviewDirtyAt` in its transaction so `recoverPending` re-renders panels left unposted or stale by a restart until the ticket is settled. No screenshot is stored: the uploaded file is copied through memory into one bot-authored, deletable message in the ticket channel labelled `Dusk evidence · ticket #N · TAG · base rR`, and only its channel and message ids are kept. Replacing or dropping a screenshot deletes the old copy first and refuses the change if that fails, and a reference is cleared only once its copy is confirmed gone (Discord "unknown channel/message" means gone; any other error does not). Closing deletes every recorded copy and any labelled copy found by a full history sweep before each transcript capture; a failed deletion or a sweep that could not reach the start of the channel keeps the ticket `CLOSING` and the channel intact for retry by recovery, and no upload can be accepted once the ticket is not open. An upload takes a durable in-flight fence (`TicketRecruitment.uploadToken`, 2-minute lease) before downloading or posting; closing waits (without spending a retry) while it is fresh, an expired one is abandoned and swept by label, an ambiguous post keeps the fence until its lease ends, and only the fence holder can record a copy, and only while the lease is still fresh (ownership alone is not enough). The lease is a bound on normal operation, not a guarantee: the download times out at 15 s, but the Discord send uses the client REST timeout (`DISCORD_REST_TIMEOUT_MS`, default 30 s per attempt) with discord.js retrying up to 3 times and queueing behind rate limits, so a pathologically slow send could post after the lease; such a copy is refused at recording and deleted by the handler, or removed by the next cleanup round or with the channel. A conflict also includes an open deferment that differs from the claim even when the claim equals the winning FWA weight. Terminal paths settle the recruitment rows, and recovery retries any terminal ticket whose settling failed. Transcripts already omit attachments, images and links.

Expected storage (#2203) is a pure display value owned by the shared UI-free `WeightClaimReview` module (`expectedStorageForWeight`, `formatExpectedStorage`; reusable by #2213): exactly the submitted weight divided by 5, calculated from the current normalized submission of that revision only (never the previous or effective weight), formatted with thousands separators, unrounded (a non-multiple of 5 keeps its tenths), and `unknown` for a missing or invalid weight, never 0. It is shown in the consolidated panel, the individual weight view and the conflict confirmation (using the conflict's own claimed weight), is never stored, and does not affect revisions, authorization, conflict tokens or approval. Verification stays manual: no OCR, AI analysis or additional screenshot storage; the decision views link the existing bot-held screenshot copy and state that a base-layout image may not show storage, so cleanup at close is unchanged.

Clan recruitment profiles and applicant preferences (#2204 M6) are data only. `ClanRecruitmentProfileService` is the sole writer of `ClanRecruitmentProfile`, keyed by guild and managed `TrackedClan` tag (clan identity is reused, never copied; a tag that is not tracked is refused). A missing row or a null field means **unconfigured** and is never read as "no" or as a type; nothing is seeded, so any guild's leadership, including Rising Dawn's A: RD, RR / B: ZG, AK, SH, EB / C: DE, SE2 with EB the only family-friendly clan, enters its own values. Writes are `/recruitment profile set` only, behind the `recruitment:profile:*` permission targets (FWA Leader role or Administrator by default, evaluated by the shared permission gate before the handler runs), change only supplied fields and never touch another guild's rows. The applicant's **Preferences** (`TicketRecruitment.preferredType`, `familyFriendlyRequired`, `preferencesUpdatedAt`, written only by `TicketRecruitmentService.savePreferences`) are saved under the same open-ticket lock as every recruitment mutation after `requireApplicant` re-verifies opener, ticket, channel and type opt-in, so a closed (`SOFT_CLOSED`, `CLOSING`, `CLOSED`) ticket refuses them. A preference write touches only those columns: account rows, weight/base statuses and revisions, decisions and `readyAt` are unchanged, and it only marks the existing review panel dirty so the one panel is edited in place with no additional message or ping. Nothing reads profiles together with preferences yet: no composition calculation, clan ranking, placement request or automatic assignment exists, and the follow-up matching (#2204) must treat unconfigured profiles and unset preferences as unknown.

Soft close ([detail](ticket-closure.md#close-reopen-and-delete), #2346) is a durable `SOFT_CLOSED` state owned by `TicketLifecycleService`, distinct from `CLOSING` and the terminal `CLOSED`: `OPEN` → `SOFT_CLOSED` (Close button; opener, snapshot staff roles or administrators) → `OPEN` (Reopen Ticket) or `CLOSING` (Delete Ticket or an elapsed `!ct` deadline; staff and administrators only). The state is saved before any Discord change, the opener's member overwrite is denied and every supplemental overwrite removed, and success is reported only after the channel is re-read and matches (`softAccessVerifiedAt`); every Discord permission change to a soft-closed ticket (close sync, reopen, the re-check before deletion, recovery) runs under the ticket's exclusive work lease (`workClaimToken`/`workClaimedAt`), a reopen requires verified closed-state access, Delete Ticket and an elapsed `!ct` deadline share one lease-guarded `SOFT_CLOSED` → `CLOSING` transition, and the post-reopen restoration of the opening controls is tracked by `controlsRestorePendingAt`; an unfinished close, a reopen interrupted after its saved intent and an unfinished controls restoration are reconciled by the recovery sweep. Older application versions cannot read `SOFT_CLOSED` rows, so a rollback requires zero soft-closed tickets (see ticket-closure.md). Closed-state buttons carry the soft-close time, so stale buttons cannot act on a later close. Everything that requires `OPEN` (claims, access changes, recruitment and applicant writes, review-panel refresh, `!welcome` and plain `!` replies) is refused; `openKey` is kept so no duplicate ticket is created; `closeAt`/`closeNoticeMessageId` (the `!ct` deadline) are kept through soft close and reopen and stay valid in `OPEN` and `SOFT_CLOSED`. Nothing is archived, deleted or cleaned up by a soft close.

Terminal closing ([detail](ticket-closure.md#what-closing-and-deleting-does)) moves a ticket `CLOSING` → `CLOSED` (from `SOFT_CLOSED` by Delete Ticket, or from `OPEN` by a scheduled `!ct` deadline). Before the state changes, the transcript destination restriction, channel identity (topic tag), absence of threads, bot permissions and the Message Content intent are verified. Everyone but the bot is denied posting before history is read. While `CLOSING`, `transcriptChannelId` and `closeAt` are saved before the upload, so an unconfirmed upload is reconciled against bounded log-channel history and not repeated until a settle period passes. **A channel is deleted through one path, which immediately beforehand re-verifies the channel identity and lock, that the recorded message is in the currently configured and still restricted destination, bot-authored and carrying this ticket's file, that no active or archived (public or private) thread exists, and that the history digest in the file name still matches the channel.** A missing or outdated archive is captured again; anything unverifiable keeps the channel. Discord offers no conditional delete, so a post between the last read and the delete remains possible. Opening also requires the Message Content intent. `openKey` is released at `CLOSED`; a channel that disappears with no archive yields `FAILED`. Transcripts hold text only: no attachment bytes or names, no images and no links of any kind, and ticket content is never written to the database or logs. Too-large transcripts fail closed rather than truncate. The transcript's recruitment verification summary is read from persisted `TicketRecruitmentAccount` rows (attribution only for a recorded `APPROVED`/`REJECTED` decision with reviewer and time), and the archive message's **Download Transcript** button (`ticket:transcript-open:<ticketId>`) is served by `TicketSearchService.resolveTranscriptLink`, which re-applies the search authorization, re-reads the archive message and returns the current attachment URL without storing it; the link is a signed bearer URL Dusk cannot revoke, and Discord's CDN does not render HTML, so browser viewing needs unapproved hosting. The archive digest (file name) covers `TRANSCRIPT_FORMAT_VERSION`, the ticket summary values, the persisted verification records and the message history, computed by one function at capture and pre-delete verification, with no live name lookups.

Transcript routing: `TicketGuildConfig` holds the guild default and `TicketType.transcriptChannelId`/`transcriptViewerRoleIds` optionally override it per type (resolved only by `effectiveTranscriptRouting`; an unusable override fails closed and never falls back); `/ticket search` and player management authorize per ticket: an archived ticket by the roles recorded on it (`Ticket.transcriptViewerRoleIds`) plus real, freshly fetched View Channel and Read Message History access to its transcript channel (unknown legacy audiences: administrators only), an unarchived one by its type's effective roles. Ticket commands ([detail](ticket-shortcuts-and-search.md)) are guild configuration rendered as text, never executed; they run only as a whole message in an `OPEN` ticket, authorize against freshly read roles, and can ping only the opener. A delayed close stores its deadline in `closeAt` while the ticket is `OPEN` (the column means upload start only while `CLOSING`) and is set only when empty, so repeats keep the original. A deadline is acted on only once `closeNoticeMessageId` records that the ticket was told; a due schedule without it is dropped, never executed. The deadline identifies the schedule: confirm, cancel, rollback and the sweep's writes all require that exact value, so a stale button or worker cannot affect a replacement. The recovery sweep starts due closures with the same preconditions as a manual close. A blocked scheduled close posts one notice per schedule (`closeBlockedNoticeAt`). Ticket error logs carry identifiers and codes, never the error message or payload of a Discord or database failure. Search reads only saved ticket metadata and player associations, scoped to the guild and limited to transcript staff and administrators.

`HeatMapRef` is a physically global reference table. Its table-level integrity/provenance is owned by the versioned existing `BotSetting` key `heatmapref_reference_integrity`, not by any guild's scheduler checkpoint. `heatmapref_rebuild_state:<guild>` records only that guild's sync-cycle cadence, attempt, failure, and prior-success metadata. A replacement publishes the rows and their SHA-256 content hash in one PostgreSQL transaction guarded by a transaction-scoped advisory lock; each evaluation first commits a unique generation/fencing token in pending state, and finalization must match that token under the lock before it can publish or update provenance. A pending marker is conservative and target consumers remain UNKNOWN until the matching validated record commits. Readers validate the record structure, strict timestamps, hash format, and hash equality with the actual rows they use. A blocked global integrity record is retained across scheduler lifecycle changes and is cleared only by a genuinely safe validated rebuild; seed/upsert and mirror writers never inherit or write this provenance, mirror mode does not rebuild or clear it, and missing or mismatched mirror-side provenance is fail-closed for target consumers. `/compo state` may separately verify the exact checked-in `bootstrap-2026-08-21` legacy-v1 baseline for informational historical comparisons only; that baseline is never treated as current provenance or used by operational consumers. Database unavailability is an operational failure, not evidence of validated references.

`/compo fill` (#2164) is a **read-only simulation**, not a transfer executor or a reference authority. `CompoFillService` loads the operational reference at most once per request (only when a proven vacancy exists) and `compoFillAllocation.ts` (pure, `fill-v1-provisional`) allocates guild `FillerAccount` rows, scoring only through the shared scorer and completion planner; there is no legacy HeatMapRef input or fallback. The bounded deterministic order is: (1) a filler joins only clans that keep the largest possible number of clans able to reach 50; (2) best projected fit, then fewest alternatives; (3) at most two exchange passes over assigned and unused fillers, each exchange kept only if the recomputed completion plans score higher; (4) transfer/backfill pairs, where a tracked account leaves its clan only with a backfill, the summed relative gain is at least 1% (not owner-approved) and no clan the pair touches falls below the planner's acceptability ratio of its score before any transfer. Pairs are accepted on recomputed plans (at most five candidates per step), and the newest transfer may trade destinations with a planned filler only if the whole step still meets both thresholds. Affected rosters are re-planned after each assignment and pair. No move leaves a clan with fewer accounts. Destinations and sources need a current, coherent, scorable roster. Membership is resolved from proven rosters first: an account listed on an unproven roster, on two rosters, in a tracked clan whose roster lacks it, or with unknown membership is unavailable, never clanless, a clanless record that names a clan is contradictory, disagreeing records of one account are all rejected, and a tracked filler's account weight must equal its roster weight. `PlayerCurrent` fallback weights may fill a proven vacancy, listed separately as conditional, but never justify a transfer. CWL returners and unknown-whereabouts counts are reported beside confirmed vacancies, including for clans the plan completes, and never counted. A `dev` merge does not prove production activation.

`/compo place` and replacement evaluation share the ACTUAL roster evidence and the operational reference boundary below. Persisted member observations, `CLAN_MEMBERS` `FwaFeedSyncState` success/NOOP status, fresh `lastSuccessAt`, matching `lastRowCount`, weight coverage, placement eligibility and replacement-evaluation availability are separate states. A missing current-member row set is not an observed empty roster and cannot produce 50 factual vacancies; stale, partial, contradictory, or discarded member evidence fails closed. An unresolved weight withholds recommendations for that clan while retaining its factual row and any proven open slot; PlayerCurrent and WAR fallback weights only yield conditional results. TH19 and later bands follow the active weight scheme with no command-level exclusion. Large Discord responses must retain every factual clan row within field/embed limits.

`ClanWarParticipation` is the canonical complete ended-war own-clan roster. For each canonical ended war, it contains one row per distinct participating player, including players with zero attacks; its distinct `playerTag` count is the roster/team size. It is not merely an attack-participation table. Historical membership positives and negatives may use this roster.

The normal war-end path establishes this invariant from `war.clan.members`: `WarAttacks` receives one `attackOrder=0` row per distinct member, and `persistWarParticipationSnapshot` builds one `ClanWarParticipation` row per distinct member from those rows. `WarLookup` is archived/raw evidence and reconstruction input, not the canonical completeness denominator. Its `teamSize` and `teamSizeSource` metadata remain compatibility/diagnostic fields only; they are not ownership or roster-size authority. The one-time participation backfill is all-or-nothing per canonical war and may append only when the full canonical participant roster is safely reconstructable.

`FwaWeightAlertConfig` is the authoritative owner of per-clan FWA weight-alert enablement and stale-age threshold configuration. `FwaWeightAlertDelivery` is the authoritative owner of the durable per-clan/per-`weightSubmitDate` claim, retry, and Discord delivery outcome; it does not own policy or routing. `TrackedClan.leaderChannelId` and `TrackedClan.leadRoleId` remain the authoritative routing fields and must not be duplicated in either alert table. `FwaClanCatalog.weightSubmitDate` remains the authoritative persisted weight-submission date used for stale-age evaluation. The delivery evaluator runs only after a fresh Clans.json catalog sync reports `SUCCESS` or `NOOP`; there is no separate alert poller. Active runtime may send after a successful claim, while mirror/staging runtime must not send.

`LayoutRecord` is the authoritative owner of a tracked Clash layout link's lifecycle, semantic freshness, and Discord post provenance. `FwaLayouts` is the authoritative owner of the canonical FWA `(Townhall, Type)` designation. `FwaLayouts.layoutId` associates that designation to the shared record, while `FwaLayouts.LayoutLink` and `ImageUrl` remain transitional compatibility copies written from the selected `LayoutRecord` for legacy consumers such as base-swap. `FwaLayouts.LastUpdated` has no freshness meaning. Existing legacy rows are backfilled with null lifecycle timestamps; seed/bootstrap repairs missing associations without replacing customized compatibility values or manufacturing freshness. Layout freshness is derived only from `LayoutRecord.lastConfirmedAt ?? LayoutRecord.submittedAt`, never from `updatedAt`, `FwaLayouts.LastUpdated`, message timestamps, clicks, reads, or merely revealing the layout link; only explicit successful-use confirmation advances `lastConfirmedAt`.

`LayoutAlertConfig` owns only the durable per-layout expiration-alert policy and optional custom channel. `LayoutRecord` owns freshness and canonical post provenance. `LayoutAlertDelivery` owns one durable claim/retry/outcome row per layout, freshness anchor, and independent DM or CHANNEL target; it stores the actual attempted destination, never a copy of routing configuration. It requires canonical `LayoutRecord` Discord provenance before enablement and resolves the typed `/bot-logs type:layout-alerts` setting dynamically from the canonical post guild at send time. Only active production runtime scheduling can send; mirror, staging, development, and unknown runtimes do not send. Claims prevent normal replay/concurrency duplicates, while the unavoidable crash window after Discord accepts a message but before `SENT` commits remains bounded by retry policy. The exported 28-day stale-age value is a conservative internal reminder threshold, not a guaranteed Clash expiration date.

`FwaAccountabilityNotification` is the sole durable delivery owner for FB-020's `bases-checked`, `mail-posted`, and `mail-confirmed` audit notifications. Checklist and `WarMailLifecycle` state remain authoritative for the source transition; `/bot-logs` routing remains authoritative for destination resolution. The unique event key includes normalized clan identity. A complete war identity is preferred over sync metadata and is reused when current-war enrichment proves the same scope, so enrichment cannot create a second event; an incomplete sync-only acknowledgment may remain valid checklist state but does not notify. Successful mail publications use their actual Discord channel/message pair rather than relying on `sendKey` uniqueness, so a legitimate republication is independently auditable while retries of the same message remain deduplicated.

Bases completion has one shared persistence owner for `/fwa` command and checklist reaction acknowledgments. When `warId`, war start, and opponent are all present and mutually consistent, the canonical completion scope is the normalized war identity and never appends a sync message id. Existing war-scoped and sync-scoped rows are compatibility aliases: they are considered only when their persisted clan/war/sync metadata proves the requested logical scope, and contradictory partial metadata is rejected. An uncheck marks every validated equivalent active alias replaced, while stale or contradictory rows remain untouched. This keeps reads, uncheck/recheck, reminder suppression, repair, and stale-war protection on the same logical completion while allowing legacy rows to be observed without creating a second transition.

The delivery owner persists the first event actor and never overwrites it during retry. Claims are serialized with a conditional `status=FAILED` update; an active `CLAIMED` row is never a retry candidate. Only explicitly known Discord nondelivery errors become retryable `FAILED`; ambiguous Discord errors are `UNKNOWN`. If Discord accepts a message but finalization cannot commit, or a process dies before `SENT`, the claim is not reclaimed after expiry; it transitions to `UNKNOWN` on the next inspection and suppresses automatic resend. This is an intentional fail-closed limitation of non-atomic Discord/SQL delivery. Rows are retained indefinitely for audit and replay prevention; no retention job or production backfill exists yet, and future cleanup must preserve event-key evidence or introduce a separately reviewed archival protocol.

`AllianceClanMembershipInterval` is the sole owner of historical observed alliance clan-membership intervals intended for camping analytics and future read-only reporting. `PlayerCurrent` and `FwaClanMemberCurrent` remain current-state owners; they are not interval history and are not duplicated by this table. Interval timing has observation-cadence precision: `firstObservedAt` and `lastObservedAt` describe positive roster observations, not exact join or leave timestamps. Production activity observation writes these intervals. No manual/frozen CWL alliance baseline owner remains.

`SyncClanMemberSnapshot` is the sole owner of immutable scheduled-sync snapshots of the persisted clan-member state available to that flow. It records the normalized rows captured for a scheduled boundary and intentionally does not claim a fresh physical observation at the scheduled second, nor store weight, composition, filler, or presentation fields. It remains the evidence source for current Home establishment policy, but it is not C/S/A authority: C uses canonical FWA war rosters, while S/A use verified canonical FWA increments plus exact BL/MM continuity evidence defined below. `AllianceClanMembershipInterval` separately represents continuously observed alliance/CWL membership over an observation interval. The active runtime writes both owners; `MirrorSyncService` only copies their persisted rows to staging and performs no new membership polling or writes.

`ClanHomeMembershipPeriod` is the sole owner of durable guild-scoped account/player Home Clan membership periods. It permits one active period per guild/player through a PostgreSQL partial unique index; current Away/Present state is derived from this owner and current physical membership rather than persisted separately. Active production scheduled-sync reconciliation is the only automatic writer, and mirror mode only copies persisted periods.

`HomeAwaySyncAlertSchedule` and `HomeAwaySyncAlertDelivery` own only the durable lifecycle of randomized pre-sync Away reminders. `HomeAwaySyncAlertDeliveryAccount` is the normalized immutable account membership beneath a delivery: it records the active `ClanHomeMembershipPeriod` and player tag included in that immutable payload. Only account memberships beneath successfully `SENT` deliveries participate in cross-schedule suppression; a later unambiguous exact Home-clan `SyncClanMemberSnapshot` boundary—exactly one valid clan context for that player at that sync boundary—re-arms that account for a new Away episode. `ScheduledSyncPost` remains the source of upcoming sync identity and timing, `HomeRosterService` remains the authoritative read-only source of current Present/Away/Unknown state, and `PlayerLink` remains the account-to-Discord routing owner. Alert rows store immutable fire/delivery facts and claims; active runtime may evaluate and send them, while mirror mode only copies the rows. Delivery claims prevent normal replay/concurrency duplicates; the unavoidable crash window after Discord accepts a DM but before `SENT` commits, or a source replacement after the final source read but before Discord accepts the DM, cannot be made cross-system atomic and remains bounded by the existing retry policy. Historical deliveries created before account memberships existed are forward-only and are not reconstructed from old Discord message text.

`ClanHomeTransferCandidate` owns proposed Home transfers and their leader decisions only. It never owns current Home, Away, or Present state: a pending candidate does not change `ClanHomeMembershipPeriod`, and only explicit confirmation ends the old period and creates the successor Home period. The `/clan-health` transfer review panel sends candidate ID plus actor, guild, and expected Home-clan scope to `ClanHomeMembershipService`; the service revalidates all scope and active-Home facts inside the same transaction. Keep Home preserves the active Home and suppresses overlapping evidence until three fresh post-decision boundaries qualify. Transfer evidence must be three consecutive ordinary exact `SYNC_SNAPSHOT` boundaries in one different permanent `TrackedClan`; fallback participation, alliance intervals, filler state, and CWL boundaries cannot qualify. The shared persisted CWL-window primitive derived from `CwlTrackedClan`, event rows, and round/prep/history timing is the suppression authority. Production Home reconciliation and authorized transfer decisions write candidates/history; mirror mode remains strictly read-only and blocks decision writes.

Rules:

- Do not duplicate ownership fields across tables.
- Do not store derived data where it can be queried from the owner.
- If a field appears in multiple tables, document which copy is authoritative and mark every other copy as derived or transitional.

## 1) Runtime ownership model

- `POLLING_MODE=active` owns upstream pollers and schedulers.
- `POLLING_MODE=mirror` must not duplicate upstream polling or reminder ownership.
- Mirror mode may only run guarded prod-to-staging snapshot sync for the allowlisted runtime tables.
- Mirror mode does not capture new `SyncClanReadinessSnapshot` rows, resolve `SyncCycle` mappings, claim `SyncEvent`, or deliver scheduled-sync clan goals; it may mirror the persisted `SyncCycle` and `SyncClanReadinessSnapshot` owners for staging-safe reads, while those writes and Discord sends remain active-runtime responsibilities.
- Derived runtime tables must be recreatable from active pollers or guarded mirror sync.

## 2) CurrentWar role

- `CurrentWar` stores live war state only.
- `CurrentWar` may hold materialized per-war notify and mail runtime flags, but those values are derived from persisted config.
- Do not treat `CurrentWar.syncNum` as the authoritative sync source.
- Do not turn `CurrentWar` into a historical archive.
- The war event poller alone changes the war identity or lifecycle state of an existing `CurrentWar` row, because it archives the previous war first. Commands and checklists may create a missing row and may project live war data for display, but must not move an existing row.
- Only a fetched war payload is evidence about a war, including `state=notInWar`. A failed request, a queue deferral or an empty (404) response leaves the stored row and its freshness untouched, ends or freezes nothing, and counts the poll cycle as failed or skipped. The poll cycle context carries this per clan for every consumer; a `null` cache entry never means "not in war".
- A command that saves match type, outcome or points must make the war identity (start time and opponent) part of the update itself, and must not change that identity. Buttons act only on the war their view was rendered for: they decline when the live war differs, run the poller for a lagging row, and without a live lookup require the stored row to match.

## 3) War history ownership

- `ClanWarHistory` is the canonical ended-war record.
- A SKIP is a clan's nonparticipation in one sync, not a type of war. Its only record is a `ClanWarHistory` row (`matchType=SKIP`, opponent `#SKIP`) at the `SyncCycle` time and number of the latest started, non-cancelled scheduled sync. No older sync substitutes for an unnumbered one. `SkipSyncService` owns these rows: writes are serialized per clan in one transaction, bound to that sync, limited to a clan tracked by one guild, and never overwrite or delete a war record. SKIP actions do not write `CurrentWar`, and views derive SKIP status from the record.
- `SyncCycle` is the canonical guild-scoped mapping from a positive canonical sync number to the exact persisted scheduled sync time selected from the bounded prior schedule window. An exact or safely derived active FWA cycle may be persisted before war end using `ACTIVE_WAR_CONFIRMED`; inferred active FWA resolution remains a non-persisted candidate until explicit confirmation. Ended FWA history remains an idempotent corroborating path. `ClanWarHistory.prepStartTime` is not an exact SyncCycle time and a ScheduledSyncPost alone is not proof that a realized FWA cycle occurred. SyncCycle does not own war, readiness, filler, or message lifecycle state.
- `ClanWarParticipation` is the canonical per-player ended-war participation record.
- `WarPlanComplianceEvaluation` is the canonical finalized ended-war compliance record for one guild and one war.
- `ClanWarHistory` upsert and conditional `WarPlanComplianceEvaluation` enrollment for ended FWA wars happen in one transaction once the authoritative guild scope is known.
- `WarPlanViolation` is the canonical finalized per-player violation record for one evaluation.
- `WarAttacks` is current-war operational detail only.
- `WarLookup` owns archived/raw war payloads.
- `WarPlanViolationService` owns active-runtime enrollment, canonical correction handling, durable claim/lease ownership, and bounded retry for finalized war-plan compliance history.
- Completed evaluations with unchanged canonical history are immutable; canonical match/outcome corrections may re-finalize the same evaluation id, while canonical changes away from FWA terminalize the evaluation so it leaves the retry queue.
- Reconciliation must not select rows that are currently leased by another worker.
- `/inactive` and other historical commands must read ended-war tables, not historical reuse of `WarAttacks`.
- The operator-run historical import (`importHistoricalWars`) is insert-only and takes saved war pages that have no attack times or war-wide attack order. Those fields stay null, participant `trueStars` is only the provable lower bound (so it can sum to less than the war's stars), `WarLookup.payload.source` marks the origin, and `compliance.canonical.attacks` is empty on purpose so compliance reports insufficient data. Consumers must not fill these gaps from array position, war end time or other defaults.

## 4) Points sync ownership

- `ClanPointsSync` is the single source of truth for points.fwafarm sync metadata.
- `/fwa match` validation must read from `ClanPointsSync` first.
- Do not reintroduce `TrackedClan.pointsScrape`-style ownership.
- `PointsEstimateResolverService` is a read-only, DB-first consumer for internal active-war point estimates. It does not own points, alter `ClanPointsSync`, allocate or persist `SyncCycle`, call points.fwafarm, or pass through `PointsDirectFetchGateService`. `/fwa match` may consume a complete, projection-safe pair on the same resolved active sync as visibly labeled display-only persisted/projected evidence while the website is stale; the resolver's `isEstimate` provenance flag does not remove that display-only boundary. Persisted/projected values never become validated website evidence or current-war/points-sync points writes. A complete, exact-war, same-sync, projection-safe pair may supply only an inferred FWA outcome for mail send eligibility; it never becomes validated website points and never bypasses inferred-match-type, manual-confirmation, identity, permission, or final-send gates. Checklist/mail parity remains a separate flow.
- FWA match rendering may retain each participant independently: a complete projection-safe balance is labeled Estimated/Persisted only when its resolved active sync is established, a finite `last_known_unresolved_history` balance identifies its history limitation and baseline anchor, and an exact-war stored fallback is labeled Last known/diagnostic. Partial or diagnostic values are display-only and cannot be combined into an outcome, mail authorization, validated evidence, or a points write.
- Estimate precedence is exact validated same-war `ClanPointsSync` evidence for the requested tag, then a correctly attributed validated same-war opponent balance, then a last-known persisted observation followed by each completed canonical `ClanWarHistory` delta in chronological order. Current evidence is validated only when its row sync matches the already resolved active sync and its war identity is exact; a conflicting row may remain historical evidence but is never current-matchup confirmation. Future-dated rows, rows beyond the active sync boundary, and history before the selected baseline are excluded. An observed baseline is classified from independently corroborating balance/result evidence, not fetch time alone: only a correctly identified observation successfully fetched before canonical war end, with matching sync evidence, can serve as the pre-war anchor for applying that war's result. A post-war observation is not adjusted again only when its post-war balance is independently established; otherwise an apparent post-war value remains diagnostic and unresolved. A non-null `pointsAfterWar` is usable only with independently verified result evidence and, when rule inputs permit, agreement with the calculated endpoint; the history row does not independently prove that numeric checkpoint, and disagreement is unresolved. The game-war identity in `ClanPointsSync.warId` is correlated to canonical history by exact start time and normalized clan/counterpart identities; it is never compared to the auto-incrementing `ClanWarHistory.warId` (which remains the `WarLookup` relationship key). Opponent observations use the opponent clan's own canonical history and never borrow the tracked clan's delta. FWA deltas require only independently verified actual results, MM deltas remain the shared zero rule, and BL retains its complete-input gates. A missing canonical actual result, required rule input, unverified checkpoint, missing pre-war provenance, or contiguous sync identity stops reconstruction and returns the last safe observed/derived value; an unresolved baseline is terminal and later wars must not be applied to it. An `actualOutcome` that is only an expected-outcome fallback is not independently verified, and it never treats `expectedOutcome` as an actual result or crosses an unresolved history gap as certain.
- The resolver exposes typed projection coverage: `complete_reconstruction` is safe for an active-war projection, `last_known_unresolved_history` retains a diagnostic balance but is not safe to present as today's balance, and `no_usable_balance` returns `balance: null`. Battle League deltas use the shared point rules only when their inputs are complete; an incomplete BL endpoint remains unsafe unless an independently supported balance anchor establishes it. After the applicable baseline is selected, reads are scoped to the requested clan and correctly attributed counterpart, with history bounded from that baseline and archived team-size reads limited to rows that require them; the resolver remains read-only.
- Estimates and stale-site persisted fallbacks are explicitly distinct from confirmed current-matchup evidence. A delayed points-site page may leave the public matchup gate unchanged while this internal consumer remains useful from persisted history; unavailable evidence remains `balance: null`.

## 5) Feed ingestion ownership

- FWAStats JSON feed reads flow into feed-backed current-state tables, not directly into command rendering.
- `FwaFeedSyncState`, `FwaClanWarsWatchState`, and `FwaFeedCursor` own feed scheduler metadata.
- `FwaClanMatchStatsCurrent` is a recreatable derived snapshot owned by the clan-wars feed domain and rebuilt from `FwaClanWarLogCurrent`; it is not a source of raw truth.
- Commands should prefer persisted feed rows over live feed calls on hot paths.
- `FwaMatchupSighting` (#2297) is evidence, not a matchup table: a row is one unbroken run of successful WarMembers fetches showing one opponent and one roster. It is written after, and independently of, the roster sync, so capture failure never fails ingestion; it never changes after insert except `lastSeenAt`, `fetchCount`, `maxGapSeconds`, `sealedAt` and `sealReason`; it is never pruned or dropped by rollback; and episodes, pairing certainty and opponent classes are derived read-only (`FwaMatchupEvidenceAnalysis`). It adds no upstream request and has no consumer in commands or recommendations. See `docs/diagnostics/compo-matchup-capture-operations.md`.

## 6) Snapshot and reminder ownership

- `TodoPlayerSnapshot` is the authoritative render source for `/todo`.
- Current membership is owned by `clanTag`, `clanName`, and `clanMembershipObservedAt`.
- WAR is owned by `warClanTag`, `warClanName`, `warPosition`, `warSourceUpdatedAt`, `warOwnerSource`, `warOwnerWarId`, `warOwnerVerifiedAt`, `warActive`, `warPhase`, `warAttacksUsed`, `warAttacksMax`, and `warEndsAt`. `clanTag`/`clanName` are legacy WAR identity fallbacks only while `warActive=true` and dedicated `warClanTag` is absent.
- WAR ownership from tracked roster data must match the current war identity for that clan before it can influence `/todo`; `FwaTrackedClanWarRosterCurrent` carries the tracked-war identity anchor.
- RAID is owned by `raidClanTag`, `raidClanName`, `raidSourceUpdatedAt`, `raidActive`, `raidAttacksUsed`, `raidAttacksMax`, and `raidEndsAt`. `clanTag`/`clanName` are legacy RAID identity fallbacks only while `raidActive=true` and dedicated `raidClanTag` is absent.
- CWL is owned by `cwlClanTag`, `cwlClanName`, `cwlActive`, `cwlPhase`, `cwlAttacksUsed`, `cwlAttacksMax`, and `cwlEndsAt`.
- Clan Games lifecycle and progress are owned by the dedicated `gamesActive`, `gamesCycleKey`, stored baseline/point totals, and `gamesEndsAt` fields, while clan ownership for GAMES intentionally remains current membership through `clanTag`/`clanName`.
- Changing current clans does not rewrite an already-observed active WAR, RAID, or CWL owner.
- `TodoUserUsage` is the lightweight per-user activation owner for `/todo` background refresh eligibility.
- `CwlEventInstance` owns CWL event identity and lifecycle, while `season` remains display metadata rather than event identity.
- `CwlEventClan` owns the authoritative current-event pointer for a clan.
- `CwlEventWarTag` owns the war-tag-to-event mapping used to resolve later refreshes idempotently.
- `CurrentCwlRound` and `CwlRoundMemberCurrent` own live battle-day CWL timing and lineup truth for one event instance.
- The configured autorole CWL clan role is a focused live-membership consumer: role-scoped and guild-wide/scheduled `/autorole refresh` flows share one bounded CoC acquisition of each unique current-season `CwlTrackedClan` roster, use only successfully validated live rosters for that run, resolve `PlayerLink` rows in bulk, and abort before Discord mutations if any required roster is unavailable or inconsistent. Historical/round participation never substitutes for live CWL membership; the role-scoped path does not issue player lookups, refresh unrelated FWA state, reconcile unrelated roles, or update nicknames. When the CWL role is not configured, guild-wide refresh behavior remains unchanged.
- `CurrentCwlPrepSnapshot` owns the one live overlapping prep-day lineup snapshot for one event instance when the next day is simultaneously in preparation.
- `CwlRoundHistory` and `CwlRoundMemberHistory` own ended CWL round truth for one event instance.
- `CwlPlayerClanSeason` owns the derived observed current-season CWL roster summary for one event instance.
- `CwlRotationPlan` is owned by one `CwlEventInstance` plus clan through `CwlEventClan`; `season` and `clanTag` are denormalized display/query metadata, not event identity.
- Current `/cwl rotations` commands resolve the clan's authoritative event through `CwlEventClan.isCurrent` and only read or write plans for that exact event.
- Historical CWL rotation plans remain stored on their original event instance and must not block, render in, overwrite, validate against, import into, or export from a newer same-month event.
- `CwlRotationPlanDay` and `CwlRotationPlanMember` inherit event ownership through `planId`.
- Guild and personal reminder schedulers select the clan owner appropriate to the reminder type and must not emit or inherit every clan identity present on one snapshot row. Guild reminder ownership lives in `Reminder`, `ReminderTimeOffset`, `ReminderTargetClan`, and `ReminderFireLog`.
- Personal reminder ownership lives in `UserActivityReminderRule` and `UserActivityReminderDelivery`.
- Do not rebuild broad multi-source player state synchronously in command handlers when a maintained snapshot already exists.

## 7) Messaging and idempotency

- `WarEvent` is the war-event dedupe guard.
- `SyncClanReadinessSnapshot` is the immutable, per-guild/per-scheduled-sync/per-clan ACTUAL readiness snapshot used by `SYNC_ZERO_DEVIATION`. It owns exact boundary roster/readiness facts, including explicitly designated filler membership captured from the ACTUAL roster. `fillerCaptureComplete=false` means filler history is unavailable or unknown (including legacy rows); `true` with an empty tag array means exact zero designated fillers. Retrospective/history consumers must use captured `fillerPlayerTags`, not today's mutable `FillerAccount` registry. It stores audit facts only; it does not own delivery state.
- `SyncClanMemberSnapshot` is the immutable, per-guild/per-scheduled-sync/per-clan/player snapshot of persisted clan-member state available to the scheduled-sync flow. It remains the evidence source for Home establishment policy, but is not a fresh/exact-at-the-second physical observation and is not C/S/A evidence. It is intentionally separate from `AllianceClanMembershipInterval`, which remains authoritative for continuously observed alliance/CWL membership intervals. A player can validly have facts in multiple source clan contexts at one boundary; consumers must handle that ambiguity rather than collapsing the source facts.
- `HomeAwaySyncAlertSchedule` owns one durable randomized pre-sync Away-alert lifecycle for an upcoming `ScheduledSyncPost`; `HomeAwaySyncAlertDelivery` owns immutable per-user content, claims, retries, and terminal delivery state; `HomeAwaySyncAlertDeliveryAccount` records the normalized active-Home-period/account membership in that payload. A successfully sent account membership suppresses later schedules during the same continuous Away episode, and only a later unambiguous exact Home `SyncClanMemberSnapshot` boundary re-arms it. These alert tables do not own Home membership or current presence, and legacy deliveries without account memberships are not backfilled from message text.
- `SyncRetrospectiveService` is a DB-first, read-only consumer of `SyncCycle`, `ClanWarHistory`, `ClanWarParticipation`, persisted compliance, and mapped readiness snapshots. Ended-war participation coverage is complete when the canonical participation roster is non-empty and valid; it does not consult `WarLookup` team-size metadata. It preserves unknown coverage rather than converting incomplete evidence to zero and must not infer filler history from mutable registries or membership intervals.
- Tenure analytics authority: C remains strictly the nonconsecutive count of canonical-sync FWA war-roster observations in the active Home clan. S/A use canonical-sync membership evidence: active/current FWA `WarAttacks` attack-order-zero rows after shared active-war identity resolution, ended FWA `ClanWarHistory` plus guild-scoped `ClanWarParticipation`, and a separate exact canonical BL/MM `ClanWarHistory` + guild-owned `ClanWarParticipation` reader. BL/MM evidence is never relabeled as FWA and never changes C, Home establishment, or transfers. `SyncClanMemberSnapshot`, readiness snapshots, alliance intervals, and feed-backed current-roster tables do not establish, override, or veto these observations.
- FB-025A supersedes the older BL/MM-inclusive S/A rule: verified FWA participation increments eligible S/A; verified BL/MM participation is continuity-only and preserves an eligible streak without incrementing it. A BL/MM boundary must still identify one exact physical clan; a verified physical-clan change breaks S, and a verified outside-alliance BL/MM observation breaks A. Leading BL/MM evidence without a prior qualifying FWA anchor does not manufacture a streak. Exact guild-owned roster identity, safe non-empty canonical roster completeness, canonical sync-number adjacency, and one physical clan per boundary are required. BL/MM absence alone is not global alliance absence; only a verified outside-alliance physical observation or another authoritative absence can make A absent. Incomplete, unowned, unknown-type, duplicate, or conflicting BL/MM evidence remains UNKNOWN/AMBIGUOUS and cannot preserve or increment continuity. Orphaned or unrelated `ClanWarHistory` rows are ignored unless bounded guild-owned player/war participation makes the contradiction relevant. WarLookup, snapshots, current membership, and current-state tables are diagnostic or unrelated evidence only. A failed ended-war BL/MM read, or a guild-owned player BL/MM participation whose history has no sync assignment, leaves the possibly affected boundaries UNKNOWN rather than ABSENT; neither withholds verified positive membership, assigns a sync number, or bridges continuity.
- `MembershipStreakService` is a DB-first, read-only bulk consumer for derived clan/alliance streak analytics. Its evidence axis is only database-distinct canonical `SyncCycle` boundaries. It keeps the existing FWA canonicalization unchanged and combines the bounded BL/MM reader only as S/A continuity evidence. Unknown or ambiguous roster coverage is preserved, adjacent loaded boundaries require consecutive canonical `SyncCycle.syncNumber` identities, and sparse or contradictory boundaries are never bridged. Verified canonical FWA membership takes precedence over a CWL-neutral marker and increments the applicable streak; verified BL/MM membership takes precedence over a CWL-neutral marker but preserves only; persisted, player-specific CWL roster/interval and event-owned round-lifecycle timing proof may mark only otherwise UNKNOWN or ABSENT membership continuity-neutral for S/A, and a neutral boundary preserves but never increments. It never changes FWA status, C, Home ownership, transfers, canonical gaps, or persisted state, and it creates no new state owner.
- `HomeMembershipAnalyticsService` is a DB-first, read-only bulk combiner for `/link list` Home analytics. It reads active `ClanHomeMembershipPeriod` rows through `ClanHomeMembershipService` and uses one `MembershipStreakService` batch to derive non-persisted C/S/A values. C is the nonconsecutive count of resolved canonical FWA-roster observations in the current Home clan across available canonical history; the Home period selects the Home clan but its `startedAtSyncTime` is not the historical C floor. S is the FWA-counted physical-clan streak bridged by verified BL/MM continuity and A is the FWA-counted recognized tracked-alliance streak bridged by verified tracked-clan BL/MM continuity, independent of Home. Temporary Away/physical moves do not reset C, unknown historical coverage produces a lower-bound C rather than guessed membership, `+` preserves per-metric lower bounds, and pending newest coverage preserves prior display values without inventing a new observation. An authoritative latest BL/MM observation can preserve prior S/A display values without changing C or the FWA axis.
- `ClanHomeMembershipService` owns active Home-period reads and automatic establishment. It requires three consecutive exact non-filler `SyncClanMemberSnapshot` boundaries in the same currently tracked clan with complete historical filler capture; fallback participation and alliance intervals cannot qualify Home, and an active Home is never overwritten or ended by this automation.
- `HomeRosterService` is the read-only leadership read model for active Home periods. It counts only active `ClanHomeMembershipPeriod` rows for reserved slots, classifies `FwaFeedSyncState(feedType=CLAN_MEMBERS, scopeType=CLAN_TAG).lastSuccessAt` with the configured cadence freshness budget, and derives Present/Away only from CURRENT coverage plus `FwaClanMemberCurrent`; STALE and UNAVAILABLE coverage remains Unknown and does not expose current physical counts. It bulk-enriches Away locations only from fresh, authoritative, non-contradictory persisted `PlayerCurrent` evidence, uses deterministic DB name fallbacks, and annotates only pending `ClanHomeTransferCandidate` rows tied to the active Home period without mutating them. Present/Away/Unknown is never persisted.
- `ClanHomeMembershipService` also owns bulk pending-transfer reads, candidate creation, and Keep Home/Confirm Transfer domain decisions. A pending `ClanHomeTransferCandidate` never changes Home; confirmation transactionally validates the active source period and permanent destination, retains old Home history, and creates the successor `TRANSFER` period. Transfer qualification requires three ordinary exact boundaries and shared persisted CWL timing suppresses CWL or unresolved timing.
- `ClanWarParticipation` is the canonical ended-war roster observation for tenure analytics. FWA rows remain the C and S/A increment axis; BL/MM rows are admitted only through exact match of canonical `ClanWarHistory` identity, sync number, clan, match type, war times/opponent, and guild-owned participation, and are continuity-only for S/A. Incomplete or ambiguous participation remains UNKNOWN and is never backfilled into or written as `SyncClanMemberSnapshot`.
- The one-time membership-participation repair may append missing `ClanWarParticipation` rows from safely matched archived `WarLookup` canonical evidence. It never creates C/S/A counters, `SyncClanMemberSnapshot`, Home rows, or `SyncCycle` rows; unrecoverable or incomplete evidence remains UNKNOWN.
- `FillerAccount` remains the mutable guild-scoped filler-designation registry. `SyncClanReadinessSnapshot` remains the owner of exact filler-at-sync facts; neither membership-history table stores or infers filler status.
- `SyncEvent` is the sync-scoped claim/delivery owner for scheduled-sync clan goals and automatic sync retrospectives. It is distinct from `WarEvent` and never fabricates a war identity. For alliance-scoped event types, including `sync_retrospective:auto_post`, `clanTag=""` is reserved; the unique identity is `guildId + syncTime + clanTag + eventType`. These events own delivery claims, leases, terminal status, and retry state only. They do not own sync identity, participation, war history, readiness, filler facts, or retrospective metrics.
- `SyncReactionHistory` is the append-only evidence owner for bot-observed sync reaction ADD/REMOVE transitions. `TrackedMessageClaim` remains the sole current-state owner. Each accepted transition stores the canonical root, actual source/status message, Discord user, normalized clan tag, validated metadata sync time, explicit bot-observed timestamp, an explicit PRE_SYNC/POST_SYNC observation phase, and a database-generated sequence allocation order. The sequence is not commit or observation order under concurrency. It has no `TrackedMessage` foreign key, so current tracked-message cleanup cannot cascade-delete history. It is not verified Clash search timing, and malformed, stale, expired, replaced, mirror, or unresolved identities remain unrecorded.
- `ClanPointsSync` is the participating-clan cohort for automatic sync-retrospective completion. `ClanWarHistory` is the canonical ended-war proof, `SyncCycle` owns sync-number/sync-time identity, and `BotSetting` through `BotLogChannelService` owns routing plus the durable no-backfill enable boundary.
- `ClanPostedMessage` tracks posted notify/mail messages.
- `WarMailLifecycle` owns active-war mail send lifecycle state, keyed by the full active-war identity instead of `warId` alone.
- `TrackedMessage` owns long-lived tracked posts such as sync-time and base-swap flows.
- FWA Bases carryover is derived, never stored: `FwaBasesCarryoverService.resolveFwaBasesCheckDecision` is the single eligibility decision for checklist rendering/refresh, reminder candidate selection and scheduler pre-delivery rechecks (evidence-read failures fail closed). Completion state stays owned by the existing `bases_completion` TrackedMessage rows, extended with the roster the confirming human reviewed (`reviewedRosterTags`, extended — never replaced — by later genuine reviews with actor attribution preserved); reactions are bound to the digest on the stored checklist row the human saw. Historical rosters come from `ClanWarParticipation` (internal `ClanWarHistory.warId`, gated by the existing archive-completeness check; never `WarAttacks`), game-war identity of historical wars from `ClanPointsSync` correlated by exact start time and clan/opponent tags (never compared with the internal id), contiguity from consecutive `syncNumber`s, and the current roster from the identity/freshness/size-validated `FwaTrackedClanWarRosterCurrent` snapshot. Expired base-swap posts are not resolution evidence. The anchor's canonical final roster (not the reviewed list) is the first baseline and must be covered by the reviewed roster; a roster-bound completion with missing/contradictory evidence is unverified (not confirmed) in render, reminders and scheduler alike; reviewed-roster extensions use a compare-and-swap on the existing completion row; current-war sync comes from the canonical same-war ClanPointsSync evidence through `ActiveWarSyncResolutionService` with the selected CurrentWar opponent matched exactly (raw `CurrentWar.syncNumber` is never evidence). Tags are compared, never names/positions; no pollers or extra API calls.
- FWA Mail/Bases checklist automatic refresh remains inside `FwaMatchChecklistAutoPostSchedulerService`: it resolves only active current-sync `TrackedMessage` checklist rows, persists cadence/terminal markers in checklist-owned metadata, and delegates in-place reconciliation to `TrackedMessageService`. Scheduler cycles use an explicit background CoC queue context. A Mail baseline may be reused only for unavailable live lookup evidence after exact CurrentWar context-key and same-sync identity validation; successful live responses, including verified not-in-war transitions, remain authoritative. It does not create a second scheduler, repost messages, or change publication claims.
- `RepWorkActivityEvent` owns durable rep-work attribution snapshots only. It does not own mail lifecycle, sync claims, base-swap active state, or command telemetry.
- `DuskRepWorkRewardEvaluator` is a bounded, read-only consumer of `RepWorkActivityEvent`. It may classify and aggregate evidence with simulation-only rates/caps, but it does not issue currency, create claims, mutate wallets, or establish correction/reversal state.
- Do not collapse these responsibilities into one generic table or back into config blobs.

## 8) Notification routing

- `TrackedClan` owns default clan metadata plus default mail/log/notify destinations and the optional clan-owned designated chat destination (`chatChannelId`).
- `TrackedClan.leaderChannelId` and `TrackedClan.leadRoleId` remain the routing owner for the FWA weight-alert policy in `FwaWeightAlertConfig`; the policy table owns only enablement and threshold.
- `TrackedClan.repRoleId` (#2366 Phase 1) owns only the configured clan rep role ID. Role membership is derived, never stored: `TrackedClanRep` (clan → player tags) joined through trusted `PlayerLink` (player tag → Discord user), deduplicated per user, maintained by `TrackedClanRepRoleSyncService` with no Clash API calls. It reconciles on configure, rep add/remove/replace, link changes (`playerLinkChangeNotifier`), member join, startup and an hourly DB-only pass in active mode; mirror mode never writes roles. All Discord mutations (full reconcile, per-user reconcile, release) run through one exclusive in-process queue that reads fresh state inside the lock; writers call `noteRepRoleStateChanged()` after committing so an older in-flight pass stops writing (`superseded`) and the writer's follow-up reconcile applies the latest state. Roles are looked up and written only in the configured server (`GUILD_ID`). Before any write the role must still be safe (no privileged permissions or channel overwrites, bot-manageable), bound to exactly one clan (`TrackedClan.repRoleId` is unique) and not owned by another configuration purpose; otherwise the role is skipped untouched. Removals require successful source reads and a complete guild member list. Binding changes (`/clan configure`, `/clan remove`) read the previous binding, capture membership evidence, re-check ownership and save inside `runRepRoleTransition`, the same exclusive queue, so overlapping replacements cannot strand an intermediate role. Role replace/clear/clan removal then release the old role from that pre-change evidence, re-verifying before every write that the role is not bound to a clan or owned by another purpose; failures are reported for operator cleanup only when the role is verified unmanaged and unowned. The service never creates or deletes Discord roles and rep roles grant no permissions. Phase 2 (#2366): FWA Bases checklist reminders are its only notification consumer; the scheduler calls the read-only `resolveRepRoleNotificationTarget` at send time (configured server, still bound only to that clan, no ownership conflict, safe, mentionable) and pings the role in content and `allowedMentions` only when valid. Otherwise the reminder is sent without a ping and the reason is logged; there is never a fallback to `clanRoleId` or the lead role, and reminder destinations, timing, dedupe and completion checks are unchanged.
- `FwaWeightAlertDelivery` owns only durable per-clan/per-weight-submission-date claim and delivery state; it does not duplicate alert policy or routing fields.
- `LayoutAlertConfig` owns layout alert policy only; `LayoutAlertDelivery` owns per-layout/freshness-episode/target claim and delivery state, while default-channel routing remains the dynamic typed bot-log setting for the canonical post guild.
- `ClanNotifyConfig` owns per-guild notify overrides.
- `CurrentWar` may materialize per-war runtime notify flags derived from those persisted configs.
- Do not add new notification ownership fields without explicit approval.

## 9) Command determinism and performance

Hot command paths must remain fast and predictable.

Rules:

- Preferred hierarchy is: database -> cache -> external API.
- Hot commands must avoid external HTTP calls on the render path whenever persisted state already exists.
- Poll loops must avoid N+1 database patterns.
- Prefer bulk reads followed by in-memory mapping.
- Poll loops and schedulers must stay bounded by tracked scope.
- Split `/todo` background refreshes by cadence: faster tracked-clan refresh for activated users in tracked clans, slower observe refresh for activated users outside tracked clans.

Preferred pattern:

1 query -> in-memory map -> command rendering

Avoid patterns like:

for each clan:
database query

## 10) Telemetry and health

- Health endpoints must stay cheap, side-effect free, and safe for frequent probes.
- Telemetry aggregate/report tables are observability state, not command-domain source of truth.
- Add telemetry to important command and scheduler paths without making commands depend on telemetry writes to succeed.
- The optional [Dusk REST API](api/README.md) uses its own listener, off unless `DUSK_API_ENABLED` is set, runs in the active runtime only, and never changes the health endpoints. Request telemetry uses the existing API aggregate rollups. General credentials authorize the command and layout projections. A separate member credential and short-lived Vercel identity delegation authorize the signed subject's context in `GUILD_ID`. Roster and CWL routes share the `rosters:read:member` identity scope but use separate default-off role allowlists; FWA weight health has its own identity scope and role allowlist. Discord owns membership and roles, PlayerLink owns link trust, AccountRowsService resolves persisted profiles, and the weight-health API reuses persisted FWA catalog dates and shared classification helpers. Protected reads use fresh targeted Discord membership checks, bounded DB reads and private no-store responses. They make no domain writes or upstream polling calls.

## 11) Schema evolution safety

When changing table ownership:

1. Introduce the new owner table.
2. Migrate reads to the new table.
3. Backfill data if necessary.
4. Remove the old ownership field.

Never switch ownership in a single step.

## 12) Change safety rule

If a requested change appears to conflict with any rule above:

1. Stop.
2. Explain the conflict.
3. Ask for explicit approval before implementing.

## Expected scale

The system should remain stable with:

- 50-100 tracked FWA clans
- seasonal CWL registries and linked-player snapshot workloads
- thousands of war participation rows and growing archived history
- growing reminder, telemetry, and feed-state tables
- years of historical data

Design decisions should prefer long-term clarity over short-term convenience.

## FB-028B-3b independently authorized candidate boundary

The candidate path has three separate owners: exact GitHub API intake proves the completed producer attempt and selects immutable bytes; an owner-local external signer approves a canonical identity/context record; and the SSH receiver verifies offline evidence, durably reserves replay state, and publishes retained custody bytes. Selection context is never approval context. Receiver lock order remains receiver workspace lock, shared retention lock, then replay reservation; publication is atomic and no-replacement. Retention can historically reverify the signed record and context without fresh authority, reservation, consumption, activation, or production eligibility. The candidate profile, authorization, and delivery boundary remain non-authoritative and production `NO-GO`.

## FB-028B-3c immutable preparation boundary

`scripts/immutable_runtime_preparation.py` is the preparation-only consumer of one exact retained candidate. It reuses the retention store, official offline verifier, current signed authorization verifier, untouched replay reservation, and hardened runtime archive validator. It publishes complete identity-addressed runtime material outside the checkout and preserves the first unauthenticated legacy runtime in a separate protected baseline record. Preparation has no activation, pointer, migration, Prisma generation, dependency installation, Docker start, or authorization-consumption authority. Its versioned record is a handoff assertion for FB-028B-3d, not production eligibility.

## FB-028B-3d-1 durable activation transaction boundary

The retention owner also owns the versioned activation-operation table and pointer-generation fence. One unresolved transaction binds one exact prepared candidate, committed preparation metadata, independently signed activation authority, incumbent, previous-known-good release, rollback target, retry key, and operation identity. Active and previous pointers remain empty-role known-good references; every other release referenced by an unresolved transaction is recovery-protected. Missing or malformed state is never adopted, and GC cannot infer safe deletion from a filename or phase.

Activation authority is distinct from candidate delivery authority. The existing Ed25519 verifier and replay journal validate `owner-approved-production-activation-v1` forward/recovery scopes against an exact operation-context digest. Consumed replay state is reconciled only for the same durable operation; it cannot be reset, substituted, or used to authorize a new deployment. The state machine stores intent separately from observed stop/start/health outcomes, and only the isolated non-operational test boundary can supply those outcomes in this milestone. Pointers change together only after exact healthy evidence; Docker activation, migration, wrapper integration, production eligibility, and live VM claims remain outside this contract.

## FB-002 P2 reference-model transition

`HeatMapRefBucketTarget` is an additive, normalized child projection owned by the existing `HeatMapRef` parent. During P2, the parent columns remain authoritative for the version-1 content hash and legacy compatibility; the child must contain exactly the nine historical bucket identifiers with explicit nonnegative counts, including zero, and exact parent parity before target use. Missing, extra, malformed, duplicate, or tampered children are UNKNOWN. Future bucket identifiers are representable without a new column, but P2 creates no TH19 target. A later native profile needs separate source validation, approval, and a version-aware provenance/hash contract before ownership transfers. The migration is forward-recoverable: application rollback does not undo SQL, and backfill completion is not independent validation.

## FB-002 P3 native candidate-generation boundary

The native TH19 candidate foundation is a read-only diagnostic projection, not a second active reference owner. `NativeHeatMapRefCandidateService` reads the persisted `FwaTrackedClanWarRosterCurrent` snapshot and member rows only; it does not query separate `CurrentWar`/war-member evidence tables that cannot establish an exact binding. FWA feed polling and ingestion remain the owners of source data, while `HeatMapRefRebuildService`, `HeatMapRef`, `HeatMapRefBucketTarget`, the global integrity setting, and guild scheduler checkpoints remain legacy publication owners. Native generation performs no database writes, `BotSetting` writes, scheduler changes, Discord work, feed-state changes, or active-reference publication.

Native eligibility uses an explicit versioned era window and evaluation timestamp supplied by the operator. It requires a normalized clan identity, exactly 50 distinct player identities, a complete unique position set, directly observed `RAW` weights classified by `compoWarWeightBuckets`, coherent persisted war/source metadata, source-war start and update timestamps inside the supplied era window, member-to-roster correspondence, and exact roster totals. It also requires independently verified FWA match identity and member completeness. The current persisted schema does not bind the tracked roster/member snapshot to an exact `CurrentWar` identity, so DB-derived rows are explicitly marked unavailable and remain UNKNOWN; BL/MM, stale, future, mixed-timestamp, unsupported-state, duplicate, or partial evidence is never relabeled as FWA support. `FILLED_FROM_LOWER_BLOCK` and `UNRESOLVED_TRAILING_ZERO` rows are excluded and counted separately. The persisted `observedAt`/source timestamps do not prove that a newly observed war occurred; the report records that limitation rather than inferring freshness from a recent row update.
Artifact provenance records raw source-observation bounds separately from qualifying-source bounds: rejected stale/future timestamps remain visible in raw diagnostics, while only qualifying bounds are constrained by the explicit era/evaluation window. Both bounds participate in the candidate fingerprints. Invalid generator configuration raises a typed configuration error; structurally valid UNKNOWN artifacts derive their band and overall reasons from observed, qualifying, distinct-clan, and excluded-observation accounting and must survive JSON round-trip validation.

The native registry is ordered and extensible: it preserves TH19 and TH18 through TH11 and collapses TH10, TH9, and TH8-or-lower into `TH10_OR_LOWER`. The provisional candidate default is now five distinct qualifying clan rosters per total-weight band; the ten-clan scenario remains diagnostic, while authoritative publication remains separate. Supported buckets may have positive or explicit zero counts; missing, unsupported, malformed, stale, ambiguous, or insufficient evidence remains `UNKNOWN`. Native profiles do not blend seed values, copy neighboring targets, extrapolate tails, or manufacture TH19 counts. Total-weight bands are derived, not seed-bound: fixed-width (initially 100,000) intervals aligned to multiples of the width (band k covers (k*W, (k+1)*W], the first starting at 0), recorded per artifact as `bandLayout` (`fixed-width-aligned-v1`) and extended contiguously only between the lowest and highest independently supportable roster totals, so boundaries are identical across rebuilds, growth only adds bands, and there is no fixed upper catch-all. Historical generations keep their own persisted bands; artifacts without `bandLayout` (explicit legacy bands) carry no estimates and are not publishable. The only estimate is an interior band whose direct evidence is absent or below the support rule and whose two immediately adjacent bands are directly supported: its targets are the linear interpolation (mean) of the neighbours' direct averages, normalized by deterministic largest-remainder rounding (averages snapped to 1e-9 so float noise cannot decide an exact tie; remaining ties go to registry order) to exactly 50. The band's own direct counts stay direct and unsupported; the estimate is a separate `estimate` record that validation recomputes, and it persists as `SUPPORTED` targets with reason code `estimated_adjacent_band_interpolation` and below-threshold direct counts, which readers and displays mark as estimated. Wider gaps, tails, extremes and invalid evidence stay `UNKNOWN`. Algorithm identity: artifacts and generations produced with this layout, rounding and estimation carry profile version `native-reference-v3`; historical `native-reference-v2` direct-only artifacts validate only under their original floating-point rounding and may not carry a layout or estimates (the head identity, profile id plus policy version, is unchanged so reads and rollback across v2/v3 work). Publication revalidation never reuses candidate-supplied bands: it regenerates from retained evidence at the same cutoff with the canonical layout policy, so a cropped or expanded aligned layout fails the fingerprint comparison. ACTUAL and WAR state views mark estimated comparisons (`~` after the clan name, a legend line and an estimated count in the summary), including the projected band, and the HeatMapRef CSV `Evidence` column is `DIRECT`, `ESTIMATED` or `UNKNOWN`. The interpolation choice rests on a held-out comparison (`evaluateSparseBandEstimators`, `evaluateNativeHeatMapRefSparseBands` script); its figures describe only the supplied evidence and the one-band neighbour condition is not an approved reliability threshold. Deterministic largest-remainder normalization yields nonnegative integer targets summing to 50 only after complete classified counts are verified.

The candidate artifact records profile/version, ordered bucket and numeric weight-band definitions, source category/trust, era policy, threshold, evaluation/source bounds, exclusion attribution, per-band support, direct bucket totals/averages, normalized targets, a canonical source-evidence SHA-256, and a canonical content SHA-256. Runtime validation checks the full artifact contract and derived invariants before accepting the content checksum; a checksum is not source authentication or active provenance. Canonical fingerprints sort source rosters and members while preserving ordered registry/tie-break definitions; display-only formatting is not part of the content contract. These candidate fingerprints are not the v1 parent-row hash and do not constitute validated active provenance. A later approved activation would require a version-aware persisted contract, atomic publication, compatible readers, global integrity ownership, scheduler checkpoint treatment, and rollback/recovery coverage; this slice intentionally adds no migration.

Use the bounded local diagnostic entry point with explicit policy and source parameters: `npm run diagnose:heatmap-ref-native -- --evaluation-at ISO --era-start ISO --era-end ISO (--fixture path.json | --db | --retained-observations)`. Fixture output is deterministic synthetic evidence and must not be described as real-world support. The retained-observation mode reads immutable `FwaWarMembersObservation`, member, and `FwaWarMembersObservationEvidence` rows plus `FwaClanCatalog` submission dates. It processes every observation in the window in bounded pages and batches; batch sizes never change the result, and an incomplete read produces no candidate. Per clan it selects the usable roster most recently confirmed as-of the cutoff (see roster confirmation below), requiring `ingestedAt <= evaluationAt` and applying only quality revisions ingested by the cutoff. It steps back to an earlier-confirmed roster only when the later one is clean apart from its member count (empty, such as during CWL, or not 50), recording each as `SKIPPED_SIZE` lineage. It never steps around a quality conflict, structural or version problem, equal-time ambiguity, or a malformed observation available by the cutoff; the last two make the whole candidate ambiguous. Repeated identical source polls are not independent samples.

Roster observation time is never evidence that weights are new. Weight age comes from the clan submission date and from individual values observed to change between sightings in the last 30 days. A roster is excluded as stale only when the clan date is older than 30 days and no value changed; missing, later-than-roster, or conflicting dates stay age-unknown, are included, and are reported. A replay (requested explicitly, or any cutoff more than 24 hours old) never reads catalog dates and cannot be published, so publication must happen within 24 hours of the cutoff. Publication also requires the window to start exactly 30 days before the cutoff; other window lengths are diagnostic only.

An identical recapture writes no observation or evidence row, so selection orders rosters by the latest time the source was seen serving each one, as known at the cutoff. That is the latest of its first sighting, a quality-evidence revision (for example, the same roster against a different opponent) and the start of a `FwaMatchupSighting` run for it. Every roster change opens a new run, so a return from A, B back to A selects A. These times never change after they are written. A run's `lastSeenAt` advances in place and is read only when none of them falls inside the window (one unbroken run older than 30 days); it then counts only while it is at or before the cutoff. Once the run advances past the cutoff that earlier value cannot be reconstructed, and no time carried by a candidate substitutes for it: publication revalidation rejects the candidate, a retry rebuilds it without that roster (subject to the holds), and an approved hold is held again for a new review. Two rosters confirmed at the same instant are ambiguous.

A roster first seen before the window is in scope only when confirmed inside it. The newest quality revision as of the cutoff still governs, including one from before the window, so a later conflict is never stepped around. Confirmation never dates weights: the first-seen date still does, the confirmation date is only recorded as `lastConfirmedAtIso`, and an individual weight change counts only against a roster first seen before the selected one.

Capture is optional (`FWA_MATCHUP_CAPTURE_ENABLED`) and only covers fetches made while it ran, with an opponent listed. Missing coverage adds no confirmation and never removes one. Without it, a return to an earlier roster that writes no new quality revision (same opponent and quality) is still represented by the roster seen in between, and an unchanged roster with no new revision for 30 days ages out.

Targets, band sample counts, TH19 summaries and coverage all use one population: the clans present at the latest catalog sync. Observed clans outside it are excluded as `clan_not_in_active_catalog`. The candidate records the population size, a membership fingerprint and the catalog sync time, so a membership or relevant date change between generation and publication fails revalidation. A replay can only use the run-time population and says so. This is not proof of catalog state at an earlier time.

Published lineage keeps, for each selected roster, its weight-age class, clan submission date, catalog sync time and first-seen and last-confirmed dates, plus `WEIGHT_CHANGE_EVIDENCE` rows for the older observations that showed different values.

The cohort audit measures coverage against that population, one category per clan, and reports actual TH19 accounts separately from TH19 weight-bucket accounts. It also checks accuracy: an independent recalculation of every target, per-band movement across 200 seeded half-samples (bands under 10 clans flagged as thin), and a baseline that hides 5, 15 and 30 known weights on fully reported rosters and rebuilds them with the current estimation rule. It revalidates stored positions/player identities, reuses shared RAW/deferred/estimated weight resolution, and preserves unknown exact-war/source-generation authority. A candidate remains outside the P2 resolver and cannot make `/compo advice`, `/compo place`, or `/compo fill` actionable; the existing unsupported-TH19 guard and exact nine-bucket validation remain unchanged. P4 composition intelligence and production verification are still required before any activation decision.

## FB-002 P4d-2 provisional native publication boundary

The owner-approved `native-provisional-v1` policy uses two direct anchors and
five qualifying clans per band. `NativeHeatMapReferenceGeneration` and its
ordered band, bucket, target, and lineage children are additive immutable
content; `NativeHeatMapReferenceHead` is the native-only current pointer and
publication events are append-only. Publication is advisory-lock protected,
fence-checked, request-key idempotent, integrity validated, and rollback-capable.
Partial coverage is legal, but missing bands remain UNKNOWN and source authority
is `UNKNOWN_UNVERIFIED`. `/compo heatmapref` and `/compo state` may render
labeled informational native comparisons through the profile-aware calculation
engine; no native value can enter operational recommendations or activate P4e.
Legacy-v1 rows, blacklist mode, provenance, schedulers, and gates are untouched.

## FB-002 R3 scheduled native regeneration boundary (#2296 Phase 2B)

`NativeHeatMapRefRegenerationService` owns automatic native regeneration. It runs from the existing 60-second tracked-message sweep, only in the active runtime, without new polling, and is separate from the legacy `HeatMapRef` rebuild.

- **Mode:** `BotSetting` `native_heatmapref_regen_mode` is `disabled` (default, and any unknown value), `evaluate_only` or `publish`. Disabled performs one settings read and nothing else. It is also the kill switch and is rechecked inside the publication transaction. A mode change does not re-evaluate a cycle that already ended.
- **Cycle source:** only the `GUILD_ID` guild's persisted root sync posts, including expired ones. A post replaced before its sync time never happened; a newer post less than 47h after an older sync supersedes it. Evaluation is due at sync + 47h, only the newest due cycle runs, and an older cycle is never re-opened.
- **Readiness:** before a new cutoff is fixed, at least 90% of the active catalog (seen within 7 days of the latest) needs a successful `WAR_MEMBERS` clan fetch made after the sync and within the last 36h. If that is not reached 12h after the due time, the cycle fails once without evaluating. The share and age are provisional.
- **Claim and retry:** `BotSetting` `native_heatmapref_regen_state` holds one global claim taken under the lifecycle advisory lock before evaluation. The cutoff and expected head/fence are fixed at the first claim. Leases last 15 minutes; transient failures get at most 3 attempts (backoff 5 and 30 minutes) within 12h (23h after an approval). `published`, `evaluated`, `held`, `rejected` and `failed` are terminal for the cycle unless the owner acts on a hold.
- **Serialization:** claims, outcomes, approvals and mode changes take the lifecycle lock. Publication holds, in order, the publication lock, the lifecycle lock and the guild sync-post lock until commit, and rechecks there the mode, the claim token and unexpired lease, and that the cycle is still the due one. Nothing takes these in another order.
- **Outcomes:** integrity failures are `rejected` and cannot be overridden. Population shifts are `held`. A hold records a review (candidate fingerprint, evaluation cutoff, expected head/fence, gate policy, catalog sync time, reasons). `native-reference regen-approve-hold` needs that review id, is refused if the head, fence or gate policy changed or the cutoff is over 23h old (the cycle is then re-evaluated for a new review), and waives only the reviewed reasons for exactly that candidate at that cutoff; anything else is held again. Approvals are kept in `native_heatmapref_regen_approvals` (last 20).
- **Alerts:** Discord gets one generic message after the next UTC midnight, with no cycle id, reason codes or times. Detail stays in logs and `regen-status`.
- **Expiry:** a reference older than 14 UTC calendar days (provisional) reports `expired` and `reference_expired`. It stays readable as history; operational eligibility stays off regardless.
- **Holds:** no readable baseline, an operator rollback as the latest head change, too few qualified clans, a qualified-clan drop, changed bucket set, loss of supported bands, or per-band account movement. The values in `NATIVE_REGEN_GATE_POLICY` (200 clans, 5% relative drop, 1 band, 5 accounts, escalate after 2 cycles) are provisional proposals, not owner-approved thresholds.
- **Persisted validity:** `validatePersistedNativeGeneration` is the single definition used before a publication commits, on every read and for every rollback target: verified status, known algorithm version, whole-band direct or labelled estimate support, canonical v3 layout, content fingerprint and registered weight scheme.

## FB-002 P4c source-evidence boundary

`FwaWarMembersSourceEvidence` is a diagnostic-only typed boundary between raw FWAStats observations and native candidate authority. It preserves raw/accepted/discarded counts, strict row/weight/position checks, declared roster and total checks when available, opponent conflicts, local observation timestamps, order-independent source fingerprints, and deterministic reason codes. A 50-row normalized result is not completeness proof if the raw payload discarded records or the upstream source did not declare an authoritative roster size. `warNo=1`, a matching clan/opponent, a selected internal `CurrentWar`, a nearby timestamp, a roster-size match, or a generated hash is not exact-war proof.

The live WarMembers source currently lacks a durable exact upstream war identity and source-generation binding. The evidence evaluator derives parser acceptance and native-evidence eligibility per raw row through one shared parser; a parser-accepted row with an invalid position/weight remains parser-accepted but evidence-ineligible, while parser-rejected rows are counted separately. Missing source-declared size/total is `UNAVAILABLE`; declared mismatches and malformed/contradictory rows are `CONFLICTING`. Whole-source weight verification requires no parser-rejected rows, and completeness additionally requires distinct player identities and exact positions. Persisted latest-only derived rows therefore remain `UNAVAILABLE` for identity, completeness, replay, and publication authority. Candidate diagnostics and synthetic fixtures remain readable/read-only, while `sourceAuthority.referencePublicationStatus` is not `VERIFIED`. No migration or history backfill is added; an approved immutable observation owner, exact-war provenance contract, generation fencing, and compatible publication/rollback design are prerequisites to authority.

## FB-002 P4b calculation-profile boundary

`compoCalculationProfile.ts` owns immutable, validated calculation policy and the shared profile-parameterized calculation core: ordered calculation buckets, factual-to-calculation mapping, deviation penalties, representative-weight policy, action priorities, target mappings, candidate upper-bound policy, count validation, missing-slot projection, action generation, and action ranking. Profiles must be deeply frozen across nested policy objects; malformed definitions, unsafe arithmetic, invalid missing-slot bounds, and unavailable deviation evidence fail closed. Generic calculation functions can consume a profile-compatible reference/count reader independently of legacy columns; the legacy adapter retains the validated `HeatMapRef` parent/child reader. ACTUAL Raw/Auto adapters call this core (the former advice view functions in `compoAdviceEngine.ts` no longer serve `/compo advice`); `LEGACY_COMPO_CALCULATION_PROFILE` is the only active runtime profile in P4b. Selecting a profile or reading a diagnostic native candidate never establishes reference authority.

The profile-driven `/compo heatmapref` presentation retains the legacy supported columns and contributing-clan/weight-band details while adding an explicit unsupported TH19 column. Unsupported values render as `—`; supported zeroes remain `0`. Its PNG and Copy Table CSV are generated from the same profile column contract. Validated-current, verified-historical, blocked, and unavailable provenance are labeled separately; historical rows remain informational only.

Synthetic profile fixtures exercise the same projection, recommendation, candidate-window, grouped-source simulation, and filler-policy algorithms in tests, including genuinely independent reference IDs and weighted components through actual Raw/Auto/Best/Custom entry points. The reader survives Custom scoring and simulated action bases; advice retains calculation-bucket identities through generation, simulation, and evaluation; display deltas derive from validated calculation-space counts, and grouped outgoing actions decrement a deterministic populated factual source. Best Fit bounds are profile-derived and may fill a supported bucket absent from the observation map, including a previously absent synthetic TH19 display key. Unavailable action evaluations are excluded from ranking. Fixtures are not registered as runtime profiles, do not select references, and do not create native TH19 targets. P4c source evidence, P4d versioned publication, P4e separately approved activation, and P5 remaining consumers remain dependencies.

## FB-002 T1 weight-scheme foundation boundary

`compoWeightScheme.ts` is the single versioned owner of defensive-weight classification: ordered, non-overlapping weight ranges (gaps stay unsupported/UNKNOWN), plus the native bucket and compact display group each range belongs to. `compoWarWeightBuckets`, the native bucket registry, the native bucket-definition fingerprint, the native calculation profile (`deriveNativeProvisionalCompositionProfile`, scoring policy supplied separately), zeroed count shapes, `/compo state` columns and the native heatmapref columns are derived from it; the default is the verified v1 ranges and output is unchanged. A weight bucket is a defensive-weight range, never an actual town hall. Adding a town hall or changing ranges is a new scheme version plus a scoring-policy entry, not consumer edits; a bucket without policy fails closed. Scheme registry entries are append-only: a persisted generation is interpreted by the scheme whose fingerprint it carries (`bucketDefinitionFingerprint`), never by the currently active one, and an unregistered or inconsistent definition is UNKNOWN. Scoring policy per scheme version lives in `nativeProvisionalPolicyRegistry.ts`; a scheme without policy is readable but unscorable. ACTUAL/WAR roster comparison is withheld (UNKNOWN) for a generation whose scheme differs from the active one, because member weights are classified under the active scheme. Legacy HeatMapRef targets are never compared with counts classified under a non-v1 active scheme (comparisons UNKNOWN, factual counts and newer buckets still shown). Readability of a stored generation is distinct from operational eligibility, which this slice never grants (activation remains separately approved). Native references reach the projection engine only through profile-native readers over band bounds; legacy `HeatMapRef` count columns are never synthesized, and a native profile with no reader is UNKNOWN. No schema change: the existing generation fingerprint and bucket rows identify the scheme.

## November 24 — Checklist, timezone and emoji invariants

- FB-016 reminder eligibility must consume the shared Bases completion owner, not infer completion from displayed text alone. The scheduler rechecks persisted completion before claim, after claim and immediately before send; lookup errors at those gates suppress delivery, and a newly completed clan releases a claimed marker. Preserve the existing offsets, validated legacy aliases, stale/contradictory isolation, base-swap suppression and uncheck/recheck semantics. External Discord send and database state are not atomic. PR #2166 adds source-path regression coverage using a Prisma seam; it is not live production evidence.
- FB-023 local time extraction for sync conversion and modal defaults uses explicit `hourCycle: "h23"` without overriding `hour12`. ICU h24 midnight can turn hour 24 into a next-day UTC date and shift the resolved instant backward. Preserve exact sync identity, validation and existing two-pass DST behavior; nonexistent times retain the existing mapping rather than a newly invented policy.
- FB-021 actual Town Hall emoji presentation uses the shared `src/helper/townHallEmoji.ts` application-inventory resolver through TH19; public roster shortcode expansion remains presentation-only. Expected TH19 token is `<:th19:1572442203844902932>` subject to actual application inventory. Preserve missing-emoji fallbacks, TH1–TH18, role rules and composition weight buckets independently. Do not hardcode credentials or require new live API reads for every render.

## FB-028B-3d-2 immutable lifecycle boundary

The activation transaction remains the sole lifecycle intent and pointer owner;
retention remains the sole retention/GC owner. The lifecycle consumer holds the
canonical deployment → retention locks with an owner check, re-fsyncs and
replays the exact durable proof immediately before Docker disruption, persists
intent before each restart/rollback boundary, and reconciles actual Docker
state after interruption. Exact IDs, image digests, process incarnation,
mounts, runtime tree integrity, actual environment/network/port/rootfs
configuration, and fresh identity-bound health are evidence; names, labels,
ports, and generic HTTP status are not identity proof. The operational
observation schema is a strict extension of the historical isolated-harness
schema, is gated by a private inspection ticket, and retains superseded
observations instead of rewriting terminal history. Direct startup uses the
prepared compiled entry point, carries the source commit as `BUILD_SHA`, and
never runs migrations or build steps.

The boundary is deliberately not connected to the production wrapper or
eligibility path. Automatic restart is disabled, and explicit committed-runtime
restart is permitted only with a durable restart intent, same-image/same-runtime
revalidation, and fresh health. Rollback independently verifies the exact
retained target before containing a failed or partial candidate; authenticated
targets are reverified against their own archive/provenance and legacy custody
stays unauthenticated. These checks assume trusted host ancestors and Docker
custody and do not claim protection against a privileged host actor.

## FB-002 shared roster scoring boundary (#2162)

`compoRosterScoring.ts` is the single owner of numerical roster compatibility for advice, placement, replacements, fill and incomplete-roster planning; consumers must not recompute it. The provisional policy `similar-core-v1-provisional` compares a roster's ranks 11-40 (heaviest first, actual weights) with each real reference roster: similar means a mean per-account difference of at most 4,800, and the score is the mean Gaussian closeness (scale 4,000). It is relative compatibility from the exploratory evidence in [the assessment](diagnostics/compo-tools-intent-assessment.md), never a matchmaking probability; its thresholds are not owner-approved, and changing them is a new policy version. Total weight and top-ten differences are context, not restrictions. Whole-roster and legacy penalty-bucket measures exist for comparison only. A score needs exactly 50 distinct accounts with known weights supported by the weight scheme that produced the generation, and at least five references after excluding the clan itself; anything else is UNKNOWN. A reference population containing any malformed, unsupported or repeated clan roster is UNKNOWN as a whole, never scored as a smaller cohort. Every simulated change is re-sorted and rescored.

`NativeHeatMapRefPopulationService` rebuilds the population from the current generation's `SELECTED_QUALIFYING` lineage and the immutable observations it names, with the shared weight resolution and anchor rule. It never selects evidence, polls or writes. It recomputes each canonical roster fingerprint from the stored members and applies the generator's member-structure rules, with one observation per reference and one reference per clan. Deferred weights are not stored with a generation, so one that used any is UNKNOWN; current deferments are never substituted. Missing, altered or invalid evidence, or rebuilt band counts that differ from the persisted sample counts, make the whole population UNKNOWN. A load of 421 rosters took about 0.3 s against local PostgreSQL. It reports generation identity and expiry; it grants no operational eligibility itself.

`compoRosterCompletion.ts` plans around existing members and scores only through the scorer. Each reference roster seeds one completion: members are matched rank for rank into it and the unmatched positions are the weights to recruit, so no band is selected. Acceptable alternatives score at least 90% of the best (`completion-v1-provisional`, not owner-approved). Vacancies are filled before any replacement; swaps are offered only for a full roster and only when the score rises. Equal scores are ordered by closeness to the median reference weight at each rank, then away from the lighter low end. Recruit ranges and priorities summarize tested combinations only; they are not interchangeable weights, and actual incoming accounts must be rescored. A member list that is not proven current, a weight no source provides, duplicates, over-capacity, conflicting weight keys or an unusable or expired reference is UNKNOWN, and an expired reference yields no score. Membership integrity (rows, identities and bucket totals) is checked independently of weight completeness. Returners, assumed weights and fallback weights only shape results labeled hypothetical or conditional, and a hypothetical score, including the baseline for swaps, never replaces the factual one. The ACTUAL adapter keeps PlayerCurrent and WAR fallback weights unknown on the member and passes them separately.

`CompoOperationalReferenceService` is the single owner of operational eligibility; advice, and later placement, replacement and fill, load their reference there. It requires the `BotSetting` `compo_operational_reference_activation` to be exactly `enabled` (default and any other value: disabled, and nothing else is read), a head of the native profile and policy, a population the loader can rebuild and verify, age within the provisional maximum, the active weight scheme and at least five rosters. Each request rebuilds and verifies the current generation once and uses that one population throughout, so publication, rollback and evidence altered under an unchanged head all take effect on the next request without manual re-pinning. Nothing is cached between requests, and readiness checks run the same verification. Only the operator script changes the switch; publication and scheduled regeneration never do. Enabling it is a separate owner approval.

`/compo advice` renders from this boundary: ACTUAL plans with the completion planner, WAR evaluates the persisted war roster with the scorer and never derives vacancies from missing positions. The WAR summary and member rows are read in one repeatable-read transaction and scored only when they agree; a full roster also needs 50 distinct positions within 1-50. The loader alone reads the head, once, and validates its profile and policy, so that read pins the request population. Weight display groups and rushed classification derive from the weight scheme. Player names are rendered only into responses private to the requester. CWL returners are active home members absent from the roster whom an authoritative live observation younger than 6 hours places in a CWL clan of the season; they only form the planner's hypothetical scenario. Without an eligible reference the command shows roster facts and no recommendation; it does not fall back to legacy band advice.

`/compo place` and replacement evaluation use the same boundary through `CompoPlacementService`: one reference load per request serves every clan and simulation, and a request never mixes generations. An incomplete clan is evaluated by recompleting the roster with the incoming account at its exact weight; a full clan by single-account swaps; both compare against the same clan-excluded reference population. Fit confidence is one shared rule for staff and applicant output: an open slot is `supported` only with evidence weights, a successful returner lookup, no absent home member of unknown whereabouts and, when returners exist, a remaining slot whose simulated fit holds; an unsimulated swap never proves no fit. The result distinguishes a fit, no fit and unknown per clan, and no eligible clan from insufficient evidence; it accepts a candidate-clan filter and has an applicant projection without scores, targets or identities (no applicant command uses it yet). There is no legacy HeatMapRef fallback, and it reserves or transfers nothing. `/compo fill` loads its reference here too (#2164). The remaining legacy HeatMapRef consumers are classified in [the composition consumer inventory](diagnostics/fb-002-composition-consumer-inventory.md).
