# FB-028B-3e — Migration compatibility and end-to-end rehearsal

**Status:** implemented on the assigned feature branch; production remains **NO-GO**.  This record separates observed local evidence, implementation conclusions, and prerequisites that still require Linux CI or separately reviewed release-time evidence.

## Historical clean-chain blocker

The repository diagnosis is confirmed by the migration bytes. `20260226183000_add_war_event_log_subscription` creates `WarEventLogSubscription_pkey`; `20260303170000_rename_war_tables` renames the table to `CurrentWar` without renaming that constraint; `20260305010000_currentwar_clantag_pk` attempts to drop `CurrentWar_pkey`.

The correction is a guarded historical-prefix procedure in `scripts/migration_compatibility.py`. On an empty destination it stages an exact copy of the unchanged migration files through the rename migration and runs retained Prisma `migrate deploy`, creating genuine `_prisma_migrations` history. It then requires exact predecessor/rename/target checksums, ordering, effective schema, `CurrentWar` columns, and primary-key catalog state before the narrow constraint repair. If the target migration is already recorded, it verifies the target constraint and is a no-op. Any ambiguous or unexpected state fails closed. Historical migration files are not edited, so their Prisma checksums remain unchanged.

The supported clean-database procedure is: initialize an isolated PostgreSQL database on the private integration network, mount the authenticated candidate runtime into its pinned image, run the guarded historical-prefix deployment, apply the compatibility preflight, then complete `prisma migrate deploy` from the retained candidate runtime. Repeated deployment re-inspects the complete history and is a no-op. This procedure does not repair arbitrary drift, failed migration history, or non-prefix database state; those require manual reconciliation. A database must never be reset to make this path pass.

## Existing-schema delta

The protected `clashcookies_m1a_baseline` remains unchanged. Representative M1a–M1d access is not available for this correction pass, so no local or synthetic fixture is claimed as representative production evidence. This milestone adds inventory-based admission and migration-state checks; the additional migrations are selected from the actual `prisma/migrations` inventory, including the five named in the handoff, and candidate/incumbent inventory digests are bound into migration-bearing activation authorization.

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
- Focused local correction suite passed after the final schema-contract edits: 69 tests passed with 16 explicit environment/platform skips. The prior 175-test report was the repository-wide Python discovery run; 69/16 is the current focused scope.
- PostgreSQL 18 server tools are installed locally. A disposable Windows subprocess rehearsal did not terminate cleanly and is not counted as passing migration evidence; the temporary cluster was outside the repository. Linux CI now invokes the mandatory real fresh-chain and wrapper migration lifecycle tests on the existing private Docker network; the workstation remains outside that evidence boundary.
- Read-only Windows inspection found PostgreSQL 17 service `postgresql-x64-17` configured for `C:\Program Files\PostgreSQL\17\data` and marked Running, but `C:\Program Files\PostgreSQL\17\bin\pg_isready.exe -h 127.0.0.1 -p 5432 -U postgres` returned `no response`; no representative M1 database was reachable. The repository-local `.tmp-migration-pg` clusters are disposable PostgreSQL 18 rehearsal clusters, not representative M1 evidence. No service, cluster, protected baseline, or production database was modified.

Inferred/implemented:

- The known historical repair is narrow and checksum-preserving.
- Migration authorization is not granted by a mode flag or delivery evidence alone.
- Committed restart remains migration-free, and rollback compatibility is checked against observed database state.

Unverified prerequisites:

- Representative protected-baseline identity and integrity must be independently verified by the operator if access is available; the baseline must not be modified.
- Genuine production authorization issuance, live SSH/VM readiness, installed-wrapper parity, production migration execution, representative M1a access, and owner-approved promotion remain unverified and prohibited in this milestone.
- Exact Linux CI results must cover the complete current migration chain, Docker lifecycle, SSH delivery, attestation, interruption/recovery, and history-retirement rehearsal.

## Safe operator-local representative-schema procedure

The exact owner-local handoff is:

```powershell
$pgBin = 'C:\Program Files\PostgreSQL\17\bin'
$service = Get-CimInstance Win32_Service -Filter "Name='postgresql-x64-17'"
$service | Select-Object Name,State,StartMode,PathName
& "$pgBin\pg_isready.exe" -h 127.0.0.1 -p 5432 -U postgres
```

The last command is the observed blocker (`no response`). The owner must first restore the approved local M1 service/listener using the existing Windows PostgreSQL service and its configured data directory; do not point it at the protected baseline or change that baseline. Once the owner confirms a non-production source database, use the installed PostgreSQL 17 tools to make a disposable clone, never a migration in place:

```powershell
$sourceDb = '<owner-confirmed-local-m1-database>'
$cloneDb = 'clashcookies_m1a_representative_20261129'
$dump = Join-Path $env:TEMP "$cloneDb.dump"
& "$pgBin\pg_dump.exe" --format=custom --no-owner --no-privileges --file $dump --dbname $sourceDb
if ($LASTEXITCODE -ne 0) { throw 'pg_dump failed' }
& "$pgBin\createdb.exe" --dbname postgres $cloneDb
if ($LASTEXITCODE -ne 0) { throw 'createdb failed' }
& "$pgBin\pg_restore.exe" --exit-on-error --no-owner --no-privileges --dbname $cloneDb $dump
if ($LASTEXITCODE -ne 0) { throw 'pg_restore failed' }
```

Record sanitized identity and preservation checks on the clone before migration, then run the guarded candidate chain against the clone only:

```powershell
& "$pgBin\psql.exe" --dbname $cloneDb --command "SELECT current_database(), current_schema(), version(); SELECT count(*) AS migration_rows FROM \"_prisma_migrations\"; SELECT count(*) AS heatmapref_rows FROM \"HeatMapRef\"; SELECT count(*) AS bucket_target_rows FROM \"HeatMapRefBucketTarget\";"
```

Capture the ordered `HeatMapRef` rows (`weightMinInclusive`, `weightMaxInclusive`, and all nine count columns) before and after the migration, and verify `HeatMapRefBucketTarget` contains the deterministic nine-bucket cross join, including zero counts. Also compare representative application row counts and primary/foreign-key/index catalogs. If the source database cannot be restored or cloned, the exact remaining operator action is to provide that owner-approved local dump/clone; the milestone remains pre-merge and production remains NO-GO. Never access live production or mutate the protected baseline.
