# Dusk Economy & Alliance Mobility — Living Roadmap

> **Status:** Verified earning, weekly quests, transfer swaps and the personal +1 purchase path are merged to `dev` behind default-off gates. None is known to be activated or verified in Discord. See [launch scope](#launch-scope-reconciled-2026-12-23) and [current state](#current-state-and-stages-2026-12-24).
> **Last updated:** 2026-12-24
> **Product:** ClashCookies / Dusk · Rising Dawn alliance  
> **Purpose:** Canonical, editable vision and decision log for the Duskits economy and voluntary alliance transfer pool.

## North star

Make Dusk more than an operations bot: a rewarding, welcoming part of alliance life. Recognize both strong Clash performance **and** the less-visible work that makes every clan successful. Give members a clear path to meaningful rewards, while making voluntary transfers easier for leaders and members.

**Member promise:** Be a dependable clanmate, help where you can, earn **Duskits**, and choose how to use them. Members who do not wish to switch clans should still have a fair path to progress.

### Product principles (committed direction)

1. **One hybrid economy:** Reward Clash achievements and alliance service; neither should dominate.
2. **Verified, not claimed:** Currency requires defensible persisted evidence. Never infer an action from an unrelated button, reaction, or missing record.
2. **Opt-in mobility:** Dusk suggests beneficial moves; it never coerces, kicks, auto-moves, or treats a surplus member as disposable.
3. **One person, one wallet:** Reward earnings consolidate across linked accounts to one Discord identity, with protections against multi-account farming.
4. **Accessible long-term rewards:** Aim for one personal +1 giveaway entry after roughly 1–2 months of dependable participation; create a special ~6-month path to sponsor a clan-wide +1.
5. **No disruption to operations:** Economy and transfer faults must not block war tracking, mail, reminders, compliance, or other essential bot behavior.
6. **Simple member UX:** Say “Duskits — alliance reward currency” on first exposure, with a welcoming “What the heck are Duskits?” explanation in the proposed `/dusk` hub.

## Current state and stages (2026-12-24)

Production runs `ba05700` ([deploy run](https://github.com/tonykslee/ClashCookies/actions/runs/51500657803) succeeded), so
it holds everything in the launch table and the 2026-12-23 merges below. `dev` was `0d3dd01`, ahead by #2677, #2680,
#2681, #2672 and #2682. No Duskit flag is known to be set. The statements below that name `89294c3` or call #2655
undeployed are superseded.

The transfer launch is a controlled pilot. Stages, each ticket with its acceptance criteria:

| Stage | Tickets |
| --- | --- |
| 1. Before the pilot | #2684 operator emergency hold, #2685 clan pause and account lock, #2686 qualifying-pair check |
| 2. After the pilot | #2687 one-way moves |
| 3 | #2688 rotations |
| 4. Shop, off sale | #2690 clean nickname, #2691 clan-wide +1 (parent #2689). Custom responses are parked |

## Launch scope (reconciled 2026-12-23)

Checked against `dev@9f0bb20` (including #2647 and #2648), #2605, #2606 and #2567. The issue checklists predate these merges; see [issue checklists](#issue-checklists-against-dev). "Automated" means synthetic Discord interactions or PostgreSQL scenarios; nothing below is verified in Discord.

| Feature | State | Gate |
| --- | --- | --- |
| Private `/dusk` wallet, lifetime earned, history | Merged, automated | None (reads only) |
| +4 compliant FWA war, +2 rep mail or base-swap post, caps 30 routine and 20 rep | Merged, automated (#2612) | `DUSK_EARNING_GUILDS`, active production runtime |
| +8 proactive base swap | Merged, automated (#2612) | Also `DUSK_PROACTIVE_SWAP_GUILDS`, starting at or after capture was deployed |
| +8 weekly quest: compliant wars, raid Capital Gold, solo district/Peak, net donations, or Capital Gold contributed | Merged, automated; provisional beta thresholds approved (#2623, #2658) | `DUSK_EARNING_GUILDS` |
| Final raid-weekend capture that the raid quests read | Merged, automated (#2622); not checked against a live payload | Active production runtime; `RAID_CLAN_GUILDS` outside the primary server |
| Transfer opt-in and offers | Merged, automated (#2610) | `DUSK_TRANSFER_GUILD_CLANS` and a published composition reference |
| Two acceptances, ordinary-sync verification, Home change | Merged, automated (#2621) | `DUSK_TRANSFER_ACCEPT_GUILDS` |
| +20 verified swap, +10 after 14 days, one per 30 days | Merged, automated (#2621) | `DUSK_TRANSFER_PAYOUT_GUILDS`, active production runtime |

**Implemented but withheld without captured evidence** (nothing pays until it exists):

- **Raid quests (Capital Gold, solo district, solo Peak):** need a final capture for a clan authorized to exactly one server, verified ownership for the whole weekend, and an attended weekend among the four before the latest one. Partial or shared-clan records count for nothing ([assessment](../diagnostics/dusk-quest-evidence.md)).
- **War earning and the war quest:** need that server's completed compliance checks on recorded FWA wars.
- **Proactive base swap:** needs a fully posted `/fwa base-swap` announcement covering the whole roster.

**Unsupported (no rule reads them):**

- **+2 reactive swap:** disabled; no automatic evidence of the actual base change.
- **Useful Dusk activity quests:** stored data cannot prove them ([assessment](../diagnostics/dusk-quest-evidence.md)). Donation and Capital Gold contribution quests are on `dev` since #2658; their history starts only when capture is enabled.

**Closed or not built:**

- **Personal +1 purchases:** merged but closed; the base-swap and base-error rule was decided on 2026-12-23 (see M0b), and role and dry-run checks have not run.
- **One-way moves, multi-clan rotations, campaigns, leader limit and exception controls:** not built.
- **Swaps outside the primary server:** `/dusk` can be offered there, `/sync` cannot, so no sync captures exist to verify them.
- **Production:** the owner reported `89294c3` deployed successfully (2026-12-23). It contains the slices in the table above, but not the later wallet refresh fix (#2647) or contest readiness checks (#2648). No flag is known to be set, and activation is not approved.

A swap needs acceptance by both members and **no leader approval** (owner decision, 2026-12-23).

The M3b bullet below is partly out of date: eligibility checks, `/dusk-admin reconcile` and `consume-win` merged in #2617.

Operator steps: [test-server launch checklist](../runbooks/duskit-pilot-test-server-launch.md).

### Merged since that check (2026-12-23)

#2655 put these on `dev`; none is deployed or enabled.

| PR | What it changed |
| --- | --- |
| #2652 | Personal +1 checks base-swap and base-error posts from the last 30 days (now only unanswered ones block; see M0b) |
| #2653 | Transfer swap outcome logs, recent results in `Clan Transfers`, a production-capture PostgreSQL scenario and a [pilot runbook](../runbooks/dusk-transfer-pilot.md) |
| #2654 | Base-contest export warnings and a read-only `/base-contest feature` layout handoff |
| #2656 | Unwired expiry and recipient rules for shop items, with [owner questions](../diagnostics/dusk-shop-entitlements.md) |
| #2658 | Donation and Capital Gold contribution history with two quests, and base-swap acknowledgment times; default-off, one migration |

### Issue checklists against `dev`

The checkboxes on the issues are unchecked. This records what the code supports; it does not close any item.

| Issue item | State on `dev` |
| --- | --- |
| #2605 PR A: scope, opt-in, shared-scorer offers, guild-scoped preview | Merged (#2610) |
| #2605 PR B: dual acceptance, same-sync verification, Home change, +20 / +10, 30-day limit | Merged (#2621) |
| #2605 later: one-way moves, rotations, leader limit and exception controls | Not built; rules unsettled |
| #2606: nothing credited or scheduled without configuration; war +4; rep +2; caps; weekly quest once | Merged (#2612, #2623) |
| #2606: "base swaps credit only after an administrator verifies them" | **Superseded** 2026-12-22: the leader's announcement is proactive evidence; reactive stays disabled |
| #2606: quest evidence assessed and documented | Merged; [assessment](../diagnostics/dusk-quest-evidence.md) |
| #2567 first slice and follow-ons: submissions, judging, private voting, multipliers, ties, publish, export | Merged; not run in live Discord. [Live pilot runbook](../runbooks/base-contest-live-pilot.md) |
| #2567 remaining: export completeness warnings and feature handoff to layouts | Merged (#2654) |

Base-building contest rewards are manual: the contest awards no Duskits, roles or prizes.

### Next slices, in dependency order

1. Release what `dev` has beyond `89294c3` (owner approval), and confirm migrations applied.
2. Owner-run test-server pilots: wallet, market preview and transfer opt-in ([checklist](../runbooks/duskit-pilot-test-server-launch.md)); base contest ([runbook](../runbooks/base-contest-live-pilot.md)). Each setting change needs approval.
3. Real transfer pilot in the primary server, which needs its sync captures ([pilot runbook](../runbooks/dusk-transfer-pilot.md)).
4. Personal +1: decide question 1 below, then measure how many members have complete evidence, run the [dry-run](../runbooks/dusk-market-test-guild-dry-run.md) and verify role permissions and giveaway counting before enabling purchases.
5. Earning: compare real earnings with the 100-Duskit price using the [affordability report](../diagnostics/dusk-affordability-report.md) and tune quest thresholds.
6. Transfers: the [stages above](#current-state-and-stages-2026-12-24).
7. Clan-wide +1 and nickname (off sale until priced), then one-time and contribution rewards. None can be sold or issued before its open question is answered.

## Product vocabulary

- **Duskit** (singular) / **Duskits** (plural): official fictional reward currency. Avoid switching between “points,” “credits,” and “coins” in member-facing copy.
- **Official currency symbol:** Owner-selected gold crescent-and-star on a purple coin, available as a 128×128 transparent PNG at [`assets/duskit-128.png`](../../assets/duskit-128.png) (see [`assets/README.md`](../../assets/README.md)). Use for Duskits balances, earnings, costs and Dusk Market views where appropriate. A Discord custom emoji ID has **not been recorded**; do not invent its mention token or assume the asset has been uploaded to a Discord server.
- **Dusk Market:** proposed reward shop.
- **Dusk Wallet:** spendable balance + earnings/spending history.
- **Alliance Transfer Pool:** members volunteer eligibility/preferences for potential moves; leaders coordinate and approve beneficial moves.
- **Clan Sponsor:** proposed later expansion where one member funds a +1 entry for each eligible unique member of an eligible clan, subject to separate event and funding rules.

## Agreed vs proposed vs dependent decisions

| Topic | Status | Current direction |
| --- | --- | --- |
| Currency branding | **Agreed** | Duskits; plain-English explanation; owner-selected 128px Duskit coin symbol in [`assets/duskit-128.png`](../../assets/duskit-128.png) |
| Economy identity | **Agreed** | Hybrid: Clash performance + alliance contribution |
| Transfer policy | **Agreed** | Voluntary only; no forced move, no reward simply for opting in |
| Personal giveaway time horizon | **Target** | Consistently good member earns entry in ~1–2 months |
| Clan sponsorship horizon | **Target** | ~6 months of sustained, eligible contribution |
| Personal entry price | **Agreed initial shop price** | **100 Duskits** for one dedicated Duskits +1 Discord role. This is a product-price decision, **not** permission for live wallet spending, role granting or payouts; earning rates and affordability remain to be validated |
| Routine earn-rate target | **Proposal** | ~15–20 Duskits/week; routine weekly cap 30 |
| Clan-wide sponsorship price | **Proposal** | 500 Duskits **plus** eligibility milestone; price/scale requires review |
| Transfer reward | **Proposal** | +20 verified transfer; +10 after 14 days in destination |
| +1 giveaway inclusion | **Explicitly endorsed (user-confirmed)** | Elle has given permission **and advocacy** for including +1 giveaway rewards in Dusk. No need to re-request general approval of the concept; this is not permission for automated fulfillment or unlimited entries |
| First giveaway delivery scope | **Agreed direction** | Personal +1 first using Discord roles: +1 roles persist across giveaways; **an authorized leader manually removes the winner's +1 roles** when they win. Sponsorship stays deferred to M6 |
| Personal +1 stacking | **Agreed** | The three existing +1 roles continue stacking as they do today. The **separate Duskits +1** stacks on top of them, so a member holding all three existing roles may still buy Duskits +1 (four +1 roles total). No shared three-role purchase cap applies to Duskits |
| Dusk purchase role mapping | **Agreed** | Add **one distinct Duskits-owned +1 Discord role**, not any of the three existing roles. Dusk only sells/grants its own role and does not assign or modify roles earned through other avenues |
| Dusk purchase quantity | **Agreed** | Maximum **one active Duskits +1 role per Discord member**. While held it cannot be purchased again; after an authorized leader consumes/removes it for a win, the member can rebuy with sufficient Duskits. No cooldown or lifetime ban |
| Dedicated role identity | **User-confirmed created; integration unverified** | Discord role ID **`1570682697649754142`**, displayed as **`+1 [Giveaway Entry];`** (punctuation is significant). Resolve by role ID, not display text. Giveaway counting, bot permissions and inclusion in winner cleanup must still be verified |
| Initial redemption eligibility | **Agreed criteria; evidence implementation pending** | Minimum **two months' alliance membership**; no violations in preceding 30 days; complete required attacks within compliance during preceding 30 days; satisfy each applicable base-swap prompt (or already swapped) with required acknowledgment; resolve flagged base errors within the posting sync and acknowledge the base-swap post |
| Voluntary refunds | **Not supported** | No return/exchange of a valid role. **Admin-only** technical reversal for proven failed delivery, duplicate or erroneous charge, with reason and immutable audit record; no refund for normal win-consumption |
| Duskit transaction adjustments and audit | **Agreed permissions** | Members may inspect their own contribution earnings and spending; admins can audit account/ledger histories and **only authorized admins may issue Duskit adjustments/reversals**. Every mutation records actor, amount, reason, referenced event/transaction and timestamp; ordinary clan leaders' giveaway-role removal permission does not imply wallet-edit permission |
| Already-compliant base swaps | **Agreed direction** | If a member was already on the correct base **before the prompt** and was **not mentioned**, no reaction is required; independently verified proactive compliance should be Duskit-rewardable. Evidence definition and earn rate are still unapproved |
| Base-swap response monitoring | **Proposed / lower priority** | Track who was actually prompted, responded or left unresolved across scoped wars/syncs. Repeated pings for the same issue are a review clue, **not** proof of ignoring instructions; Blacklist match contexts may legitimately repeat a base requirement |
| Dusk +1 repurchase after a win | **Agreed** | After a member wins and their previous Dusk +1 is consumed/removed, they may buy a new Dusk +1 **whenever they have sufficient Duskits**. No permanent one-time-purchase restriction or post-win cooldown was requested |
| Concrete command and DB names | **Design draft** | Confirm in implementation PRs, not fixed APIs yet |

**Important:** Elle's permission and advocacy for Dusk +1 giveaways are confirmed by the project owner. The user has clarified that the current giveaway-entry mechanism is based on **Discord roles**, not a separately maintained Rising Maple entry registry. Do not require a Rising Maple API or manual third-party entry registration as a default prerequisite. The **dedicated Duskits role was created** with confirmed ID **`1570682697649754142`**; its giveaway-count configuration, bot permissions, winner-consumption proof, eligibility evidence completeness, concurrent-purchase safeguards and technical-failure handling remain to be verified; **one active Duskits +1 that stacks independently of all existing +1 roles, and manual consumption by an authorized leader are user-confirmed**; no automatic redemption or clan sponsorship is authorized by this design note.

## Reward design — starting calibration, NOT live policy

| Evidence-backed action | Draft Duskits | Guardrail |
| --- | ---: | --- |
| 3-star attack in verified Blacklist war | +5 | At most once per Discord user per eligible war; verify actual attack evidence |
| Clean FWA war participation | +4 | Ended canonical FWA war, qualifying participation **and completed** compliance evaluation with no relevant violation; missing evaluation ≠ clean |
| Base-swap acknowledgment | +2 | Draft only; one eligible war/user acknowledgment event, **not** proof of changing a base. Do not pay a member twice for the same underlying swap episode |
| Proactive correct-base swap | **TBD** | **Agreed reward direction** for an actual, independently verified timely base change **before any prompt/mention**. No reaction needed if not mentioned; no reward amount, source proof or payout authorization yet |
| Attributable FWA rep action | +2 | Use existing deduplicated rep-work events; bounded rate and per-user cap |
| Active rep weekly stipend | +4 | Only after a defined threshold of verified work; no passive title-only income |
| Paid weekly quest | +8 | One paid quest per member per week in initial design; prevent duplicate underlying claims |
| Beneficial transfer confirmed | +20 | Both members' acceptance (no leader approval), actual roster move, anti-farming cooldown |
| Continued destination membership | +10 | Verified after 14 days and qualifying transfer remains valid |

Routine categories share a **proposed cap of 30 per Discord user per week**; special transfer rewards are separately limited (initial idea: at most one rewarded transfer per user per 30 days). Caps, reward values and valid evidence need simulation before activation.

**Quality bar:** Do not pay for zero violations without proven qualifying participation; do not pay proactive base swap bonuses until an actual timely base change can be proven independently; do not misinterpret a completed reaction, absent mention or repeated ping as proof of an in-game action. Do not reward repeated action spam, improper attacks, filler manipulation or cycling accounts between clans.

### Economy targets and sustainability

- **100 Duskits / dedicated personal +1 (agreed initial price):** one purchase buys the **single dedicated Duskits role** until its holder wins a giveaway (when Elle removes all their +1 roles), not merely one drawing. The owner confirmed **100 Duskits** as the initial shop price; it may be reviewed separately in a future policy decision. The hypothesized ~15–20 Duskits/week would reach 100 in ~5–7 weeks, but the eight-week rep-work simulation did **not** establish that pace for typical members. **Price agreement does not validate earning rates, affordability, issuance or launch**; do not inflate earning rates to force that timeline.
- **500 Duskits + ~6-month eligibility / clan-wide +1:** exceptional recognition, not ordinary bulk pricing. One sponsor may grant an extra entry to each *eligible unique Discord participant*, not each CoC account. Eligibility and giveaway caps must be checked at redemption.
- The clan-wide price is deliberately discounted relative to buying dozens of individual entries; this requires explicit organizer approval and an alliance-wide issuance budget.
- No Duskits-for-real-money purchase, cash-out, player-to-player currency transfers, or gambling mechanics in the initial design.
- Members should not be required to triple, be a rep, or accept a transfer to achieve ordinary personal progress.

### M0b giveaway governance — personal-first, dedicated Discord role

**Agreed / user-confirmed product policy (2026-11-12):**
- Elle permits and advocates a Dusk-funded +1 giveaway reward. Start with the **personal +1** proof of concept; defer clan-wide sponsorship to M6.
- The dedicated role has **already been created** in Discord: **`+1 [Giveaway Entry];`**, role ID **`1570682697649754142`**. The ID is authoritative; the display name and its punctuation are not an identifier. Creation is user-confirmed, but actual giveaway counting, permissions and bot integration have **not** been verified.
- Dusk grants only this dedicated role, **not** any of the three existing +1 roles. The Duskits role stacks independently with them: holders of the original three may have **four +1 roles total**. No cross-source three-role cap applies to a Duskits purchase.
- Each Discord member (across all linked CoC accounts) may hold **at most one active Duskits +1 role**. While it is active they cannot buy another, regardless of balance. The **initial price is 100 Duskits**.
- +1 roles persist between drawings until their holder wins. **An authorized alliance leader manually consumes the benefit by removing the winner's +1 roles**, including the dedicated Duskits role. This is an operational step, not an automated Dusk scheduler. After verified win-consumption, the member can purchase the Duskits role again whenever they have enough Duskits; no lifetime ban or post-win cooldown.
- **No voluntary returns/refunds** for valid, successfully delivered role entitlements, and no refund because the role was properly consumed on a win. Only **authorized admins** may execute auditable Duskit corrections for verified failed delivery or duplicate/incorrect charges. A clan leader's permission to manually remove a winner's Discord role does **not** give authority to edit a wallet.
- Giveaway participation uses Discord roles; no Rising Maple API or external per-purchase fulfillment registry is required by the agreed product direction.

**Agreed eligibility criteria — evaluate at the time of purchase:**
1. **Minimum two months of alliance membership.** This is alliance-wide, not two months in one particular clan. How to prove tenure across inter-clan moves, breaks and incomplete observation history remains an implementation/evidence decision; do not guess a date from a current roster.
2. **No violations in the preceding 30 days.** Interpret this against authoritative, finalized compliance findings and the relevant member's linked accounts. Missing or pending evaluations must not be treated as a proven clean history.
3. **All required attacks completed within compliance in the preceding 30 days.** Evaluate applicable participation only: no failure for a war the member was not obligated to attack in. Require persisted war-specific attack obligations, use and compliance evidence rather than assuming roster presence, zero recorded violations or a missing row proves completion.
4. **Every applicable base-swap prompt honored in the preceding 30 days, with acknowledgment when the member was actually mentioned/requested to respond.** A member who **already swapped to the correct base before the prompt and was not mentioned** has no acknowledgment obligation. Do not penalize a user for a prompt they never received. If they *were* mentioned even though the base was already correct, clarify the acknowledgment requirement separately; don't infer an ignored prompt from a second ping alone.
5. **Any flagged base error resolved within the sync in which it was posted, with reaction/acknowledgment on the base-swap post.** Use the canonical posting sync as the deadline; do not substitute a fabricated timestamp or automatically accept an unverified correction.

**Owner decision, 2026-12-23 (criteria 4 and 5):** being mentioned in a base-swap or base-error request is not itself a penalty. A member is blocked only when they were mentioned and never reacted or actually swapped or fixed the base. Terms as implemented:
- **Named:** listed by Discord ID in a stored `/fwa base-swap` post in this server from the last 30 days, in any section.
- **Acknowledged:** their reaction on the post (the post's flag or `FwaBaseSwapAcknowledgment`). This is enough to not penalize, for base errors too. The sync deadline in criterion 5 is not applied: the post's flag has no time.
- **Swapped or fixed:** no stored evidence is relied on yet, so a member who changed the base but never reacted stays blocked.
- **One request:** one account in one section of one war's posts, so a reaction on a repost answers it.

**Evidence / implementation constraints (not automatic eligibility yet):**
- `WarPlanComplianceEvaluation`/`WarPlanViolation` and `ClanWarParticipation` are relevant to finalized findings, required attacks and coverage, but the historical clean-FWA simulation found canonical roster completeness unproven. `WarPlanViolationHistoryService` already supports a 30-day period; its query alone does **not** prove all five purchase requirements.
- `AllianceClanMembershipInterval` stores **observed** membership intervals (not exact join/transfer instants). Two-month alliance tenure and continuity across clans/linked accounts need a bounded, explicit evidence rule; ambiguous gaps stay `UNKNOWN`.
- Base-swap post `TrackedMessage.metadata.entries[].acknowledged` is **mutable current state with no per-ack timestamp**; acknowledgments do not independently prove an in-game base change or its timing. Existing base-error notes do not establish a reliable historical time-of-fix. The 30-day "every prompt" rule and resolution-before-sync-deadline require additional provenance or authorized manual review rather than retroactive inference.
- **Repeated issue/ping heuristic is not compliance evidence.** Analyze exact member/account, issue category and authoritative war/sync context before comparing two consecutive alerts; Blacklist war base changes can legitimately demand the same-looking base swap repeatedly. Track prompted versus unmentioned members and response/ack outcome only when persisted evidence supports it. Detailed responsiveness reporting is a **low-priority observability enhancement**, not a prerequisite for launching a read-only wallet.
- **Proactive compliance reward** is an agreed *eligibility direction*, but no amount, automated trigger, or verifiable before/after base-state proof is established. No credit for simply not being mentioned or reacting to a post; mark insufficient history `UNKNOWN` and defer rate/payout implementation.
- Treat **not applicable**, **verified pass**, **verified failure**, and **unknown/insufficient evidence** separately. Unknown is **not** a silent pass; also do not label a member a violator solely because the bot lacks historical coverage. Define an authorized, auditable leader review/exception mechanism for incomplete evidence, without rewriting operational records or granting on unverified assertions.
- Check one active entitlement and sufficient balance at purchase, record a durable idempotent purchase, and verify the role grant before final spending. Ledger and Discord grants are not atomic; duplicate requests, unknown Discord outcomes, bot restarts and manual leader removal must be reconciled. **A missing role alone does not prove a giveaway win**, so another paid purchase requires credible consumption provenance. Active production only; staging mirror does not grant roles, spend currency or change winner state.
- **Non-win technical correction:** On verified grant failure, erroneous/duplicate charge or other proven non-fulfillment, an **authorized admin** may restore the amount through an immutable compensating ledger entry recording the original transaction, actor, reason and time. No member-requested return feature; ordinary leaders cannot edit Duskit balances. A properly delivered role later removed for a win is not refundable. Unexplained removal, policy cancellation and administrative errors require manual review, not automatic Duskits reimbursement.

**Open before completing M0b:** Verify role ID `1570682697649754142` in guild/config, +1 giveaway counting, Dusk `Manage Roles` permissions and leader winner cleanup. Define historical tenure coverage, 30-day all-account compliance/attack coverage, base-swap and base-error evidence, **acknowledgment for members who were mentioned despite already being compliant**, and audited leader adjudication when evidence is incomplete. Agree exact deadlines, cancellation/technical correction handling and member-facing rules. No currency issuance, code deployment, automatic role grants or production writes are authorized by this roadmap.

**M6 extensibility:** Clan-wide sponsorship is a **separate** Dusk Market reward with its own eligibility, recipients and funding. Do not implement pooled treasury or bulk grants in the personal proof of concept.

### Separate the three scoreboards

1. **Wallet balance:** spendable Duskits, including purchases and authorized technical reversals.
2. **Lifetime earned:** earned Duskits independent of spending, for contribution rankings.
3. **Game/contribution statistics:** actual wars, triples, activity, rep service and verified transfers, independent of economy prices and caps.

**Ledger visibility and authority (agreed):** Members can view their own contribution earnings and spend history; authorized admins can inspect all users' ledger and source-event audit trails. **Only admins may adjust or reverse Duskits** (including technical refunds); require actor identity, reason, signed amount, timestamp, source event/transaction and an append-only correcting entry. No direct balance overwrite, hidden edits, ordinary leader wallet privileges, or staging mutations. Final command names, review permissions and admin-role binding remain implementation details.

### Cosmetics and clan-wide foundations

The owner also wants a temporary clean nickname and custom Dusk responses (2026-12-23); neither has a price, duration or moderation rule. Pure rules, known gaps and open questions for these and the clan-wide +1 are in the [shop entitlement record](../diagnostics/dusk-shop-entitlements.md). Nothing is purchasable or wired.

## Alliance Transfer Pool — product shape

- Member can opt into consideration and set preferences: open to offers / ask first / prefer staying; optional temporary vs permanent moves.
- Dusk reads persisted ACTUAL roster/weight evidence and HeatMapRef projection to suggest exchanges, one-way vacancy fills and eventually multi-clan rotations. Always re-evaluate **total weight, selected reference band, resulting deviation, vacancy and actual weights** for the full proposed move, not just a single bucket delta.
- Paired transfer campaigns may publish coordinated posts in each clan's chosen announcement channel with a deadline, targeted weight range/buckets, number needed, volunteers and remaining need.
- Allow more volunteers than required (waitlist). Distinguish **volunteered → matched → awaiting actual move → verified → completed**, plus withdrawn/expired/cancelled.
- One side awaiting volunteers should be **pending**, not shown as a completed swap. Partial completions should remain visible. One-way placements do not require a reciprocal volunteer.
- Destination clan link should be provided; member and leaders must explicitly approve a proposed placement. No automatic kicks/invites presented as guaranteed outcomes.
- Verify actual clan membership through the owning roster state before completing a move or issuing Duskits; handle stale/unknown evidence without guessing.
- Respect existing Home Clan periods, temporary Away status, return reminders and home-transfer review flow; mobility must not silently reassign Home.

### Transfer rules agreed 2026-12-24

1. **Clan pause and account lock:** a clan's lead role or an Administrator, until undone, with no routine approval. They
   block new offers, proposals and acceptances. They never cancel an accepted swap.
2. **Operator emergency hold:** separate from `/compo` advice; stops offers, acceptance or payout. A payout hold keeps
   accepted commitments recorded for review.
3. **One-way moves:** one mover, same +20 / +10 and 30-day limit, only from a clan of 50 (kept at 49 or more), no
   source-leader approval.
4. **Rotations:** at most 3 clans. Rewards and Home changes are all or nothing, with recovery and reconciliation for
   members who physically moved when another did not.
5. **Pilot gate:** a genuine qualifying pair is verified before activation.

## Architecture fit and observability

Use existing domain owners as **evidence only**, without writing currency into operational tables:

| Evidence / system | Existing owner or service |
| --- | --- |
| Ended war participation and summary | `ClanWarHistory`, `ClanWarParticipation` |
| Detailed archived war evidence | `WarLookup` |
| War-plan compliance | `WarPlanComplianceEvaluation`, `WarPlanViolation` |
| Rep-work attribution | `RepWorkActivityEvent` / `RepWorkActivityService` |
| Base-swap acknowledgment | `TrackedMessage` and existing FWA swap logic |
| Player identity | `PlayerLink` (honor verification/trust state) |
| Composition | `CompoActualStateService`, `CompoPlaceService`, `CompoReplacementService` |
| Home/membership facts | `ClanHomeMembershipService`, `SyncClanMemberSnapshot`, other canonical membership owners |

**New durable owners (to design in first implementation PR):** independent economy transaction ledger, reward policy configuration/version, redemption/fulfillment state, and transfer opt-in/campaign/match state. A balance may be computed from the ledger or maintained as an **atomic derived projection**, never as an independent competing source of truth. Enforce unique source-event reward identity; use compensating reversal transactions, not destructive edits. Store immutable award-rate version/evidence and attributed Discord user, making audits and corrections possible if a source event changes. Model redemption reservations/fulfillment/refunds transactionally to prevent double-spends and negative wallets.

**Runtime:** active production owns reward reconciliation and delivery; mirror mode must never issue currency or send prize fulfillments. Use bounded, DB-first batch readers. Economy failures are isolated and retriable, not coupled to source write success. No retroactive automatic payouts at launch.

**Observability:** log/measure eligible, awarded, skipped (with reason codes), duplicate, pending, reversed, reconciled, and failed reward events; pending/fulfilled/refunded purchases; transfer matching/move verification; daily issuance, weekly per-user distribution and outstanding redemption liability. Avoid exposing personal account data in public feeds. See [architecture contract](../architecture-contract.md), [priorities](../core-priorities.md), [project brain](../project-brain.md), and [observability](../observability.md).

## Milestone roadmap (order is a proposal, not a calendar commitment)

| Milestone | Priority | Status | Outcome / exit criterion |
| --- | --- | --- | --- |
| **M0 — Policy and evidence audit** | P0 | In progress — M0a complete; M0b role ID and eligibility policy confirmed, enforceability pending | Evidence audit and SELECT-only simulation reviewed. Dedicated role ID `1570682697649754142` is user-confirmed created; 100-Duskit price, one-active limit, manual leader winner-consumption and five eligibility criteria agreed. Evidence coverage, actual role counting, permissions and technical error corrections require verification. Clean-FWA UNKNOWN; no issuance approved |
| **M1 — Ledger and Dusk hub** | P0 | **Foundation merged — M1a #1975, M1b Part 1 #1977, Part 2a #1980, Part 2b #1991; TB7 guild-local wallets merged (#2467)** | [TB7 implementation/recovery record](../diagnostics/tb7-guild-local-wallets.md): opaque identity, guild-scoped wallet/ledger references, global event/policy keys, empty-table guard and preserved immutable triggers. No reward sources, role grants, spending or backfill are wired. Admin correction/reversal/resolve commands remain behind the production-only, default-off mutation gate; production rollout or activation is not authorized |
| **M2 — Verified earning engine** | P0 | M2a Parts 1–2 (#1992, #1993) and M2b earning and quests (#2612, #2623) merged to `dev`, default-off; not activated | War, rep-action and proactive-swap earning and weekly quests are in `dev`. Next: a test-server pilot, then affordability and threshold tuning. BL war rewards still require independent eligibility proof |
| **DBH — Database health, legacy cleanup and growth audit** | P0 review prerequisite before live M2a crediting; P1 targeted optimization | **Part 1 repository audit complete; Part 1b bounded production measurements partially complete (2026-11-14/15 UTC); P1 player-signal diagnosis complete as docs-only work; no cleanup performed** | [DBH diagnostic](../diagnostics/database-health-audit.md) and focused [player-signal-state diagnosis](../diagnostics/database-health-player-signal-state.md): `BotSetting` ~32 MB physical with ~23 MB TOAST; `player_signal_state` 1,941 rows/~43 MB uncompressed values, 1,364 rows last updated 30+ days ago. Code stores serialized array representations instead of compact digests and rewrites complete JSON state. **Next:** separately reviewed implementation of compatibility-first compact fingerprints and evidence-based stale-tag retention; P2 remains small legacy keys and index/telemetry diagnostics. Old timestamps do not prove irrelevance. No deletion, migration, reward activation or backup gate waiver authorized |
| **M3 — Personal Market redemption** | P1 | **In progress — M3a preview merged to `dev`; M3b ledger holds and purchase path merged to `dev`; default-off, not deployed; eligibility checks and leader consumption command merged (#2617, #2652); purchases not enabled** | Personal +1 proof of concept: role ID `1570682697649754142`, one active Duskits entitlement per Discord member, 100-Duskit spend, enforce 2-month alliance tenure and 30-day compliance/swaps/error rules with evidence/leader review. Idempotent ledger/role grant, manual win-consumption cycles and technical corrections; no live grant until approved |
| **M4 — Alliance Transfer Pool** | P1 | Opt-in, offers, dual acceptance, sync verification and rewards merged to `dev`, default-off; not verified in Discord. [Pilot runbook](../runbooks/dusk-transfer-pilot.md) | Live pilot; remaining: one-way moves, rotations, campaigns and leader controls |
| **M5 — Engagement & recognition** | P2 | **Weekly quests merged (M2b); the rest not started** | Weekly quests, profiles, configurable per-clan/alliance rankings, achievements; raw Clash stats separated from earned Duskits |
| **M6 — Clan Sponsor / treasury** | P2 | Deferred | Extend verified role-entitlement fulfillment to multiple eligible unique members only after the personal flow works and sponsorship price, service rule, organizer budget, entry limits and authorization are confirmed. Pooled treasury optional |

### Implementation slices — scoped PRs, not one giant change

- [x] M0a part 1: Document eligibility/evidence sources, query designs and hard UNKNOWN states. See [Dusk reward evidence diagnostic](../diagnostics/dusk-reward-evidence.md). No database sample or reward issuance was performed.
- [x] M0a part 2: Ran and reviewed a real eight-week, one-guild SELECT-only historical earnings simulation and a post-fix rerun against the same fixed scope. The corrected classifier eliminated 5,900 war-end-only identity conflicts without issuing or recognizing any clean-FWA rewards: all 199 rosters remain unproven. Recognized FWA rep work and draft calibration are documented in the [historical earnings simulation diagnostic](../diagnostics/dusk-historical-earnings-simulation.md). This closes the **simulation/review task only**, not reward eligibility, rate approval, or issuance.
- [ ] M0b: **Agreed:** 100-Duskit personal price; dedicated Discord role `1570682697649754142` user-confirmed created; independent stacking; one active role; manual leader consumption on a win; repurchase after consumption; 2-month alliance tenure plus the four 30-day compliance, attack, swap and base-error requirements; no voluntary refunds. **Remaining:** verify actual giveaway weight, role permissions and winner cleanup; define evidence coverage and manual adjudication for missing historical data, technical error corrections, deadline details and member-facing rules. M6 sponsorship deferred. **M0b not complete**.
- [x] M1a: **Merged PR #1975** (2026-11-13; `ac8b3bdd8775d6d4cf7519799c85d459a1b0edd9`): separate Discord-identity wallet, append-only signed ledger, canonical single-recipient/multi-beneficiary event claims, policy provenance, compensating reversals/pending-review records, nonnegative atomic balance and safe retries. No commands, issuance, role grants, schedulers or historical backfill. Target migration SQL and focused concurrency were tested on disposable PostgreSQL, and GitHub CI passed. **Full fresh-DB historical `prisma migrate deploy` replay remains blocked by pre-existing `20260305010000_currentwar_clantag_pk` / `CurrentWar_pkey` dependency; representative existing-schema migration preflight is still required before production release.**
- [x] M1b Part 1: **Merged PR #1977** (2026-11-13; `eee03585ebf6b3a7c65d344230bce2cded1f5aa1`): private, self-only `/dusk` available balance, lifetime qualifying earned and bounded recent/paginated transaction history; zero-wallet reads create no wallet; caller-only history buttons; command registration, help, permissions and integration tests cover the global Post to Channel privacy boundary. GitHub CI passed. No issuance, spending, role grants or admin mutations. **Implemented in `dev`; production deployment not verified.**
- [x] M1b Part 2a: **Merged PR #1980** (2026-11-13; `66fa3e0928f6b3f77b9859aaa0ffb87914bdce6b`): private `/dusk-admin audit user:<member>` with native Administrator authorization separate from configurable `/permission`, fresh selected-member verification, bounded ledger pages, source-event provenance and pending/resolved reversal inspection. Global Post to Channel excluded; tests cover permission, evidence and Discord embed limits. GitHub CI green. Read-only; no mutations or migrations. Implemented in `dev`, not verified deployed to production.
- [x] M1b Part 2b: **Merged PR #1991** (2026-11-14; merge `ea2b5763`): private `/dusk-admin adjust`, `reverse`, and `resolve` preview/confirm workflows with native Administrator and verified-member checks; append-only corrections and technical reversals, idempotent pending-review resolution, nonnegative balance enforcement and provenance. Amended commit `c1e01c1` added explicit active-production plus default-off `DUSK_WALLET_MUTATIONS_ENABLED` gating, confirmation-time rechecks, and outcome-uncertainty reconciliation after Discord/DB failures. GitHub CI run #4232 passed. **Merged to `dev` only; not deployed or enabled in production; no historical issuance, spending, role grants, or production writes were performed.** Clan-leader giveaway-role removal never grants wallet adjustment authority.
- [x] M2a Part 1: **Merged PR #1992** (2026-11-14; merge `8d0b46be`): bounded, deterministic, read-only evaluation for narrowly recognized persisted FWA rep-work events. It deduplicates by immutable persisted `dedupeKey`, attributes directly to Discord identity, preserves source provenance/reason codes, reports UTC-week draft cap calculations, and leaves source updates unproven corrections. **No reconciler, ledger write, issuance, payout, role grant, or reward activation was included.** See [Dusk rep-work reward evaluator diagnostic](../diagnostics/dusk-rep-reward-evaluator.md).
- [x] M2a Part 2: **Merged PR #1993** (2026-11-14; merge `ac384db7`): Adds a bounded, deterministic, read-only reconciliation preview over the Part 1 evaluation and existing Dusk ledger/source claims. It distinguishes candidates, matching existing provenance, duplicate/conflicting claims, UNKNOWN evidence, changed source evidence, executed reversals, and unresolved reversal requests; it reports reason codes and rep-work-only simulation cap diagnostics. **No ledger or claim inserts, mutation calls, scheduler, payout, backfill, deployment, or reward activation is included.** See [Dusk reward reconciliation preview](../diagnostics/dusk-reward-reconciliation-preview.md).
- [x] **DBH Part 1 — Read-only database health and lifecycle audit (2026-11-14):** Repository/schema/migration/code tracing is complete in [`docs/diagnostics/database-health-audit.md`](../diagnostics/database-health-audit.md). It inventories 16 semantic `BotSetting` families/29 namespace variants, active and compatibility ownership, historical/growth risks, query/index evidence, classifications, and a separately approved SELECT-only measurement plan. No cleanup, deletion, migration, or runtime change was performed.
- [x] **DBH Part 1b — Bounded production measurement record (2026-11-14/15 UTC):** The operator-supplied restricted-session aggregates record `BotSetting` physical/logical footprint, 1,941 `player_signal_state` rows/~43 MB logical values, age buckets, and selected namespace totals. No raw values were exported and no cleanup or application change occurred; field composition, write amplification, and stale-row ownership remain open evidence questions.
- [x] **DBH P1 — `player_signal_state` diagnosis (docs-only, 2026-11-15):** The focused diagnostic maps producers/consumers and downstream timestamps/snapshots, preserves the current array normalization contract, records exact local fixture byte accounting, proposes aggregate-only field measurement, defines a v1/v2 lazy transition and rollback barrier, evaluates unchanged-write freshness, and keeps stale-row retention separate. No implementation or production data action is authorized by this checklist item.
- [ ] **DBH Part 2 — Controlled improvements (after audit and explicit scope approval):** Address proven high-value issues through small isolated PRs (e.g., typed `BotSetting` ownership/refactoring, safe bounded retention/archival, query/index improvements, removal of genuinely unused schema/code). Establish service ownership, regression tests, query/row-growth baselines, backward compatibility, and migration rollout/rollback plans. Do not delete production data, prune history, drop tables/indexes, rewrite ledger/accounting, or run maintenance commands without explicit approval and a verified off-host backup/retrieval/disposable-restore recovery gate. Prefer non-destructive changes first; preserve immutable Dusk ledgers/claims, compliance, war history, membership, provenance and other operational evidence.
- [ ] M2a Part 3 (**partially implemented, default-off; no live crediting**): the `DuskRepWorkCreditingService` credits only verified bot-posted FWA mail (`MAIL_SENT` / `fwa_match_mail_send`) under an explicit `DuskRewardPolicyVersion` named by `DUSK_REP_WORK_CREDITING_POLICY_VERSION`, on the active production runtime only, with idempotent ledger claims keyed by the immutable event id, and explicit verified corrections as compensating reversals; nothing calls it yet, and rates, caps, scheduling, other sources and activation remain undecided. No verified persisted spin-confirmation rep-work event exists (root claims are reminder opt-ins). Original scope: One reliable reward source with approved policy, active-production-only reconciliation/crediting, durable claim ownership, safe retry/ambiguous-outcome recovery, correction handling, bounded observability, and rollback/reversal tests. Implementation can proceed separately, but do **not activate live crediting** until the DBH Part 1 findings relevant to reward integrity and storage have been reviewed, migration compatibility is verified, and release/recovery gates pass. Part 2's preview does not issue or authorize Duskits.
- [x] M2b (**merged to `dev` in #2612 and #2623, default-off**, #2606): approved rates and caps, war, rep-action and announcement-evidenced proactive base-swap earning (reactive swap earning disabled: no automatic evidence), and the weekly quest framework: stored random assignment over war, Capital Gold, solo district and solo Capital Peak quests (provisional beta thresholds approved). [Quest evidence assessment](../diagnostics/dusk-quest-evidence.md). Not activated or deployed. It supersedes the unwired M2a Part 3 crediting path, which shares its ledger source claims so neither can pay an event twice.
- [ ] M2b follow-up (**merged to `dev` in #2658, default-off**, #2606): weekly donation and Capital Gold contribution history with two quests (net donations, Capital Gold contributed), and timestamped base-swap acknowledgments. Reactive swap earning stays disabled. Tony approved the existing thresholds provisionally for beta; monitor and tune after the pilot. [Quest evidence assessment](../diagnostics/dusk-quest-evidence.md). Not activated or deployed.
- [ ] **M3b — Ledger holds and the personal +1 purchase path (owner-requested; merged to `dev`, not deployed or enabled).** `reserve`/`settle`/`release` with database-enforced held funds; every debit, including admin corrections and reversals, uses the available balance (a reversal that would take held funds becomes a pending review). `DuskEntitlement` allows one open entry per member and item, spends only after verified role delivery, and keeps uncertain outcomes held: a hold returns only when no grant was sent or Discord refused the single attempt. An uncertain grant has no release path; it settles once the role is present (including a manual grant). `expiresAt` is reserved for later temporary items; no such item exists and nothing expires yet. **Next slice:** real tenure/compliance eligibility and a guild-specific test role mapping. **Still blocking activation:** eligibility evidence (purchases remain `unavailable`), an authorized command and permission for recording win consumption and reconciling held deliveries (service methods only today), role permission and giveaway-count verification, and migration preflight.
- [ ] **M3c — Personal +1 eligibility and administration (owner-requested; merged to `dev` in #2617, not deployed or enabled).** Eligibility needs current token-verified ownership and two months of continuous observed membership on the same account (absences up to 24 hours bridged), withholding accounts with another known owner inside those months; ownership history does not have to reach back that far. The 30-day evidence must be provably complete: gap-free numbered syncs, a recorded war per sync for the member's FWA clans, archived rosters with a sourced team size matching participation rows, completed compliance checks, and full CWL rounds. Per-guild role configuration with permission and hierarchy checks; Administrator `reconcile` and manually attested `consume-win` bound to one entry and a same-server message; [synthetic test-guild dry-run](../runbooks/dusk-market-test-guild-dry-run.md) (not yet run in Discord). **Base-swap prompts and base errors (interim, fail-closed):** any stored base-swap post in the server that named the member in the last 30 days makes eligibility unavailable, acknowledged or not, because nothing proves the swap or fix happened in time. Posts that never mentioned the member are ignored. A prompt whose post was never stored cannot be seen. **Owner decision before enabling purchases:** whether an acknowledgment, or a leader's attestation, should count. **Unmeasured:** how many real members have complete evidence. A war without a sourced archive, a skipped match or a season without recorded CWL clans makes eligibility unavailable. This supersedes the "eligibility evidence", "authorized command" and "test role mapping" items listed under M3b.
- [x] **M3a — Private preview (PR #2568, merged to `dev`; not deployed).** `/dusk` shows a private read-only Dusk Market preview behind `DUSK_MARKET_TEST_GUILD_IDS`. The ledger reservation contract it was blocked on is delivered by M3b.
- [x] **M4 — Composition Transfer Hub (#2610, #2621; merged to `dev`, default-off).** Per-server clan scope, member opt-in, computed swap offers, two-member acceptance, ordinary-sync verification, permanent Home change and +20 / +10 rewards, each behind its own gate; not activated or verified in Discord.
- [ ] Later M3–M6 work: Split each milestone into small service/persistence, commands/UI and verification/reliability PRs after preceding scope is reviewed.

**Mandatory release gates:** no architecture ownership conflicts, no accidental reward issuance in staging, deterministic repeated-event handling, no negative wallet or double redemption, no regression to existing war/mail/sync/reminder flows, migration safety, documented permission targets, robust tests, production metrics and a rollback/disable switch.

## Open questions / decisions to make before launch

### Owner decisions, copy-ready (2026-12-23)

Quest thresholds were approved provisionally for beta: 3 compliant wars; 20,000 Capital Gold looted by one account in one
finalized raid weekend; solo district in 2 hits or fewer; solo Capital Peak in 3 hits or fewer; 500 net donated troop space;
and 20,000 Capital Gold contributed by one account. Each quest pays +8 once per member/guild/UTC week within existing caps.
Monitor and tune after the pilot. This approval does not activate earning, authorize issuance, or allow backpay.

1. **Base-contest winners:** "May a featured winner replace a canonical `/fwa layout` slot, which is shared by every server? Until then the handoff only shows the command."
2. **Shop items:** prices for the clean nickname and clan-wide +1 (500 is a proposal), and the trigger and author of custom responses. The rest is agreed in the [shop entitlement record](../diagnostics/dusk-shop-entitlements.md).
3. **Examples contribution and social-follow rewards:** "Which actions earn Duskits, how much, what proves each one, and is each one-time or repeatable?"
7. **Quest thresholds:** "Keep 500 net donated troop space and 20,000 contributed Capital Gold, or change them?"

### Earlier open items

- [ ] **Discord role fulfillment boundaries:** User-confirmed new role `1570682697649754142` (display `+1 [Giveaway Entry];`). Verify its counted +1, bot permissions and inclusion in **manual leader winner cleanup**. Consumption provenance and technical correction flow are unimplemented; maintain one active Duskits role, idempotent purchase and no discretionary refund. Sponsorship deferred.
- [ ] **Existing bonus-role coexistence:** The original three +1 roles continue to stack and are **untouched by Dusk**. A member may hold all three plus **one Duskits +1** (four total). Confirm the giveaway counts the new role as an independent entry and Elle's winner-removal workflow covers it. No Rising Maple API requirement.
- [ ] **Entry eligibility evidence:** Policy agreed: 2 months' alliance membership; no violations in prior 30 days; all required war attacks used compliantly in prior 30 days; actual base-swap prompts honored with acknowledgment when mentioned (**no acknowledgment required if already compliant and not mentioned**); flagged base errors resolved within their posting sync and acknowledged. Clarify the mentioned-but-already-compliant case and historical evidence/leader adjudication. Avoid auto-qualifying on missing data.
- [ ] **Giveaway promotional terms:** A funded member with any existing +1 roles may buy one dedicated Duskits +1 while not holding it, subject to the agreed evidence criteria. Confirm event-specific rules and whether a free alternative or other restrictions are required.
- [ ] **Coin budget:** Keep the agreed **100-Duskit initial personal entry price** distinct from unvalidated earning pace and affordability; calibrate real earning distributions, multi-account effect and future clan sponsor liability using observed data. A read-only [affordability report](../diagnostics/dusk-affordability-report.md) (#2287) now projects weekly earnings and the share reaching 100 for a *candidate* policy from supplied evidence; it chooses no rate and issues nothing. Do not silently change the agreed price to compensate for weak evidence.
- [ ] **Reliable war scoring:** Which completed BL/attack evidence proves a triple? What counts as qualifying clean FWA participation? How do corrections/re-evaluations reverse payouts?
- [ ] **Rep stipend:** Define verified weekly minimum, rate, idempotent period, and overlap with per-action earnings.
- [ ] **Quests:** Which are achievable by casual members without forcing moving clans or improper gameplay?
- [ ] **Transfer eligibility:** How are 14-day residence, temporary transfers, Home changes, stale membership and per-user cooldowns handled?
- [ ] **Clan sponsor (M6, not personal PoC):** Define six months of good service (e.g. qualifying active weeks, not an unbroken perfect streak), sponsor price, eligible recipients, per-event/clan limits, funding and affordability only after the personal flow is proven.
- [ ] **Base-swap responsiveness (lower priority):** Consider durable prompt/mention, outcome and repeated-issue reporting after verifying source coverage. BL repeated pings may be legitimate; never use consecutive warnings alone as an automatic disqualification or payout.
- [ ] **Proactive correct-base rewards:** Agreed direction to reward an independently verified pre-prompt swap for an account already correct and unmentioned. Establish authoritative before/after evidence, timing, dedupe and rate before enabling, or remain UNKNOWN.
- [ ] **Ledger audit and administrator rights:** Self-view contributions/transactions; admins may audit all members and **only admins may adjust or technically reverse Duskits**, with immutable actor, timestamp, reason and reference. Restrict clan-leader role consumption permission from wallet mutations.
- [ ] **Launch mechanics:** Enablement flag, no back-pay, announcement/onboarding copy, economy admin permissions and support playbook.

## How to maintain this document

This is the **vision/roadmap source of truth**, not an implementation spec or authorization to deploy incentives.

1. When we settle a decision, move it from “proposed/open” to “agreed,” recording the reason and date in the log below.
2. When a PR starts or merges, update its milestone status, scope, blockers, any changed assumptions, and the relevant unchecked task. Never mark shipped based on a plan alone.
3. Keep documented product promises distinct from unverified suggestions. Changes affecting architecture must also update the canonical architecture/project-brain docs in the implementing PR.
4. Keep implementation work in small, reviewable feature-branch PRs. Follow `scripts/start-feature.sh`, `docs/core-priorities.md`, tests, help and command coverage requirements.
5. At each checkpoint, reassess **member fairness, currency issuance, sponsor liabilities and member experience**. Do not sacrifice clan relationships or operational reliability for engagement metrics.

### Decision log

| Date | Decision / discussion | State |
| --- | --- | --- |
| 2026-12-24 | Owner agreed the transfer rules above, a pilot-first transfer launch, the clean nickname (current name without the clan suffix, 7 days) and the clan-wide +1 (kept until a win on its own role; sponsor included if eligible; one per recipient, stacking with the personal +1; unknown eligibility skipped). Prices stay unset and both items off sale; custom responses parked | **Agreed**; not built |
| 2026-12-23 | Owner kept acceptance by both members for transfer swaps, with no mandatory leader approval (#2605) | **Agreed**; matches the merged flow |
| 2026-12-22 | Owner approved earning rates: compliant FWA war +4, proactive base swap +8, completed and acknowledged reactive swap +2, verified rep action +2, weekly quest +8 once per week; routine cap 30, separate rep-work cap 20; checklist reactions and spin claims earn nothing (#2606). Supersedes the draft amounts in the reward design table for these actions; activation is not authorized | **Agreed rates**; implementation default-off |
| 2026-12-22 | Owner agreed that the first successfully posted, complete leader `/fwa base-swap` announcement is proactive-swap evidence: an eligible roster account absent from its unswapped list has already swapped. Reactive rewards need evidence of the actual swap plus acknowledgement; no routine administrator verification (#2606) | **Agreed evidence**; proactive automatic and default-off, reactive disabled pending automatic evidence |
| 2026-11-14 | Add a cross-cutting database-health audit to the Duskits development plan, prioritizing `BotSetting`, legacy/dead data ownership and growth, query/index efficiency, and retention; position read-only diagnosis before live M2a crediting and defer any destructive work to separate approvals and verified recovery safeguards | Agreed audit priority and ordering; actual inefficiency, obsolete data and growth remain unverified |
| 2026-11-15 | Complete the focused DBH P1 `player_signal_state` diagnosis after the bounded production measurement record: treat serialized array representations and full-state rewrites as the verified optimization target; require a v2-aware rollback target, exact activity/timestamp parity, and separate stale-row evidence before implementation or cleanup | Diagnosis complete as documentation; implementation, field-level production composition, savings, retention eligibility, migration and production action remain open |
| 2026-11-12 | Name currency **Duskits**, plural; explain clearly on first use | Agreed |
| 2026-11-12 | Hybrid reward model: performance + service; voluntary transfer pool | Agreed direction |
| 2026-11-12 | Aim for personal +1 after ~1–2 months, clan-wide sponsor after ~6 months | Time horizons, sponsor price and earning rates remain provisional; personal +1 price subsequently agreed at 100 Duskits |
| 2026-11-12 | Project owner reconfirmed Elle's **permission and advocacy** for +1 giveaways in Dusk; general concept approval is settled, while specific event funding, fulfillment, limits and automation remain undecided | Explicit endorsement confirmed (user-reported); operational terms open |
| 2026-11-12 | Prioritize a **personal +1 proof of concept** using Discord roles; later confirmation establishes that +1 roles persist across giveaways until a win. Keep extensible for future clan sponsors without bulk funding or treasury now | Agreed direction; win-consumed lifetime confirmed; sponsorship deferred to M6 |
| 2026-11-12 | User provided screenshot showing separately earned `+1 [Giveaway Entry]` Discord roles (three visually distinct punctuation variants), Clan Games multiplier roles, and a `+3 Sponsored Clan` role. Giveaway participation is role-defined, not an external Rising Maple fulfillment process; exact role IDs were not provided, while role stacking was subsequently confirmed by the project owner | Observed role surface; later stacking confirmation recorded separately; no integration requirement |
| 2026-11-12 | Project owner clarified **Elle manually removes all +1 giveaway roles when a member wins**; otherwise they persist between giveaways. A Dusk +1 should therefore be win-consumed, not reset every drawing. Need confirmed winner-consumption provenance before any new purchase; role disappearance alone does not establish a win | Agreed/user-reported giveaway rule; consumption evidence mechanism open |
| 2026-11-12 | After winning, members **may purchase another Dusk-funded +1** as soon as they have enough Duskits and their previously purchased Duskits role was consumed; each purchase starts a new win-consumed entitlement. No permanent one-purchase limit or post-win cooldown | Agreed; must prevent duplicate active Duskits grants and prove prior win |
| 2026-11-12 | Earlier discussion established that the **three existing +1 roles stack** and initially proposed buying available slots among those three | **Superseded** for Dusk purchases by later dedicated-role decision; existing three roles still stack |
| 2026-11-12 | Earlier design allowed purchasing any missing existing +1 role, potentially all three with funds | **Superseded** by dedicated Duskits role with one active purchase |
| 2026-11-12 | Project owner selected a **separate Duskits +1 role** which stacks with all three existing +1s (allowing four total) and cannot be bought again **while active**. On a win Elle consumes/removes it with the other roles, after which it may be purchased again if funded | **Agreed** personal-role policy for M0b; role ID and launch mechanics pending |
| 2026-11-12 | Project owner confirmed **100 Duskits** as the **initial price for one dedicated Duskits +1 giveaway role**, without a live issuance or deployment authorization | **Agreed initial shop price**; earning-rate calibration and rollout safeguards still required |
| 2026-11-12 | Project owner reported creating dedicated role **`+1 [Giveaway Entry];`** ID **`1570682697649754142`**; clarified **authorized leader manually removes winner roles**, established 2-month alliance tenure plus 30-day zero violations / compliant attacks / prompt-and-ack swap / in-sync base-error resolution eligibility, and rejected voluntary returns for Duskits. Technical reversal remains a proposed safety correction, not a member return option | **Agreed product policy and user-reported role creation**; historical evidence sufficiency, live role counting/permissions and operational exception rules pending |
| 2026-11-12 | Owner clarified **no reaction is required** when already on the correct base *before a prompt* and **not mentioned**; wants such independently proven proactive swaps to earn Duskits, with reward rate and proof TBD. Repeated pings may inform responsiveness analysis but **cannot prove nonresponse**, particularly in BL wars where repeated swap demands can be valid; tracking is lower priority | Agreed no-ping exception and proactive-earning direction; heuristic/reporting proposal, evidence/rate unimplemented |
| 2026-11-12 | Owner confirmed no voluntary refund; accepts technical correction for failed/duplicate charges, and requests member contribution/transaction audit history with **admin-only Duskit refunds, reversals and adjustments**. Giveaway winner-role consumption remains a separate manual leader permission | Agreed accounting and permission model; no ledger or commands implemented |
| 2026-11-13 | **PR #1975 merged into `dev`** (merge `ac8b3bdd8775d6d4cf7519799c85d459a1b0edd9`): M1a schema/service foundation, append-only wallet ledger, canonical event claims, serialized balance protection and audited pending reversals; no command/reward/redemption wiring. GitHub CI green. Local disposable PostgreSQL target migration/race checks reported, but full blank-database migration-chain replay blocked by older CurrentWar migration dependency | **M1a implemented in dev, not proven production deployed**. Representative existing-schema migration preflight still required before release. M1b admin audit/mutation not yet implemented |
| 2026-11-13 | Project owner adopted the supplied 128×128 gold crescent-and-star Duskit coin as the **official Duskits currency symbol**. Repository rendition at [`assets/duskit-128.png`](../../assets/duskit-128.png); usage at [`assets/README.md`](../../assets/README.md) | **Agreed branding**; Discord custom emoji upload/ID and bot UI integration unverified |
| 2026-11-13 | **PR #1980 merged into `dev`** (merge `66fa3e0928f6b3f77b9859aaa0ffb87914bdce6b`): administrator-only private read-only wallet/ledger/source/reversal audit with native Administrator guard and current-member validation; CI green | **M1b Part 2a implemented in `dev`; production deployment not verified.** Part 2b mutations remain separate |
| 2026-11-13 | **PR #1977 merged into `dev`** (merge `eee03585ebf6b3a7c65d344230bce2cded1f5aa1`): self-only private `/dusk` balance, lifetime earnings and bounded paginated ledger history, with zero-wallet read behavior and integrated protection against global Post to Channel. GitHub CI green; no earning, purchase, role or admin mutation wiring | **M1b Part 1 implemented in dev; production deployment not verified.** Next: read-only admin audit (Part 2a), then mutation and reversal review (Part 2b) in separate PRs |
| 2026-11-12 | M0a part 1 repository evidence audit completed: FWA rep-work is strongest, clean FWA participation conditional, BL/base-swap/transfers require stronger proof; no production sample run | Evidence diagnostic complete; simulation pending |
| 2026-11-12 | Prepared a manual bounded read-only M0a part 2 simulator with strict/provisional/UNKNOWN reporting, source deduplication, weekly cap analysis and deterministic fixture tests; no historical database sample was run | Implementation prepared; M0a part 2 remains incomplete |
| 2026-11-12 | First eight-week SELECT-only sample executed twice with a fixed snapshot: 199 ended wars, 9,950 participation rows, and 5,900 end-time-only identity conflicts; all production rosters remained UNKNOWN | Initial provenance diagnosis; subsequently addressed by PR #1962 |
| 2026-11-12 | M0a part 2 reviewed after merged PR #1962 and a bounded post-fix rerun: no remaining war-identity conflicts; all 199 rosters still UNKNOWN; 589 recognized rep actions, 1,178 uncapped / 992 capped draft Duskits, 16 observed earning users, and one projected to reach 100 in seven weeks at the observed rate | Simulation milestone complete; +2/action, 30/week, and 100-entry target stay provisional; clean-FWA and other unproven evidence must not earn; no payout/backpay authorized |

### Success measures (initial)

- Share of **eligible active Discord members** earning Duskits in a four-week period, segmented by single-account/multi-account and rep/non-rep.
- Distribution of time to first personal reward for reliable members (target ~4–8 weeks, without required competitive triples).
- Duplicate reward/reversal incidents, unfulfilled redemptions and wallet reconciliation discrepancies (target zero unresolved).
- Verified *voluntary* beneficial transfers, sustained 14-day stays, and net before/after composition improvement; also monitor member withdrawals.
- User comprehension: members understand “Duskits” and where to find earnings/market without a staff explanation.

**Next action:** Review the completed **DBH Part 1 — read-only database health and legacy-growth audit** and separately decide whether to authorize bounded operator measurements. PR #1993 completed the M2a Part 2 read-only reconciliation preview; M2a Part 3 live crediting remains unimplemented and requires separately approved policy and activation. Audit findings relevant to reward correctness/storage should be reviewed before live crediting, but do not assume general refactoring is a prerequisite to safe design. No database cleanup or production write is authorized. Continue M0b role/configuration and eligibility evidence verification separately. This does not authorize issuance or spending. **Before any production release**, verify the additive M1a migration against a safe representative existing-schema database (fresh-database historical migration replay is not proof of deployed-schema compatibility). M0b role/configuration and 30-day eligibility evidence remain pre-redemption blockers: verify role `1570682697649754142` and published terms. **Price (100 Duskits), one active role and no voluntary refunds are agreed.** No Rising Maple API or external fulfillment registry is assumed. Treat sponsorship as an M6 follow-on rather than a personal proof-of-concept dependency. Do not treat the completed simulation as approval for rates, clean-FWA eligibility, retroactive rewards, production deployment, or issuance. **No code or reward issuance is authorized by this roadmap alone.**
