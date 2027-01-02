# Dusk Market expansion: contract

Frozen 2027-01-02 on `feature/dusk-market-expansion`, from `dev@7679194`. Issues: #2689 (parent), #2800 (server shop),
#2690 (clean nickname), #2691 (clan-wide +1). Nothing here authorizes activation, sales, grants, deployment, a merge to
`dev` or promotion. A change to this contract is made here by the integration coordinator and announced to the slices.

## Scope

- Server `/shop` items may sell an existing cosmetic role, permanently or timed (30 days unless the administrator picks
  another whole number from 1 to 365).
- Built-in **clean nickname** for 7 days (#2690).
- Built-in **clan-wide +1** sponsorship (#2691), implemented with its sale gate closed.
- Parked: custom responses, custom role creation, gifting a personal +1.
- Unchanged: the personal +1 (price, eligibility rules, role, consumption, `DuskEntitlement`). Existing balance, ledger,
  reservation, entitlement and shop rows are not rewritten or backfilled.

No price is approved except the personal +1's 100. Nickname 30, colored role 50, supporter 75, permanent collectible 250
and sponsorship 500 are discussion proposals only. Never seed or default one.

## State owners

| State | Owner |
| --- | --- |
| Held, spent and released Duskits | `DuskLedgerService` `reserve`/`settle`/`release`, unchanged |
| Personal +1 | `DuskEntitlement` / `DuskEntitlementService`, unchanged |
| Server shop items and orders | `GuildShopItem`, `GuildShopPurchase` / `GuildShopService` |
| One Discord effect per guild, member and effect: delivery, expiry, removal | `DuskRewardGrant`, transitions only in `duskRewards/grantStore.ts` |
| One sponsor's clan-wide order | `DuskSponsorship` / sponsorship slice |
| Built-in item settings (audited, revisioned) | `DuskGuildEconomySettings`: `market.cleanNickname`, `market.sponsorship`; absent means off |
| New-purchase hold | `DuskMarketPurchaseControl`, plus platform policy `duskit` |
| Pending reconciliation and expiry job | `duskRewards/grantScheduler.ts`, one interval, active production runtime only |

## Grant rules

- `sourceType` is `shop` (`sourceId` = `GuildShopPurchase.id`), `nickname` (`sourceId` = request ID; the grant holds
  `reservationId` and `priceDuskits`) or `sponsorship` (`sourceId` = `DuskSponsorship.id`, one grant per recipient).
- `effectKey`: `role:<roleId>`, `nickname` or `clan-plus-one`. One PENDING or ACTIVE grant per guild, member and key
  (unique on `openEffectKey`, which is cleared when the grant ends). An expired effect that is not yet removed still blocks a new one.
- Create the grant inside the `reserve` transaction, before any Discord request. Terms are copied then: price, role,
  duration, config revision. Later catalog or settings edits never change an admitted order.
- Only the caller that wins `claimDuskGrantAttempt` sends the Discord request, once, with no retry.
- Settle only after a fresh read shows the effect; call `activateDuskGrant` inside the `settle` hook. `expiresAt` counts
  from that verification.
- Release only with proof: never attempted, or Discord refused the single request (`failDuskGrant` inside the `release`
  hook). An unknown outcome stays held and is never sent again.
- `ACTIVE` ends as `EXPIRED` (removal verified), `CONSUMED` (verified giveaway win) or `REVOKED` (administrator, after a
  read shows the effect is gone). A missing effect alone never ends a grant, except a timed one at its expiry.
- Never create a grant for a role the member already has, and never remove a role or nickname without a grant for it.
  Limitation: Discord records no provenance, so a role an administrator removes and re-adds by hand during a timed
  grant is still removed at expiry.

## Admission, evidence and reconciliation

- Sale gate: a new timed-role or nickname purchase also needs `isDuskRewardSaleApproved` (`DUSK_REWARD_SALES`, empty
  by default, so nothing new is on sale after a deploy). It is checked at admission only, never by expiry or
  reconciliation. Permanent and roleless `/shop` items keep working as today. Sponsorship stays closed in code.
- New purchase: `checkDuskRewardAdmission` before anything, and `assertDuskRewardPurchaseOpenInTx` as the
  `beforeReservation` hook of `reserve`. Built-in items also read `getDuskGuildEconomyAuthorityLocked` there and require
  source `database`, the confirmed revision and `market.mode` `open`. Do not use
  `assertDuskGuildEconomyMarketSnapshotForReservation`: it also requires the personal +1 to be enabled, which built-in
  items do not. `requiresActiveRuntime` is true for timed and built-in items. (Integration: the setup panel must let the
  Market open without the personal +1.)
- Role safety, checked fresh at sale configuration and again at purchase: below the bot's highest role, not managed, no
  staff permissions, not in `listDuskReservedRoleIds` and not a role autorole or another Dusk sync manages.
- Evidence is a forced Discord read. `unknown` changes nothing.
- The scheduler passes due PENDING grants to `reconcile` (reads only, never sends the grant) and expired ACTIVE grants to
  `expire`. A handler records its own state change, or returns `retry` and the scheduler backs off up to one day. Holds
  and a closed Market never stop either.
- Administrator actions need native Administrator, a fresh member and guild check, and an explicit confirm. Components
  are bound to the guild, member and revision they were drawn for.
- No new polling, and no Discord or Clash API call per message.

## Slices

Base: the frozen commit recorded on #2689. No source-slice PR. Push only your own branch.

| Slice | Issue | Branch | Owns |
| --- | --- | --- | --- |
| A. Shop roles and delivery | #2800 | `feature/dusk-market-role-rewards` | `services/GuildShopService.ts`, `commands/GuildShop.ts`, `services/duskRewards/shopRole*.ts`, `tests/guildShop*`, `tests/duskShopRewards*` |
| B. Clean nickname | #2690 | `feature/dusk-market-clean-nickname` | `services/duskRewards/nickname*.ts`, `commands/duskNicknameMarket.ts`, `services/AutoRoleApplyService.ts`, `services/AutoRoleRefreshService.ts`, `tests/duskCleanNickname*`, `tests/autorole*` |
| C. Sponsorship | #2691 | `feature/dusk-market-sponsorship` | `services/duskRewards/sponsorship*.ts`, `commands/duskSponsorshipMarket.ts`, `tests/duskSponsorship*` |
| Integration | #2689 | `feature/dusk-market-expansion` | Everything else: Prisma schema and migrations, `duskRewards/{contracts,grantStore,grantScheduler,admission,reservedRoles}.ts`, `DuskShopEntitlements.ts`, `DuskEntitlementService.ts`, `DuskGuildEconomySettings.ts`, `Dusk.ts`, `DuskSetupPanelV2.ts`, `DuskAdmin.ts`, `ready.ts`, `Commands.ts`, help, docs, verify scripts |

A worker may also add one line each for its own PostgreSQL suite in `tests/helpers/unitDatabaseGuard.ts` and
`scripts/verify-postgres-suites.sh` (built like `dusk_reward_grants_test`). Any other change to a file it does not own
(schema, contract, glue) is requested from the coordinator with the proposed patch; do not commit it.

Build a test database with `scripts/setup-dusk-rewards-test-db.sh <loopback-url>` on a disposable PostgreSQL and mark it
`COMMENT ON DATABASE … IS 'clashcookies:disposable-test-database'`. Prove one-open-effect and reservation concurrency
there, including a negative control.

### Exports the integration wires

| Slice | Export (in its own files) |
| --- | --- |
| A | `shopRoleHandler.ts`: `createShopGrantHandler: DuskGrantHandlerFactory` |
| B | `nicknameHandler.ts`: `createNicknameGrantHandler: DuskGrantHandlerFactory`; `nicknameCatalog.ts`: `getDuskNicknameCatalogEntry(guildId): Promise<DuskCatalogEntry>`; `duskNicknameMarket.ts`: `handleDuskNicknameMarket: DuskMarketViewHandler` for `${prefix}:nick…` |
| C | `sponsorshipHandler.ts`: `createSponsorshipGrantHandler: DuskGrantHandlerFactory`; `sponsorshipCatalog.ts`: `getDuskSponsorshipCatalogEntry(guildId): Promise<DuskCatalogEntry>`; `duskSponsorshipMarket.ts`: `handleDuskSponsorshipMarket: DuskMarketViewHandler` for `${prefix}:spon…`; a `consume` method for `/dusk-admin` |

## Slice A: shop roles

- `/shop add` takes permanent or timed (days default 30; timed needs a role), records `createdBy`; remove records
  `removedBy`/`removedAt`. `/shop list` shows price, duration and role. Items without a role stay manual, as today.
- Role purchases use a grant. Today a failed `roles.add` refunds even when the role may still arrive; replace that with
  the grant rules. `/shop refund` and `/shop deliver` on a role order need the same evidence. Orders made before this
  change have no grant and keep their manual handling.
- An administrator can end an active role grant after the role is gone (`REVOKED`), so the member can buy again.
- A removal is held for administrator review (recorded problem, retried) while the role belongs to a built-in item, has
  gained staff permissions, is managed or above the bot, or ownership is otherwise unclear.
- A newly added item's role must not carry channel permission overwrites that grant access. Items already in the shop
  keep today's checks.

## Slice B: clean nickname

- The new value is the current display name with the tracked clan suffix removed (`cleanupTrackedClanNickname`); no typed
  text. Nothing to remove means not buyable. Enrollment is required; the +1 eligibility rules do not apply.
- On sale only with database settings, Market mode open, item enabled and a price set. The buyer confirms the shown
  nickname and revision; either changing refuses the purchase.
- At expiry restore the earlier server nickname only if the member still shows what Dusk applied
  (`planNicknameRestore`); otherwise end the grant and leave it. A member who left, missing permission and a restart
  leave a retryable record.
- Never re-apply a nickname someone changed. A restore must not bring back a suffix for a clan the member has left.
- Autorole must not write the nickname of a member in `listDuskNicknameHolds`, checked when it is about to write.

## Slice C: sponsorship (sale gate closed)

- `DUSK_SPONSORSHIP_SALE_OPEN = false` in code; only tests override it. No setup control enables it.
- Recipients come from persisted current clan membership and pass the personal +1 eligibility rules, the sponsor
  included only on the same terms. Unknown is skipped. One entry per person. The sponsor sees the eligible count and
  confirms it; a changed count refuses. At most 50 recipients.
- The recipient role is a separate role, never the personal +1 role or a shop role. Grants have no expiry; a verified
  win ends one as `CONSUMED`.
- Settle when every recipient grant is verified; release when every one is proven not delivered; otherwise the whole
  reservation stays held. No partial charge or refund exists until the owner decides a policy.

## As integrated

- **Known limitation:** nothing records who adds or removes a role, so a role removed and re-added by hand during a
  timed grant is still removed at expiry. To keep a hand-given role, remove it, run `/shop end`, then add it again.
- A member with no linked account gets back exactly the nickname they had before.
- Timed-role removal is held for administrator review whenever the role no longer passes the sale check (staff power,
  channel access, other use), not only when it belongs to a built-in item.
- A role order whose request was never sent or was refused is refunded even if the member has the role by other means;
  Dusk never removes that role.
- A nickname whose outcome is unknown stays held and blocks autorole nickname writes for that member (roles still
  sync). There is no forced release. Autorole can still race a purchase between its hold check and its write.
- Nickname restoration for a member who left a clan waits while a linked account has no stored current clan.
- A sponsor may pick only a clan they are currently seen in. Recipients need a whole roster proven by a successful clan
  member sync within 24 hours, so clans without that sync cannot be sponsored. One order covers at most 50 recipients.
- A partly delivered sponsorship stays held with no administrator action until decision 5 is made.
- The setup panel has no sponsorship control. The Market can open without the personal +1 only when the clean nickname
  is priced, on and operator approved.

## Open owner decisions (block activation, not implementation)

1. Prices: nickname, roles (set per server by its administrator) and sponsorship.
2. Sponsorship role ID.
3. Sponsor eligibility, including the minimum tenure (the roadmap's six-month rule).
4. Organizer event and entry limits.
5. Settlement when only some recipients can be granted: charge in full, charge in part or refund; and what cancel,
   retry and the event limit do then.
6. Whether cosmetic roles also need a membership tenure (today: enrollment only).

Before sponsorship is activated, also confirm the giveaway tool counts the separate role and winner cleanup covers it.
