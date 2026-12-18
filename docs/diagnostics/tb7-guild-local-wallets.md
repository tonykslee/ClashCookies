# TB7 guild-local Dusk wallets

## Scope and status

This document describes the TB7 implementation slice proposed from fresh `origin/dev` at `a2164cf79573f582421938d527030b7a634ddd99`, amended in draft PR #2467 at `d4a4d6bd46e2d4bbedadfbf585c7cac2c870833b`. It has not been merged, deployed, migrated, or applied to production. Rewards remain unwired and wallet mutation remains behind `DUSK_WALLET_MUTATIONS_ENABLED`, which defaults off.

The approved production inventory established zero legacy rows in the seven Dusk accounting tables; that evidence is recorded on #2287 and in DB-C. The migration still repeats an empty-table guard because any restore or state change after the inventory must fail closed.

## Data and runtime boundary

- `DuskIdentity` gives each Discord principal an opaque random UUID. `DuskIdentityBinding` is the only active Discord-ID mapping. It is not part of immutable facts.
- `DuskWallet` uses a UUID key and required `(guildId, identityId)`. One principal can therefore hold a distinct balance in each guild. A no-binding self read returns zero without creating identity or wallet rows.
- Entries, claims, and reversal requests use wallet UUID plus guild. Composite foreign keys require claim and reversal relationships to match the exact wallet as well as the guild; resolution links are wallet- and guild-bound too. Multi-beneficiary identity must match the wallet identity.
- Source-event identity and reward-policy versions stay global. Each source event has exactly one `responsibleGuildId`; a reused event attributed to another guild is rejected. Policy definitions remain globally versioned.
- Actor and beneficiary references in immutable accounting facts use opaque identity UUIDs. Arbitrary attribution JSON and direct Discord-ID columns are removed. Source/idempotency/reason strings reject Discord IDs, mentions, game tags, and email addresses. The current admin permission checks, two-step confirmation, reason capture, audit display and reversal workflow remain; rendered actor references are opaque.
- Game-account unlink only removes the game association. It does not delete/rotate the Discord principal identity or wallet, change a balance, or transfer value. A new verified owner has their own principal identity and future activity.
- The migration retains all six existing UPDATE/DELETE immutable triggers and their functions, enabled on the same tables. It adds an immutable trigger to the erasure projection. No real erasure command, journal client, reward source, spend/redemption, payout, or role grant is activated here.
- `MirrorSyncService` continues excluding all Dusk tables.

## Migration behavior and rollback limits

`20261218210000_tb7_guild_local_wallets` is one transaction. It takes an `ACCESS EXCLUSIVE` lock on all seven legacy Dusk accounting tables before checking emptiness. In-flight writes finish before the locks are granted and are included in the check; later writers wait until the transaction ends. Any row causes refusal before destructive DDL. It has no backfill or legacy converter. An unexpected nonempty pre-migration restore must abort for owner review.

Before the first TB7 ledger write, recovery may use the verified empty-state backup or a reviewed forward schema repair. After any TB7 ledger write, the old application/schema is not a safe binary rollback: keep the new schema and use a reviewed forward repair. Restoring an older copy can lose newer accounting facts. Accepted recovery remains a maximum 24-hour non-monetary progression loss only after a successful daily backup; a missed backup does not extend that window. Purchased or redeemable value is outside that acceptance and needs a separate recovery design before activation.

## Evidence and rehearsal gates

Draft verification runs through `scripts/verify-postgres-suites.sh` (63 seconds), including TB1's 19-entry indexed migration inventory and append-only scenario, then applies the exact existing Dusk foundation migration (SHA-256 `b887c82411d26b5dc2802a954e973f26ce1ce87691f23c70a63c3c811564f633`) followed by TB7 SQL on a fresh, guarded, disposable PostgreSQL 18 cluster. TB7 verifies two guild wallets for one opaque identity, global policy and source-event behavior, guild- and wallet-bound claim, reversal-entry, request and resolution relationships, valid inserts, all six original immutable triggers' UPDATE and DELETE rejection, nonempty refusal, a late-DDL failure with transactional rollback, and an in-flight concurrent insert that is observed after the lock and causes refusal. The inventory checker still rejects any unexpected or changed migration. Five Dusk command, admin, interaction-privacy, ledger-service and reconciliation test files pass 77/77; tests verify that a guild-B correction sharing a global source reference cannot expose guild-A claims or identity references through administrator audit or reconciliation preview. The TypeScript build passes. This is not a restored production-schema rehearsal and is not evidence of production deployment.

Before merge/release, rehearse on a fresh verified restore of the existing production schema at PostgreSQL 17.12, not `prisma db push`. Keep the historical blank-chain `CurrentWar` migration blocker (#2216) distinct from an existing-schema migration test. Compare migration history, the six trigger definitions and enabled state, all surviving/replaced checks and indexes, command privacy/admin behavior, cross-guild rejection, and pre-migration nonempty fail-closed behavior. Rehearse synthetic authenticated erasure-journal replay twice on a post-migration backup and verify the app cannot start before successful replay. No real production restore was used for this PR.

### Separate future gates

- **Real erasure activation:** separately approve verification semantics and link-data scope; name the journal custodian; independently test authenticated journal recovery, sequence validation, key custody/rotation/retention, idempotent replay and fail-closed monitoring. The schema projection alone does not perform erasure.
- **Production rollout:** separately authorize a verified recent backup, completed restored-copy rehearsal, reviewed change window and forward-repair plan. This PR authorizes no production access, migration, deployment, reward activation, merge, or erasure activation.
