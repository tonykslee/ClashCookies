# FB-028B-3e — Migration compatibility and end-to-end rehearsal

**Status:** implemented on the assigned feature branch; production remains **NO-GO**.  This record separates observed local evidence, implementation conclusions, and prerequisites that still require Linux CI or separately reviewed release-time evidence.

## Historical clean-chain blocker

The repository diagnosis is confirmed by the migration bytes. `20260226183000_add_war_event_log_subscription` creates `WarEventLogSubscription_pkey`; `20260303170000_rename_war_tables` renames the table to `CurrentWar` without renaming that constraint; `20260305010000_currentwar_clantag_pk` attempts to drop `CurrentWar_pkey`.

The correction is a guarded historical-prefix procedure in `scripts/migration_compatibility.py`. On an empty destination it stages an exact copy of the unchanged migration files through the rename migration and runs retained Prisma `migrate deploy`, creating genuine `_prisma_migrations` history. It then requires exact predecessor/rename/target checksums, ordering, effective schema, `CurrentWar` columns, and primary-key catalog state before the narrow constraint repair. If the target migration is already recorded, it verifies the target constraint and is a no-op. Any ambiguous or unexpected state fails closed. Historical migration files are not edited, so their Prisma checksums remain unchanged.

The supported clean-database procedure is: initialize an isolated PostgreSQL database on the private integration network, mount the authenticated candidate runtime into its pinned image, run the guarded historical-prefix deployment, apply the compatibility preflight, then complete `prisma migrate deploy` from the retained candidate runtime. Repeated deployment re-inspects the complete history and is a no-op. This procedure does not repair arbitrary drift, failed migration history, or non-prefix database state; those require manual reconciliation. A database must never be reset to make this path pass.

## Existing-schema delta

The protected `clashcookies_m1a_baseline` remains unchanged. The prior M1a–M1d evidence remains the representative baseline; this milestone adds inventory-based admission and migration-state checks rather than reclassifying a synthetic fixture as representative production evidence. The additional migrations are selected from the actual `prisma/migrations` inventory, including the five named in the handoff, and candidate/ incumbent inventory digests are bound into migration-bearing activation authorization.

The expected HeatMapRef backfill remains owned by its historical migration: it uses a deterministic cross join and preserves zero counts. No migration file was rewritten. Fresh representative PostgreSQL execution and the complete current chain are intended for the Linux/Docker integration group; workstation Docker is unavailable here.

## Activation and recovery contract

Migration-bearing activation is admitted only after exact retained candidate preparation, incumbent/candidate migration inventory comparison, schema/runtime compatibility evidence, and database-destination/server/schema identity binding. Delivery authority remains separate from activation authority. Durable migration intent is recorded before incumbent disruption. The incumbent is then stopped and singleton ownership is revalidated; the retained candidate's Prisma CLI and dependencies execute in a bounded container on the effective private network. Actual database history is inspected before and after the operation, and the observed outcome is recorded before candidate startup.

Recovery re-inspects the actual Prisma migration history, including a process-level resume at incumbent-stop-observed or migration-observed. A fully applied candidate migration is recorded as already applied and is not repeated. An exact incumbent-prefix state may be retried. Partial, conflicting, checksum-mismatched, or destination/server/schema-changed state fails closed. Restart of a committed release never enters the migration phase, but it revalidates the committed database state. Operational rollback checks the actual database inventory and effective identity against the exact rollback target; application rollback does not imply database rollback.

## Activation-history retirement

The active activation table remains bounded at eight. When capacity is reached, only terminal operations whose candidate and rollback references are not active/previous and whose restart/rollback subphases are complete may be compacted into bounded `retired_activation_history`. The complete operation record is retained there, including consumed authorization, delivery, migration and recovery evidence, but retired records no longer keep obsolete physical release/prepared-runtime material eligible for cleanup. Unresolved operations, pending reservations, cleanup transactions and pointer identities remain protected. Prepared-runtime cleanup has its own durable transaction markers and safe retry path. If ownership is ambiguous, admission or cleanup refuses safely.

## Rehearsal coverage and limitations

The existing lifecycle, authorization, delivery, retention, and wrapper integration paths remain the rehearsal surface. The new code covers migration intent/outcome, interruption reconciliation, code-only activation after a migrated incumbent, and exact database-compatible rollback refusal. Real PostgreSQL execution is distinct from Docker lifecycle, genuine SSH delivery, offline attestation, and synthetic signed authorization fixtures. Discord readiness in the existing public lifecycle integration is simulated; no genuine Discord readiness or unattended process-supervision claim is made.

The established `.github/workflows/deploy-prod.yml` invocation still runs `ops/deploy/deploy-prod.sh` without setting `CC_IMMUTABLE_RUNTIME_MODE` or supplying the separately installed adapter path. The immutable adapter is therefore an explicit opt-in boundary, not verified normal production-workflow consumption. This milestone does not change that production invocation, install a wrapper, or claim production migration execution.

## Evidence

Observed locally:

- Branch baseline is `1948179540fad42a750d4e3db3dee8ed41dff588`; the protected working tree was initially clean.
- Existing Python lifecycle, retention, activation, and wrapper regressions passed before this document was finalized; focused rerun is required after the final schema-contract edits.
- PostgreSQL 18 server tools are installed locally. A disposable Windows subprocess rehearsal did not terminate cleanly and is not counted as passing migration evidence; the temporary cluster was outside the repository. Linux CI now invokes the mandatory real fresh-chain and wrapper migration lifecycle tests on the existing private Docker network; the workstation remains outside that evidence boundary.
- The protected `127.0.0.1:55433` M1a endpoint was not listening during this run, so its identity and integrity were not reverified and no substitute database is called representative.

Inferred/implemented:

- The known historical repair is narrow and checksum-preserving.
- Migration authorization is not granted by a mode flag or delivery evidence alone.
- Committed restart remains migration-free, and rollback compatibility is checked against observed database state.

Unverified prerequisites:

- Representative protected-baseline identity and integrity must be independently verified by the operator if access is available; the baseline must not be modified.
- Genuine production authorization issuance, live SSH/VM readiness, installed-wrapper parity, production migration execution, representative M1a access, and owner-approved promotion remain unverified and prohibited in this milestone.
- Exact Linux CI results must cover the complete current migration chain, Docker lifecycle, SSH delivery, attestation, interruption/recovery, and history-retirement rehearsal.

## Safe operator-local representative-schema procedure

If the protected M1a endpoint becomes available, do not modify it. First record its database/server/schema identity and run the existing read-only baseline/integrity tooling against the protected endpoint. Then create a separate disposable PostgreSQL database on the private validation network, restore only the owner-approved representative backup/clone through the existing restore tooling, and record the new destination identity before any migration. Run the five-migration delta and full retained candidate chain with the guarded procedure above; compare row counts and the HeatMapRef bucket-target rows, including zero-count buckets, before and after. Destroy only the disposable clone after collecting sanitized migration/history/schema evidence. If no owner-approved backup or clone source is available, stop and report that exact blocker; never substitute the synthetic fixture or access live production.
