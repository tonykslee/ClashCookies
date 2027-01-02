# Dusk Discord message leveling and Level Up Presents

**Status:** Product policy approved by Tony on 2027-01-01 23:30 PT. L1 implementation is available for review in [PR #2952](https://github.com/tonykslee/ClashCookies/pull/2952) at `c743638c`; its default-off contracts cannot activate the feature. No runtime feature is active.
**Reviewed baseline:** `dev@76791948140494f7ef62e27b9773e56c48ff9c46` (2027-01-02).
**Parent issue:** [#2944](https://github.com/tonykslee/ClashCookies/issues/2944). **L1:** [#2945](https://github.com/tonykslee/ClashCookies/issues/2945).

## Problem and outcome

Members need a persistent, guild-local way to see their Discord conversation progress and the current Duskits earning rules. A member who reaches an eligible level may receive one free, unopened Level Up Present. Opening it settles one fixed, previously chosen reward of 1–10 Duskits through the existing guild wallet and ledger.

The activity is based on Discord messages only. It is independent of Clash account activity and must work for community-only, FWA, competitive, and mixed servers where Dusk is allowed. It does not alter existing earning sources, Market products, giveaway roles, or operational features.

## Contract status and reconciliation

Tony approved the policy below on 2027-01-01 23:30 PT. The economy and activity choices in the prior L0 draft are superseded where they conflict. All new platform and guild features remain off by default; this approval does not authorize activation, production access, deploy, main promotion, or live rewards.

Reconciled against the current repository:

- `/level` is the quick progress command, with an optional per-guild leaderboard. It must not enroll the caller. `/duskit` remains the private Earn and gift experience; `/dusk` remains administrator setup.
- `/duskit` currently enrolls the member and opens their private wallet. The wallet shows a weekly quest summary, not a complete dynamic earning guide. Add an Earn view and gift inventory/opening route that reads effective rules from their actual owners; do not maintain a duplicated permanent rate table.
- Use the existing Duskits coin helper/asset and Dusk visual conventions. Do not invent a Discord custom emoji ID; a gift icon and clear text are sufficient.
- `DuskLedgerService` remains the sole owner of currency, wallet balances, earning claims, and accounting entries. A present is an inventory item, never a second balance or wallet.
- Message progress belongs to a Discord activity domain, not `ActivityService` or `ActivitySignalService`, which own Clash activity.
- The current Discord client requests `MessageContent` conditionally for ticket transcripts. This feature must not silently enable that privileged intent. Content-dependent prefix exclusion or repeat filtering needs an approved, verified availability path; otherwise hold reward eligibility or explicitly constrain the behavior before implementation.
- Raw message analytics are off by default. No message content, attachment, or content digest is persisted or logged. The feature does not crawl history, add voice/presence/reaction activity, or make per-message Discord REST or Clash API calls.
- Leveling and present issuance are independent guild switches, each default off. Everyone can level after feature activation, before enrollment, without a linked Clash account. Presents are allowed only at future level crossings after guild enrollment; no prior level is backfilled. Turning a switch off or applying a runtime hold never backfills a gift or Duskits. A durable crossing records whether a present was eligible at that crossing; later settings do not rewrite it.
- `/level` progress is private by default. The optional leaderboard is guild-local and off by default. Level-up notifications are off by default; no unsolicited DM, default ping, cross-guild ranking, or public wallet/present data.

## User-visible behavior

1. `/level` shows the caller's guild-local level, total qualifying messages/XP and progress to the next level. A per-guild leaderboard is optional, guild-local and off by default. `/level` never auto-enrolls.
2. `/duskit`'s private Earn and gifts views state effective rules, cooldown, curve/version, present reward range and state, separate issuance cap, enrollment status, guild feature status and any hold/unavailable reason. It distinguishes message XP from raw observed-message analytics. A member need not link a Clash account to earn level presents.
3. A qualifying message advances progress by exactly one XP after guild and feature gates, channel exclusions, freshness, deduplication, repeat defense (when available), and the global per-member per-guild cooldown. Rejected messages do not restart the cooldown. Another channel in the same guild cannot bypass it; another guild has independent progress and cooldown.
4. Crossing a level while activity and present policies are enabled, the member is enrolled, and the separate weekly issuance cap has room creates exactly one present. Each is uniformly sampled as an integer 1–10 at durable issuance and remains hidden until open. A capped crossing gets no gift; it never rolls over or backfills.
5. Opening an eligible present is idempotent across concurrent clicks, retries, and restart. The already-snapshotted amount is credited once via the existing ledger and shown privately. Issuance, not opening, consumes the weekly present cap. Existing gifts do not expire; an earning hold pauses opening without deleting inventory. An ambiguous DB or ledger result remains reconcilable; it never rerolls or blindly retries a non-idempotent external effect.
6. Level and wallet state are scoped by `(guildId, opaque Dusk identity)`. A second guild cannot read or mutate the first guild's progress, gifts, or wallet.

## Proposed policy and deterministic rules

These policy values are approved:

- Start XP at 0 after the feature becomes active; members can accumulate XP before `/duskit` enrollment. One accepted message is 1 XP, with no daily XP cap. Cooldown defaults to 120 seconds and is guild-configurable. One global cooldown applies per member per guild. Equal-to-boundary messages qualify. Rejected messages do not move the accepted timestamp.
- From level `L`, the next level costs `10 + 5L` XP. Cumulative threshold is `T(L) = 10L + 5L(L−1)/2`. Derive level as the greatest `L` with `T(L) ≤ XP` using integer-safe boundary checks. Keep cumulative XP monotone; no seasons, decay, XP purchases, resets, or admin grants in v1.
- Each eligible crossed level awards one free present while the guild/member issuance bucket has room: configurable maximum, default 3 issuances per guild/member per week. Count issuance time, not opens, using the existing `duskEarningWeekStart` authority (Monday 00:00 UTC). This present issuance bucket is distinct from the existing 30-Duskit routine earning cap. Do not alter, reduce, or bypass the routine cap for ordinary sources; present settlement is a distinct source and does not consume ordinary-source cap capacity.
- Reward is uniform integer 1–10 using `crypto.randomInt(1, 11)` at issuance, persisted before it can be opened. Tests inject a deterministic sampler. No expiry or reroll. A crossing over the weekly cap is durably recorded as capped with no present; no rollover or backpay when the week changes.
- Eligible input is human-authored messages in supported guild text channels and threads; exclude unsupported forum/system channel types after confirming current discord.js types. Exclude bots, webhooks, system and interaction events, DMs, configured channels/categories, command channels, and existing `!` prefix commands. Threads inherit parent and category exclusions. Attachments and short natural replies can count. No minimum length or semantic content scoring.
- Apply exclusion precedence in this order: guild/platform/feature/hold; bot/webhook/system; channel/parent/category; prefix/interaction; freshness/deduplication; optional repeat defense; cooldown. An excluded or rejected message never resets cooldown.
- Enforce a live event window (proposal: no more than 24 hours stale and at most 5 seconds future), no replay before activation, unique message receipt, and monotone accepted event timestamps. Edits do not award; deletes do not reverse XP or gifts.
- Do not add privileged message-content intent. If required filters cannot be evaluated from available gateway data, fail closed for rewards. No raw observed-message analytics, content, attachments, or content digest are stored.

## Domain and state ownership

| Domain concept | Authoritative owner | Required boundary |
| --- | --- | --- |
| Platform access, runtime, stage and guild eligibility | Existing `PlatformGuildAccess`, `PlatformFeaturePolicy`, active runtime | Existing deny-first access checks remain. Add a separate `level` feature and register `/level` under its own initially-off command gate. `/duskit` remains under its existing feature. |
| Guild desired settings/revision | Existing `DuskGuildEconomySettings` | Independent activity/present switches, cooldown and weekly present issuance limit default to off / 120 seconds / 3. Missing or unreadable config fails closed. Any replacement authority requires separate architecture review. |
| Observed and qualifying Discord activity, progress, cooldown, message receipts, level crossings | New Discord activity service | Guild + opaque identity only; atomic admission and dedupe. No Duskits accounting. |
| Present identity, fixed reward snapshot, open state | New Level Present service | Unique guild/identity/level source; immutable issue snapshot; no expiry in v1. |
| Currency balance, present-opening source claim, settlement and lifetime earned | `DuskLedgerService` only | No direct wallet writes. Open and ledger claim need an atomic or durably idempotent boundary. |
| Enrollment and identity mapping | Existing `DuskGuildEnrollmentService`, `DuskIdentityBinding` | Use the existing opaque identity. Creating activity progress must not enroll a member or create a wallet. |
| Runtime earning hold | Existing Dusk earning control and platform/runtime policy | Check at actual admission and ledger settlement. No mirror writes or value while held. Existing issued gifts remain in inventory and opening pauses until the hold is lifted. |
| Message delivery | Existing runtime lifecycle and Discord client | One lifecycle-managed `messageCreate` listener; activity intake is isolated from prefix routing. No separate client listener or message logging. Existing gateway fields only; no privileged intent expansion. |

The schema must be normalized and additive. L1 owns activity progress, short-lived message receipts, immutable level milestones, present inventory, and a per-identity/week issuance counter. Level is computed from XP rather than stored as competing authority. A single migration owner owns `prisma/schema.prisma` and one reviewed migration. The weekly counter is keyed by `(guildId, identityId, duskEarningWeekStart(crossingAt))`; it increments atomically only when a present is issued and the configured cap has room. A capped milestone records the outcome and week but creates no present.

L1's code contract is published at `src/services/discordLeveling/contracts.ts` and `src/services/discordLeveling/levelCurve.ts` in PR #2952 at `c743638c`. L2 consumes `DiscordLevelMessageCandidate`, `DiscordLevelActivityCommit`, `DiscordLevelMilestoneSnapshot`, `evaluateLevelProgressAdmission`, and `levelFromXp` / `levelThreshold`. L3 consumes `DiscordLevelMilestoneSnapshot`, `DiscordLevelPresentIssueRequest`, `DiscordLevelPresentOpenRequest`, and `evaluateLevelPresentEligibility`. L2 owns receipt/cooldown/progress/milestone transaction semantics; L3 owns present issue/open and calls only `DuskLedgerService` for currency. The feature-level privacy readiness constant remains false until identity erasure and restore replay are verified; no worker may replace it with `true` or persist member activity based only on guild settings.

Message receipts use a stable compact digest of Discord message ID, not content, and remain longer than the acceptance window (48-hour receipt TTL with 24-hour freshness). Receipt and counter/progress changes commit atomically. Retention cleanup is bounded and never removes a receipt inside the accepted replay window. Raw analytics remain off.

No alternate Discord-ID-to-identity map is allowed. The existing Dusk erasure projection exists, but the repository diagnostic says authenticated erasure journal replay and its startup gate are not implemented or verified. New long-lived progress and gift records therefore need an explicit privacy/deletion contract and real erasure integration plan before activation. Do not claim deletion support or quietly create a second mapping. L1 must either prove the retention/deletion and restore-replay path or add a tested, code-owned fail-closed admission blocker that prevents activity persistence/reward until that proof exists. Raw analytics stay off.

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

One integration coordinator owns shared contracts and serial integration. No parallel worker edits the same central file. The central-file sequence is: (1) privacy/erasure contract, (2) schema and one migration, (3) ledger entry point, (4) guild settings and feature policy, (5) message listener integration, (6) `/level` command/registration, (7) `/duskit` Earn/gifts portal, (8) intent changes only if proven necessary (none are approved). Domain-only modules may be developed in parallel after their interfaces are frozen.

| Order / owner | Exact paths | Contract |
| --- | --- | --- |
| 1. Coordinator: privacy contract | `docs/specs/dusk-discord-leveling.md`; existing identity/erasure evidence in `docs/diagnostics/tb7-guild-local-wallets.md` | There is no verified erasure replay service to call today. L1 adds an immutable code-owned admission blocker and proves the blocker prevents persistence/reward until the replay/deletion path is independently verified. |
| 2. Coordinator: schema/migration owner | `prisma/schema.prisma`; one new `prisma/migrations/20270102130000_dusk_discord_leveling/migration.sql`; `docs/architecture-contract.md` | Sole owner of the additive models and one reviewed migration. Freeze composite guild/identity constraints before dependent service work. Migration is later than the Market branch's current `20270102120000` migration; rebase and rehearse with both before integration. |
| 3. L1 pure contract owner | New `src/services/discordLeveling/contracts.ts`, `src/services/discordLeveling/levelCurve.ts`, and `tests/duskDiscordLevelingPolicy.test.ts` | Freeze shared progress, crossing outcome, weekly cap, hold, privacy gate and default settings. No DB or ledger writes. |
| 4. Present/ledger owner | New `src/services/duskPresent/DuskPresentService.ts` and tests; sole owner of `src/services/DuskLedgerService.ts` integration | Use frozen L1 source-claim contract; fixed issuance snapshot and one-time settlement; no direct wallet writes. |
| 5. Activity owner | New `src/services/discordLeveling/DiscordActivityService.ts`, focused activity tests; sole owner of `src/listeners/messageCreate.ts` integration | One lifecycle listener, bounded DB-first path, receipt/cooldown/level contract. Listener integration follows frozen gate/config; do not edit Market modules or command registration. |
| 6. Coordinator: config owner | `src/services/DuskGuildEconomySettings.ts` and focused settings tests after Market's shared-file outcome | Add independent guild switches, cooldown and cap from L1 defaults. Do not edit in parallel with the active Market branch. |
| 7. Level command owner | New `src/commands/Level.ts`, `src/services/AdditionalGuildCommandRegistration.ts`, `src/services/platformPolicy/featureCatalog.ts`, command definitions and focused tests | `/level` uses its own default-off feature and registration path. It shows progress/ranking only and never enrolls. No new privileged intent. |
| 8. Portal owner, after overflow integration | `src/commands/Dusk.ts` and focused command/privacy tests | Add the private Earn/gifts route using the existing portal. Wait until #2938/#2940 Dusk continuation work is integrated or explicitly rebased and coordinated. |
| 9. Coordinator: final gate | `src/ClashCookies.ts` only if already-approved intent behavior requires a change; feature tests and runbook/spec docs | No intent expansion is approved. If filters cannot be proven with existing gateway data, fail closed for rewards. Run integration preservation and final combined review. |

The reviewed base is `dev@76791948140494f7ef62e27b9773e56c48ff9c46`. L1 may create its additive migration from this base while the Market branch remains unmerged, but must document and execute the required rebase/integration with Market's later schema changes. Do not cherry-pick or edit the Market branch, and do not assume it will merge unchanged. Select one shared integration base after the Market outcome and revalidate migration order and schema/ledger interfaces.

## Slice plan and dependencies

All slices are planned for default-off code only. Their acceptance does not activate a guild.

| Slice | Deliverable and owned files | Blocked by | Consumer-level acceptance and tests |
| --- | --- | --- | --- |
| L1 — Privacy, schema, default-off contracts and pure interfaces | Coordinator owns `prisma/schema.prisma`, `prisma/migrations/20270102130000_dusk_discord_leveling/migration.sql`, the two contract modules above, and focused tests. Guild-settings integration waits for Market shared-file reconciliation. | None for isolated L1; document required rebase against the active Market branch. | Migration is additive and rehearsed against representative existing schema; privacy blocker rejects persistence/reward until deletion/restore replay is proven; default level/present config is off/off, cooldown 120, weekly issuance cap 3; week start uses existing Monday-UTC authority. No value is issued. |
| L2 — Discord intake and level progress | Activity lane implements lifecycle intake, dedupe, cooldown, exclusions, freshness, progress and curve. | L1 | Boundary tests for curve thresholds, 120-second equal boundary, rejected-message cooldown behavior, duplicate/concurrent messages, guild isolation, excluded channels, stale/future/out-of-order events, restart, mirror/disabled/held and approved enrollment semantics. No wallet writes. |
| L3 — Level Present issuance and opening | Present lane implements crossing eligibility, inventory, fixed reward snapshot, open and ledger idempotency. | L1 and L2's crossing contract. L2 and L3 may develop in parallel only after L1 freezes the event/milestone interface; integrate serially. | Concurrent duplicate issue/open and restart leave exactly one present and one ledger credit; persisted reward stays in 1–10; transaction failure and ambiguous settlement reconcile without reroll; existing caps/ledger invariants are exercised. |
| L4 — `/level` and private `/duskit` Earn/gifts | Command owner adds `src/commands/Level.ts` and registration; portal owner adds the private dynamic guide and gift inventory/opening in `src/commands/Dusk.ts`. | L1–L3; only the `/duskit` portal portion waits for #2938/#2940 Dusk command continuation. | `/level` shows caller-only progress, never auto-enrolls, and optional guild leaderboard is off by default. `/duskit` shows effective rules and gifts privately; stale controls cannot open another user's present; existing wallet/history/Market behavior remains. |
| L5 — Integrated acceptance and safe pilot readiness | Coordinator integrates slices, closes privacy/operational docs, and prepares an XP-only test-guild checklist. No activation. | L1–L4; exact combined head | 10 qualifying messages spaced at least 120 seconds produce level 1 and one eligible gift; opening raises only that guild's wallet by exactly its stored reward. Duplicate/concurrent/restart, second-guild isolation, disabled/held/mirror and enrollment negatives pass. Existing earning, wallet, Market, war, CWL, mail, sync, shop and transfer regressions pass. Test-only evidence; switches remain off. |

Tracker links: [L1 #2945](https://github.com/tonykslee/ClashCookies/issues/2945), [L2 #2946](https://github.com/tonykslee/ClashCookies/issues/2946), [L3 #2947](https://github.com/tonykslee/ClashCookies/issues/2947), [L4 #2948](https://github.com/tonykslee/ClashCookies/issues/2948), [L5 #2949](https://github.com/tonykslee/ClashCookies/issues/2949).

Practical parallelism: after L1's frozen contract, L2 and L3 can proceed on disjoint domain modules, with L3 using the milestone contract and a test adapter until L2 lands. L4's `/level` command can proceed on its own files; its `/duskit` portal portion waits on #2940. The config/policy integrator owns central shared files and must reconcile after Market. The coordinator integrates each slice serially and runs the repository-prescribed preservation check and combined review.

## Verification scenarios

- **Happy path:** authorized test guild, approved switches, member not enrolled, 10 qualifying messages at or beyond cooldown boundaries → level 1, no present. Enroll through `/duskit`, then cross future levels → at most three presents issued in that Monday-UTC week by default. Opening a present credits its stored 1–10 amount once.
- **Duplicate/concurrency/restart:** replay same Discord message ID, concurrent intake/open clicks, service restart, and recovery after uncertain transaction → no extra XP, present, reroll, or currency.
- **Guild isolation:** repeat in a second guild; the first guild's progress, present and wallet do not change.
- **Negative paths:** feature/guild disabled, platform refusal, earning hold, mirror runtime, excluded channel/category/thread, bot/webhook/system/interaction, prefix command, duplicate, stale/future/out-of-order event, missing required gateway filters, and a present-cap crossing do not issue value. A hold pauses opening but preserves issued gifts.
- **Existing behavior:** current Dusk ledger caps and source claims, account enrollment, existing Market and generic shop, war/CWL/mail/sync, and transfers stay intact.
- **Privacy:** private responses, no text logging/persistence, raw analytics disabled, erasure/retention path proven before any retained subject data ships.

## Approved policy and remaining L1 gates

Tony approved the product choices summarized above on 2027-01-01 23:30 PT: 3 issuances per guild/member/week by default, configurable cap, no XP daily cap, 120-second configurable cooldown, fixed curve, pre-enrollment leveling with future-only gifts after enrollment, no linked Clash account requirement, existing gifts held but not expired during an earning hold, `/level` progress and optional ranking, and `/duskit` Earn/gifts. Do not re-open these decisions.

The cap is for present **issuance**, not opening. Bucket by `duskEarningWeekStart` (Monday 00:00 UTC) and store the crossing outcome at that week. A crossing after the cap is exhausted is permanently recorded as capped; it gets no gift after rollover. Present issuance is a separate source/bucket from the routine 30-Duskit cap. Ordinary sources retain their existing 30-Duskit cap exactly; they are neither reduced nor bypassed. Present ledger entries use a distinct policy/source and do not consume ordinary-source capacity.

Before retained activity data or rewards can be admitted, L1 must either prove the existing identity erasure and restore-replay safety path or ship and test a code-owned fail-closed admission blocker. If the required message filters cannot be evaluated using current gateway fields, reward admission fails closed; no privileged intent is added. These are evidence/code gates, not unresolved product questions.

The `/level` command is approved; its per-guild leaderboard remains optional and off by default. Public announcements and raw analytics stay off. Tony wants the official Duskit logo in the gift-opening view; a separate mockup worker owns its visual direction and has no code-file overlap here. No custom role, paid mechanism, historical import, or Market change is in scope.

## Baseline evidence

- Checkout inspected: branch `work`, clean at `76791948140494f7ef62e27b9773e56c48ff9c46`; one-time `git fetch origin dev` succeeded and `origin/dev` is the same SHA.
- `src/listeners/messageCreate.ts` has one `WeakSet`-guarded lifecycle-managed listener and routes messages to the prefix service; errors are logged without text.
- `src/services/PlatformDiscordClient.ts` applies guild access before event fan-out. `featureCatalog.ts` assigns `duskit` to an existing Duskits feature; `AdditionalGuildCommandRegistration.ts` currently keeps it pilot-only.
- `src/commands/Dusk.ts` contains the admin `/dusk` setup and member `/duskit` wallet, enrollment, history and Market interactions. Earning setup and current quest data exist, but not the requested complete member Earn guide.
- `DuskGuildEnrollmentService.ts` enrolls on first deliberate `/duskit`, resolves the existing opaque Dusk identity, and filters earning candidates against enrollment time. `DuskLedgerService.ts` owns wallets and ledger operations. `prisma/schema.prisma` already has `DuskIdentityBinding`, `DuskGuildEnrollment`, guild-local wallets and an erasure projection.
- `docs/diagnostics/tb7-guild-local-wallets.md` states erasure journal replay and its startup gate remain unimplemented/unverified. Production state and flags were not read.
- The Market expansion branch `feature/dusk-market-expansion` exists remotely at `7adb284ac9aea1baaf1b3a30e1e8e030ade4811d`, 26 commits ahead of baseline, with no PR at the time of L1 planning. Its diff changes Prisma schema, `DuskGuildEconomySettings`, `Dusk.ts`, command registration-adjacent files, shop/entitlement code, and adds `src/services/duskRewards/*`. It is a contextual conflict boundary, not authority for leveling and not edited here. L1 starts from `dev` at the reviewed SHA, stages a distinct later-timestamped additive migration, and records a required rebase/schema reconciliation before integration.
- PR #2943 (`feature/discord-message-continuation`) remains open at `690b71f8fbf89611f41fb5190b919b974e23b8fa` on #2938. Its current changed file list does not include `src/commands/Dusk.ts`; the issue's #2940 slice owns the planned `/dusk` continuation, so the `/duskit` portal lane still waits for #2940 integration. `/level` has a separate registration/feature gate and must not collide with it.
- Existing Dusk Market is tracked separately under #2689–#2691. Those issues remain off sale, and none is reused as the leveling parent.
