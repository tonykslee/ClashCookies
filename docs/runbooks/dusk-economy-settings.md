# Guild Dusk economy settings

## Authority and scope

After the reviewed compatibility import, `BotSetting` is the durable authority for each guild's Dusk earning, proactive swap, Transfer Hub, and supported Market item settings. Guild config keys use the internal `dusk_guild_economy:<guild id>` form. A separate `dusk_guild_economy_authority` marker records the one-time cutover. The marker is written only after every reviewed snapshot is present and valid. A guild with no row after cutover receives a database-owned, default-off configuration. Missing or malformed database state never falls back to legacy environment enables.

Platform safety holds remain separate. Active-production checks, protected reference and compo access, earning evidence, wallet caps, ledger settlement, accepted transfer records, and host operator controls remain in their existing owners. Guild administrators can only change their own guild's config through the private `/dusk setup:true` panel after a fresh Discord Administrator check. The panel audits actor, timestamp, reason, revision and before/after values. Its item catalog currently contains only the personal +1 giveaway entry, priced at 100 Duskits by default, with a required guild-local award role.

## Cutover checklist

Production import and feature activation require separate release approval. Do not run this procedure during a feature branch review.

1. Review the current legacy environment values and current operator holds through the existing status commands. Verify that every guild ID, clan scope, payout boundary and role mapping is well formed. The importer rejects malformed lists/scopes and any existing durable guild row that conflicts with the reviewed legacy snapshot before enabling database authority.
2. Take and verify the normal database backup. Keep the previous application release and legacy environment snapshot available through the release rollback window.
3. On the active production runtime only, after the immutable application artifact has been built and installed, run `node dist/scripts/duskEconomySettingsMigrate.js migrate --actor <operator> --reason <change ticket> --confirm` once. The command snapshots legacy effective states, preserves current active/future earning starts and operator earning state, imports legacy route scopes, snapshots eligible in-flight paid swaps, and writes the authority marker last. All guild snapshots, paid-swap backfills and the marker commit in one globally locked database transaction, so a pre-commit failure leaves no partial import. A missing or unreadable legacy earning-control state fails closed; the importer does not treat it as active. A database-backed scope that is missing or no longer tracked fails closed. It never overwrites an existing valid guild config row. It refuses a second run after the marker exists.
4. Review the JSON summary for imported and preserved guild counts and paid-swap backfill count. Read back guild settings with `/dusk setup:true` and compare effective switches, boundaries, roles and holds with the pre-import status. In particular, earning must remain at its exact prior effective start; new Market purchases, paid transfer admissions and proactive rewards must remain in their prior state.
5. Confirm the app is healthy and run the normal smoke checks before considering any separate feature opening. This import does not approve opening a closed route.

The importer preserves the personal +1 preview-only state for legacy test-preview guilds while keeping purchases closed. The paid transfer backfill only marks already accepted or verified records that were admitted under the old enabled payout window. It does not create new rewards.

## Normal operation

- A guild administrator opens `/dusk setup:true` privately. The panel shows the effective guild settings, role, revision and relevant platform holds.
- Earning, proactive +8, Transfer Hub and Market are independent guild settings. Enabling earning or proactive +8 starts at the confirmed effective time and never backdates. A guild administrator cannot release a platform hold or protected reference gate.
- Transfer Hub requires a selected pair of currently tracked guild clans and a fresh qualifying-pair preview. Paid transfers can be toggled only after Transfer Hub is on and have their own no-backpay effective start. Holding or narrowing the scope blocks new admissions; already accepted swaps keep their recorded terms and verification/payout obligations.
- Market supports the shipped personal +1 giveaway entry. The administrator selects a permissionless guild role beneath the bot's highest role and sets a positive whole-number price no higher than 1,000,000 Duskits. Opening confirms giveaway counting and delivery prerequisites. A purchase snapshots price and role; later edits affect future reservations only. Money settles only after Discord role delivery is verified. Uncertain delivery remains held for reconciliation.
- Host operators retain the separate emergency earning, Market purchase and transfer holds. Use those controls for platform safety; guild panel toggles cannot override them. Existing admin reconciliation and win-consumption controls remain available while the shop is held.

## Readback and recovery

Read the `dusk_guild_economy:<guild id>` `BotSetting` value and its audit trail through approved operator tooling, then compare the panel's effective values. A revision conflict means the panel was stale; refresh it before confirming again. A missing row after cutover is default-off. An invalid row or unreadable database is unavailable and must be repaired from a verified backup or audited state; do not enable a legacy environment fallback.

For rollback, keep database authority intact. Restore the previous application release only if that release can safely read the migrated records, or restore the verified pre-cutover database backup together with its matching application and environment snapshot under the standard database recovery procedure. Never delete the authority marker to make the application resume environment-based enables. Do not manually edit wallet, ledger, entitlement, accepted swap, or payout records as part of a settings rollback.

## Release boundaries

This code change does not import production settings, deploy the bot, open Market, enable paid transfers or proactive rewards, or alter production earning. Those actions need their separate release approval and operational verification.
