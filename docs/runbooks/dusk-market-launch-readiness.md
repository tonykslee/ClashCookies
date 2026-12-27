# Dusk Market +1 launch readiness

This checklist prepares a real Discord test-guild review without enabling sales,
changing a wallet balance, granting/removing a role, or contacting Discord. It is
not authorization to change the production runtime or to run a purchase. Use it
to collect the decisions and evidence an owner would need before a later,
separately approved live test.

## Current verified implementation

- The only sale item in scope is one personal Duskits +1 role for 100 Duskits.
  The entitlement stays active until an authorized leader records a verified
  win after removing the role. The member can buy again after that consumption.
- Market purchase and wallet mutation gates default off. The preview has its
  separate `DUSK_MARKET_TEST_GUILD_IDS` gate. A preview-only test does not need
  a role mapping or wallet mutations.
- The role mapping is private, owner-approved configuration. This public
  checklist does not publish a role ID or make claims about a mapped role's
  existence, guild association, permissions, hierarchy, or giveaway behavior.
- The bot does not own or query giveaway-entry counting. It grants its mapped
  role and ends a Dusk entitlement only after an authorized Administrator
  confirms the role is absent and supplies a same-guild, post-purchase message
  that mentions the member. Actual giveaway counting and leader cleanup remain
  external checks.
- Clan-sponsor prices and clean-nickname sales remain unset. Custom responses
  remain parked. This checklist covers no other item.

## Owner decisions and evidence required before a purchase test

1. Confirm which existing test guild may be used and which members may see its
   preview. Do not use the production guild as the test guild by default.
2. Resolve the open eligibility policy for a stored base-swap/base-error post
   that names the member: whether an acknowledgment or a leader attestation can
   satisfy the rule. Until decided and implemented, the existing fail-closed
   rule makes those members unavailable.
3. Identify a test member whose actual eligibility evidence is complete, or
   explicitly approve a safe test-only evidence method. Do not seed or edit
   production records to manufacture eligibility.
4. Confirm the exact role for the test guild by ID, and verify it is a
   permissionless test role below the bot's highest role. Do not reuse a role
   from another guild or infer identity from its display name.
5. Review that guild's giveaway counting and the authorized leader's manual
   win-removal process. Confirm who may use `/dusk-admin reconcile` and
   `/dusk-admin consume-win`, and what message evidence is accepted.
6. Separately authorize each production-runtime setting change and release
   activation needed for a purchase test. These settings are immutable within
   a release: editing configuration and restarting the current release does
   not apply the edits, and the restart procedure refuses changed settings.
   A new release is required; removing settings also requires a new release.
   The live purchase path requires an active
   production runtime and wallet mutations; a purchase necessarily spends
   100 Duskits and grants the mapped role. This task does not authorize those
   writes. Do not enable either gate until that later authorization exists.

## Safe preview-only checklist

Use this only after the owner approves adding the test guild to the normal
runtime's command/preview allowlists. This produces no Dusk Market purchase,
wallet mutation, or role mutation.

1. Record the deployed revision and migration status from the operator's
   approved source. A repository SHA is not deployment evidence.
2. Record the test guild ID and confirm the bot is already installed there.
   Do not invite a new bot or change Discord roles as part of this checklist.
3. Add the guild only to `DISCORD_TEST_COMMAND_GUILD_IDS` (if needed) and
   `DUSK_MARKET_TEST_GUILD_IDS`. Preserve existing values. Keep
   `DUSK_MARKET_PURCHASE_GUILD_IDS` and `DUSK_WALLET_MUTATIONS_ENABLED` unset.
   Do not add or alter a `DUSK_MARKET_ROLE_IDS` mapping for this preview-only
   check. All sales stay closed. These edits require a new release; a restart
   of the existing release will refuse changed settings and will not apply
   them. Removing the temporary allowlist entries later also requires a new
   release.
4. After the separately approved new release is activated, have an approved
   test member run `/duskit`, then open `Dusk Market`.
5. Check the response is private, shows the 100-Duskit item and the member's
   guild-local balance/eligibility result, and has no `Buy` or confirmation
   control while purchasing is disabled. Do not press any purchase control.
6. Record only sanitized revision, gate-state, and observed UI evidence. Do
   not record member balances, identifiers, or private evidence in a public
   channel or issue.
7. Remove only the test guild from the two preview/command allowlists using the
   approved normal configuration process. Do not change any purchase setting.

If any step would require a wallet adjustment, purchase, Discord role change,
new bot, or production configuration change without explicit approval, stop at
that step. There is no safe way to verify live role delivery or win consumption
while also forbidding role changes; those checks remain covered by the
disposable PostgreSQL/fake-Discord command-path suite until a real test is
separately authorized.

## Disposable command-path evidence

`tests/duskMarket.postgres.test.ts` uses the actual `/duskit` and
`/dusk-admin` command entry points, fake Discord adapters, and disposable
PostgreSQL built from the reservation/entitlement migrations. The scenarios
cover verified spend, atomic reservations and ledger settlement, same-request
replay, concurrent purchase, role/guild authorization, role hierarchy and
permission refusal, definite grant failure, uncertain grant and persisted-state
reconciliation, and verified win consumption/rebuy. Its process-restart case
exits a real Node process with a pending hold after an uncertain role grant,
then starts a second process and runs `/dusk-admin reconcile` against the same
disposable PostgreSQL database. The second process reads stable synthetic
"role present" evidence, and the test checks one settled 100-Duskit spend and
one ACTIVE entitlement. This does not verify live Discord state or any member's
live eligibility. The suite also cannot establish whether the live giveaway
counts the dedicated role or whether winner cleanup removes it; those checks
remain owner-only before any sale.
