# Dusk Discord message leveling and Level Up Presents

**Status:** Proposed for owner decisions; L0 contract and tracking only. No runtime behavior is implemented or activated by this document.
**Reviewed baseline:** `dev@76791948140494f7ef62e27b9773e56c48ff9c46` (2027-01-02).
**Parent issue:** [#2944](https://github.com/tonykslee/ClashCookies/issues/2944).

## Problem and outcome

Members need a persistent, guild-local way to see their Discord conversation progress and the current Duskits earning rules. A member who reaches an eligible level may receive one free, unopened Level Up Present. Opening it settles one fixed, previously chosen reward of 1–10 Duskits through the existing guild wallet and ledger.

The activity is based on Discord messages only. It is independent of Clash account activity and must work for community-only, FWA, competitive, and mixed servers where Dusk is allowed. It does not alter existing earning sources, Market products, giveaway roles, or operational features.

## Contract status and reconciliation

The supplied v1.0 spec is the product proposal. Its 120-second cooldown, curve, reward distribution, optional analytics, and presentation defaults remain **proposed**, not approved economy policy. Implementation of reward issuance or settlement waits for the owner decisions at the end of this document. Code and guild settings must default off even after implementation.

Reconciled against the current repository:

- The member experience is the existing private `/duskit` portal. The proposed `/level` command is dropped; it conflicts with the explicit portal requirement and would add a separate registration surface. `/dusk` remains administrator setup.
- `/duskit` currently enrolls the member and opens their private wallet. The wallet shows a weekly quest summary, not a complete dynamic earning guide. Add an Earn view that reads effective rules from their actual owners; do not maintain a duplicated permanent rate table.
- Use the existing Duskits coin helper/asset and Dusk visual conventions. Do not invent a Discord custom emoji ID; a gift icon and clear text are sufficient.
- `DuskLedgerService` remains the sole owner of currency, wallet balances, earning claims, and accounting entries. A present is an inventory item, never a second balance or wallet.
- Message progress belongs to a Discord activity domain, not `ActivityService` or `ActivitySignalService`, which own Clash activity.
- The current Discord client requests `MessageContent` conditionally for ticket transcripts. This feature must not silently enable that privileged intent. Content-dependent prefix exclusion or repeat filtering needs an approved, verified availability path; otherwise hold reward eligibility or explicitly constrain the behavior before implementation.
- Raw message analytics are off by default. No message content, attachment, or content digest is persisted or logged. The feature does not crawl history, add voice/presence/reaction activity, or make per-message Discord REST or Clash API calls.
- Leveling and present issuance are independent guild switches, each default off. Turning a switch off or applying a runtime hold never backfills a level, gift, or Duskits. A durable crossing records whether a present was eligible at that crossing; later settings do not rewrite it.
- Public leaderboard and level-up notifications are opt-in. The default is private progress and a silent inventory update. No unsolicited DM, default ping, cross-guild ranking, or public wallet/present data.

## User-visible behavior

1. An eligible guild member sees their level, total qualifying messages/XP, progress to the next level, and their own present inventory privately in `/duskit`.
2. The private Earn view states the currently effective message cooldown, level curve/version, present reward range and state, caps, enrollment/eligibility, guild feature status, and any hold or unavailable reason. It distinguishes message XP from raw observed-message analytics.
3. A qualifying message advances progress by exactly one XP after guild and feature gates, channel exclusions, freshness, deduplication, repeat defense (when available), and the global per-member per-guild cooldown. Rejected messages do not restart the cooldown. Another channel in the same guild cannot bypass it; another guild has independent progress and cooldown.
4. Crossing a level while both the activity and present policy are enabled and the member is eligible creates exactly one present for that crossing. The reward is drawn once as an integer 1–10 at durable issuance and remains hidden until open. Notifications do not create or settle presents.
5. Opening an eligible present is idempotent across concurrent clicks, retries, and restart. The already-snapshotted amount is credited once via the existing ledger and shown privately. An ambiguous DB or ledger result remains reconcilable; it never rerolls or blindly retries a non-idempotent external effect.
6. Level and wallet state are scoped by `(guildId, opaque Dusk identity)`. A second guild cannot read or mutate the first guild's progress, gifts, or wallet.

## Proposed policy and deterministic rules

These are the supplied proposal, not final approvals:

- Start XP at 0. One accepted message is 1 XP. Cooldown defaults to 120 seconds, configurable 60–600 seconds, one global cooldown per member per guild. Equal-to-boundary messages qualify. Rejected messages do not move the accepted timestamp.
- From level `L`, the next level costs `10 + 5L` XP. Cumulative threshold is `T(L) = 10L + 5L(L−1)/2`. Derive level as the greatest `L` with `T(L) ≤ XP` using integer-safe boundary checks. Keep cumulative XP monotone; no seasons, decay, XP purchases, resets, or admin grants in v1.
- Every eligible crossed level awards exactly one free present. Reward is uniform integer 1–10 using `crypto.randomInt(1, 11)` at issuance, persisted before it can be opened. Tests inject a deterministic sampler. No expiry or reroll.
- No extra weekly present cap is proposed. This is an exception to existing routine earning caps and requires affirmative approval plus a reviewed ledger accounting path before reward code can be considered ready.
- Eligible input is human-authored messages in supported guild text channels and threads; exclude unsupported forum/system channel types after confirming current discord.js types. Exclude bots, webhooks, system and interaction events, DMs, configured channels/categories, command channels, and existing `!` prefix commands. Threads inherit parent and category exclusions. Attachments and short natural replies can count. No minimum length or semantic content scoring.
- Apply exclusion precedence in this order: guild/platform/feature/hold; bot/webhook/system; channel/parent/category; prefix/interaction; freshness/deduplication; optional repeat defense; cooldown. An excluded or rejected message never resets cooldown.
- Enforce a live event window (proposal: no more than 24 hours stale and at most 5 seconds future), no replay before activation, unique message receipt, and monotone accepted event timestamps. Edits do not award; deletes do not reverse XP or gifts.
- Optional repeat defense is best effort only: bounded in-memory recent digest state, per-process keyed digest, exact consecutive repeat suppression for a proposed 10 minutes, no persisted text/digest. It cannot be claimed when message content is unavailable.
- If raw observed counts are approved later, count only distinct human messages in explicitly configured analytics scope, with private channels excluded by default. Counts are approximate from enablement time, never historical Discord totals. Proposed daily UTC aggregation and 90-day retention need privacy review. It remains disabled until retention and erasure behavior are approved.

## Domain and state ownership

| Domain concept | Authoritative owner | Required boundary |
| --- | --- | --- |
| Platform access, runtime, stage and guild eligibility | Existing `PlatformGuildAccess`, `PlatformFeaturePolicy`, active runtime | Existing deny-first access checks remain. Add a separate internal `discord-leveling` feature gate, initially off; do not assign the `/duskit` command to two catalog features. |
| Guild desired settings/revision | Existing `DuskGuildEconomySettings` | Independent activity and present switches default off; use saved guild revision and channel IDs. Missing/unreadable config fails closed. Any replacement authority requires separate architecture review. |
| Observed and qualifying Discord activity, progress, cooldown, message receipts, level crossings | New Discord activity service | Guild + opaque identity only; atomic admission and dedupe. No Duskits accounting. |
| Present identity, fixed reward snapshot, open state | New Level Present service | Unique guild/identity/level source; immutable issue snapshot; no expiry in v1. |
| Currency balance, present-opening source claim, settlement and lifetime earned | `DuskLedgerService` only | No direct wallet writes. Open and ledger claim need an atomic or durably idempotent boundary. |
| Enrollment and identity mapping | Existing `DuskGuildEnrollmentService`, `DuskIdentityBinding` | Use the existing opaque identity. Creating activity progress must not enroll a member or create a wallet. |
| Runtime earning hold | Existing Dusk earning control and platform/runtime policy | Check at actual admission and ledger settlement. No mirror writes or value while held. Define treatment of already-issued gifts under a hold before activation. |
| Message delivery | Existing runtime lifecycle and Discord client | One lifecycle-managed `messageCreate` listener; activity intake is isolated from prefix routing. No separate client listener or message logging. |

The schema must be normalized and additive. Candidate records are activity progress, short-lived message receipts, level milestones, and presents. Level is computed from XP rather than stored as competing authority. A single migration owner owns `prisma/schema.prisma` and one reviewed migration. Exact model names and composite foreign keys are finalized only after existing identity, erasure, and ledger constraints are reviewed.

Message receipts use a stable compact digest of Discord message ID, not content, and remain longer than the acceptance window (proposal: 48-hour receipt TTL with 24-hour freshness). Receipt and counter/progress changes commit atomically. Retention cleanup is bounded and never removes a receipt inside the accepted replay window.

No alternate Discord-ID-to-identity map is allowed. The existing Dusk erasure projection exists, but the repository diagnostic says authenticated erasure journal replay and its startup gate are not implemented or verified. New long-lived progress and gift records therefore need an explicit privacy/deletion contract and real erasure integration plan before schema work is approved. Do not claim deletion support or quietly create a second mapping. Raw analytics stay off in the meantime.

## Message and settlement transactions

### Activity admission and crossing

1. Before database work, reject unavailable platform guilds and disabled feature/settings. Use gateway fields only; no API fetch per message.
2. In one database transaction, recheck authoritative guild configuration/revision, the active-production gate, earning hold, and the identity/enrollment rule that the owner approves. Serialize per guild + identity or use tested conditional updates.
3. Claim the unique message receipt, apply cooldown against last accepted message only, and atomically update progress and crossing milestones. Duplicate, stale, future, out-of-order, excluded, disabled, held, mirror, or pre-enrollment events never grant currency.
4. Decide present eligibility at crossing time. Persist the outcome and reason. Persist a fixed sampled reward only when a present is actually issued. A notification is a later best-effort effect and cannot gate a crossing.

### Present opening

1. Authorize only the owning member in the same guild; recheck runtime, platform, config and earning hold.
2. Lock the unopened present and use its immutable amount and source identity. Call the existing ledger earning path with a stable source claim and idempotency key.
3. Mark opened and link the ledger entry in the same database transaction where supported. If current ledger APIs cannot provide the required atomicity, add a narrowly scoped ledger-facing operation before opening is enabled.
4. A confirmed failure leaves the present unopened. An uncertain outcome is held for reconciliation and cannot be resampled, blindly reissued, or refunded as if no settlement occurred.

## Privacy, rollout and operations

- Qualified message count is the XP source of truth and may be shown only to the member by default. Raw observed counts are a separate optional metric with a separate label and start time.
- Never store message text, attachment URLs, or full message payloads. Do not log message text, message IDs, content hashes, or per-message user history.
- Review erasure, deletion, guild departure/rejoin, retention and identity rotation before a migration. No new CoC or Discord API requests, queue, broker, paid service, or other infrastructure.
- Use an XP-only measurement phase before any presents are enabled, then a limited reward pilot only after reviewing levels/day, presents issued/opened, operator-only pending liability, participant percentile issuance, rejection/repeat rates, unusually fast accounts, and existing earnings. Proposed inspection trigger is more than 10 presents per identity in 7 days or unusual repetition; it is not a ban or accusation.
- Changing the cooldown or progression curve after launch requires an approved, versioned forward policy. Never silently delevel members, change fixed presents, mint backpay, or alter already-promised rewards.
- Implementation acceptance and activation approval are separate. Every feature switch stays off until separately approved for a named test guild and policy revision. No main promotion, production change, rollout, public announcement or reward grant is authorized by this planning work.

## File ownership and implementation order

One integration coordinator owns shared contracts and serial integration. No parallel worker edits the same central file. The central-file sequence is: (1) privacy/erasure contract, (2) schema and one migration, (3) ledger entry point, (4) guild settings and feature policy, (5) message listener integration, (6) `/duskit` portal, (7) registration/intent changes only if proven necessary. Domain-only modules may be developed in parallel after their interfaces are frozen.

| Order / owner | Exact paths | Contract |
| --- | --- | --- |
| 1. Coordinator: privacy contract | `docs/specs/dusk-discord-leveling.md`; existing identity/erasure evidence in `docs/diagnostics/tb7-guild-local-wallets.md` | Decide retention, deletion, enrollment and erasure integration before adding subject-bound data. There is no verified erasure replay service to call today. |
| 2. Coordinator: schema/migration owner | `prisma/schema.prisma`; one new `prisma/migrations/<timestamp>_discord_leveling/migration.sql`; `docs/architecture-contract.md` | Sole owner of the additive model and one reviewed migration. Freeze composite guild/identity constraints before any dependent service work. |
| 3. Present/ledger owner | New `src/services/duskPresent/DuskPresentService.ts` and tests; sole owner of `src/services/DuskLedgerService.ts` integration | Use a frozen ledger-facing source-claim contract; fixed issuance snapshot and one-time settlement; no direct wallet writes. |
| 4. Coordinator: config/policy owner | `src/services/DuskGuildEconomySettings.ts`; `src/services/platformPolicy/featureCatalog.ts`; focused policy tests | Add independent default-off guild switches and internal feature stage. Keep `/duskit` under its existing command feature. No privileged MessageContent intent changes. |
| 5. Activity owner | New `src/services/discordActivity/DiscordActivityService.ts`, `src/services/discordActivity/levelCurve.ts`, focused activity tests; sole owner of `src/listeners/messageCreate.ts` integration | One lifecycle listener, bounded DB-first path, receipt/cooldown/level contract. Listener integration follows the frozen gate/config contracts; do not edit Market modules or registration. |
| 6. Portal owner, after overflow integration | `src/commands/Dusk.ts` and focused command/privacy tests | Add the private Earn/profile/inventory route using the existing portal. Wait until #2938/#2940 Dusk continuation work is integrated or explicitly rebased and coordinated. Do not add `/level`. |
| 7. Coordinator: registration/intent owner | `src/services/AdditionalGuildCommandRegistration.ts` only if registration changes are proved necessary; `src/ClashCookies.ts` only if already-approved intent behavior requires a change; full feature tests and runbook/spec docs | No new command is planned, so registration changes should normally be unnecessary. No intent expansion without explicit review. Run integration preservation and final combined review. |

The documented base for all proposed slices is `dev@76791948140494f7ef62e27b9773e56c48ff9c46`. Before implementation, the coordinator must refresh `origin/dev` and choose one shared integration base. The Market expansion is independently active and not part of this work; do not cherry-pick, edit, or ask its worker to change anything. If the Market branch lands first, rebase the leveling integration contract onto the resulting `dev` and revalidate the schema/ledger interfaces before coding.

## Slice plan and dependencies

All slices are planned for default-off code only. Their acceptance does not activate a guild.

| Slice | Deliverable and owned files | Blocked by | Consumer-level acceptance and tests |
| --- | --- | --- | --- |
| L1 — Privacy, schema, settings and frozen contracts | Coordinator resolves identity/enrollment/erasure and hold boundaries; owns schema, single migration, guild settings, feature gate and shared interfaces. | Owner decisions below; current Market schema/ledger handoff must be reconciled at its chosen integration base. | Migration is additive and rehearsed against representative existing schema; settings missing/default-off fail closed; same-guild composite constraints, identity/erasure path, config revision and hold tests pass. No value is issued. |
| L2 — Discord intake and level progress | Activity lane implements lifecycle intake, dedupe, cooldown, exclusions, freshness, progress and curve. | L1 | Boundary tests for curve thresholds, 120-second equal boundary, rejected-message cooldown behavior, duplicate/concurrent messages, guild isolation, excluded channels, stale/future/out-of-order events, restart, mirror/disabled/held and approved enrollment semantics. No wallet writes. |
| L3 — Level Present issuance and opening | Present lane implements crossing eligibility, inventory, fixed reward snapshot, open and ledger idempotency. | L1 and L2's crossing contract. L2 and L3 may develop in parallel only after L1 freezes the event/milestone interface; integrate serially. | Concurrent duplicate issue/open and restart leave exactly one present and one ledger credit; persisted reward stays in 1–10; transaction failure and ambiguous settlement reconcile without reroll; existing caps/ledger invariants are exercised. |
| L4 — Private `/duskit` Earn, progress and inventory | Portal owner adds the member-facing dynamic guide and private progress/present views in `src/commands/Dusk.ts`. | L1–L3 plus #2938/#2940 Dusk command-continuation integration point. | Private view shows effective current rules/status and accurate level/progress/inventory; no static rates or public cross-guild data; stale controls cannot open another user's present; existing wallet/history/Market behavior remains. |
| L5 — Integrated acceptance and safe pilot readiness | Coordinator integrates slices, closes privacy/operational docs, and prepares an XP-only test-guild checklist. No activation. | L1–L4; exact combined head | 10 qualifying messages spaced at least 120 seconds produce level 1 and one eligible gift; opening raises only that guild's wallet by exactly its stored reward. Duplicate/concurrent/restart, second-guild isolation, disabled/held/mirror and enrollment negatives pass. Existing earning, wallet, Market, war, CWL, mail, sync, shop and transfer regressions pass. Test-only evidence; switches remain off. |

Tracker links: [L1 #2945](https://github.com/tonykslee/ClashCookies/issues/2945), [L2 #2946](https://github.com/tonykslee/ClashCookies/issues/2946), [L3 #2947](https://github.com/tonykslee/ClashCookies/issues/2947), [L4 #2948](https://github.com/tonykslee/ClashCookies/issues/2948), [L5 #2949](https://github.com/tonykslee/ClashCookies/issues/2949).

Practical parallelism: after L1's frozen contract, L2 and L3 can proceed on disjoint domain modules, with L3 using the milestone contract and a test adapter until L2 lands. The config/policy integrator owns central shared files. L4 is held off `Dusk.ts` while #2940's `/dusk` continuation work is unresolved. The coordinator integrates each slice serially and runs the repository-prescribed preservation check and combined review; no agents or shared migration work are spawned in L0.

## Verification scenarios

- **Happy path:** authorized test guild, approved switches, eligible enrolled member, 10 qualifying messages at or beyond cooldown boundaries → level 1, exactly one private unopened present; open → stored 1–10 amount and one matching ledger credit.
- **Duplicate/concurrency/restart:** replay same Discord message ID, concurrent intake/open clicks, service restart, and recovery after uncertain transaction → no extra XP, present, reroll, or currency.
- **Guild isolation:** repeat in a second guild; the first guild's progress, present and wallet do not change.
- **Negative paths:** feature/guild disabled, platform refusal, earning hold, mirror runtime, excluded channel/category/thread, bot/webhook/system/interaction, prefix command, duplicate, stale/future/out-of-order event, and the approved pre-enrollment rule do not grant value.
- **Existing behavior:** current Dusk ledger caps and source claims, account enrollment, existing Market and generic shop, war/CWL/mail/sync, and transfers stay intact.
- **Privacy:** private responses, no text logging/persistence, raw analytics disabled, erasure/retention path proven before any retained subject data ships.

## Owner decisions that gate implementation

1. **Economy cap and issuance:** approve or reject one 1–10 present per eligible level with no weekly cap, and approve the explicit ledger policy that applies to opening. This is the largest inflation decision; the proposal estimates roughly 77 Duskits/month at 20 qualifying messages/day and a theoretical 500.5/month at the 120-second ceiling.
2. **Enrollment boundary:** should members accumulate progress before `/duskit` enrollment (with no retroactive gifts), or should XP and levels start only at enrollment? The spec forbids pre-enrollment currency/backpay but does not fully resolve progress visibility.
3. **Privacy lifecycle:** approve the required retained progress/gift data, retention and deletion semantics in light of the currently unimplemented Dusk erasure replay. Approve raw observed analytics only if its 90-day proposal and erasure behavior are acceptable; otherwise it stays off.
4. **Message content access:** confirm the no-privileged-intent path is sufficient for strict prefix exclusion/repeat filtering, or approve a specific gated alternative. No gateway intent is requested by this plan.
5. **Cooldown and curve:** approve 120 seconds, 60–600 range, and `10 + 5L` fixed progression for the first cohort. Curve changes after launch need a separate versioned migration/policy.
6. **Held gift behavior:** decide whether a present already issued before a later earning hold may be opened during that hold or must wait until the hold lifts. No monetary settlement may bypass the existing hold.

Notifications, public ranking, present art, and raw analytics are proposed optional features and remain off; they do not block XP-only implementation once the above privacy and activity semantics are resolved. No custom role, paid mechanism, historical import, or Market change is in scope.

## Baseline evidence

- Checkout inspected: branch `work`, clean at `76791948140494f7ef62e27b9773e56c48ff9c46`; one-time `git fetch origin dev` succeeded and `origin/dev` is the same SHA.
- `src/listeners/messageCreate.ts` has one `WeakSet`-guarded lifecycle-managed listener and routes messages to the prefix service; errors are logged without text.
- `src/services/PlatformDiscordClient.ts` applies guild access before event fan-out. `featureCatalog.ts` assigns `duskit` to an existing Duskits feature; `AdditionalGuildCommandRegistration.ts` currently keeps it pilot-only.
- `src/commands/Dusk.ts` contains the admin `/dusk` setup and member `/duskit` wallet, enrollment, history and Market interactions. Earning setup and current quest data exist, but not the requested complete member Earn guide.
- `DuskGuildEnrollmentService.ts` enrolls on first deliberate `/duskit`, resolves the existing opaque Dusk identity, and filters earning candidates against enrollment time. `DuskLedgerService.ts` owns wallets and ledger operations. `prisma/schema.prisma` already has `DuskIdentityBinding`, `DuskGuildEnrollment`, guild-local wallets and an erasure projection.
- `docs/diagnostics/tb7-guild-local-wallets.md` states erasure journal replay and its startup gate remain unimplemented/unverified. Production state and flags were not read.
- The Market expansion branch `feature/dusk-market-expansion` exists remotely at `5d254420f0bd1584337ad97331fdceab42a079ef`, 12 commits ahead of baseline, with no PR. GitHub compare shows it changes Prisma schema, `DuskGuildEconomySettings`, GuildShop/entitlement code, and adds `src/services/duskRewards/*` including grant-store/ledger-facing work. It is a contextual conflict boundary, not authority for leveling and not edited here.
- PR #2943 (`feature/discord-message-continuation`) is open on #2938. It is a partial implementation, and its remaining scope includes #2940's `/dusk` continuation. Its currently changed file list does not yet include `src/commands/Dusk.ts`; this plan still avoids concurrent Dusk edits until that integration point is resolved.
- Existing Dusk Market is tracked separately under #2689–#2691. Those issues remain off sale, and none is reused as the leveling parent.
