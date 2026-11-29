# FB-028B-3e — Migration compatibility and end-to-end rehearsal

**Status:** implemented on the assigned feature branch; production remains **NO-GO**.  This record separates observed local evidence, implementation conclusions, and prerequisites that still require Linux CI or separately reviewed release-time evidence.

## Historical clean-chain blocker

The repository diagnosis is confirmed by the migration bytes. `20260226183000_add_war_event_log_subscription` creates `WarEventLogSubscription_pkey`; `20260303170000_rename_war_tables` renames the table to `CurrentWar` without renaming that constraint; `20260305010000_currentwar_clantag_pk` attempts to drop `CurrentWar_pkey`.

The correction is a guarded historical-prefix procedure in `scripts/migration_compatibility.py`. On an empty destination it stages an exact copy of the unchanged migration files through the rename migration and runs retained Prisma `migrate deploy`, creating genuine `_prisma_migrations` history. It then requires exact predecessor/rename/target checksums, ordering, effective schema, `CurrentWar` columns, and primary-key catalog state before the narrow constraint repair. If the target migration is already recorded, it verifies the target constraint and is a no-op. Any ambiguous or unexpected state fails closed. Historical migration files are not edited, so their Prisma checksums remain unchanged.

The supported clean-database procedure is: initialize an isolated PostgreSQL database on the private integration network, mount the authenticated candidate runtime into its pinned image, run the guarded historical-prefix deployment, apply the compatibility preflight, then complete `prisma migrate deploy` from the retained candidate runtime. Repeated deployment re-inspects the complete history and is a no-op. This procedure does not repair arbitrary drift, failed migration history, or non-prefix database state; those require manual reconciliation. A database must never be reset to make this path pass.

## Historical migration provenance

The disposable clone's stored successful checksums are:

| Migration | Stored successful checksum | Authenticated current bytes | Provenance result |
| --- | --- | --- | --- |
| `20260508110000_add_raid_intel_layout_marks` | `269a22b47ed9eee2c9c214217ec31190c6af3d82b9a914946fa2fa9a7f3344cd` | `269a22b47ed9eee2c9c214217ec31190c6af3d82b9a914946fa2fa9a7f3344cd` | Restored under explicit owner authorization; exact bytes reconstructed from the observed catalog |
| `20260618120000_add_cwl_event_instances` | `55e55315cd7825d98ae5291d352bbe8320dfc4ff7c7172beb856572600ce6692` | `147ef25e67e46d84c4c799bd9bb0dd544f8fb427c7a02406fac5708ccdad9889` | Exact stored bytes not recovered; schema semantics match the later ownership correction |

For Raid, the visible introduction commit `9b7f49716a88b93100a14c37803c01c9539582ef` hashes to `f180568f95f4bc43c0c688ed921656174651e6cf35eb0f31c58da75b970e26fe`. Reconstructing the historical file from the actual catalog index names produces the authorized stored checksum exactly. The restored file differs from that original Git revision only in the three generated index names: `RaidIntelLayoutMark_scope_key`, `RaidIntelLayoutMark_scope_idx`, and `RaidIntelLayoutMark_defender_idx` replace the longer `RaidIntelDistrictLayoutMark_*` names. The old names avoid PostgreSQL's 63-byte identifier truncation collision. The first visible-byte attempt is retained as rolled back with error `42P07` because the generated names collide after truncation; the short-name variant then completed successfully. The original Git revision and the three-name reconstruction are retained in this diagnostic; no database history was changed.

For CWL, the introduction commit `2c8c6020dde911254e52c6bb911cc3ee2a37bcf5` hashes to `8c97117f27421c6deaa4c84facf58941cb1d218637817b5a288de48bda4b7098`, while the ownership correction commit `bfee0df336dc96a97c4a7e52767cf23346de9e5f` hashes to `147ef25e67e46d84c4c799bd9bb0dd544f8fb427c7a02406fac5708ccdad9889`. Neither LF nor CRLF form matches `55e55315...`; no exact retained Git/worktree/artifact bytes were found. A bounded offline set of 104 candidates covered both revisions, LF/CRLF/trailing-newline variants, repeated full/bounds-only CTE scope repairs, four deterministic window-order corrections, and presence/absence of the partial unique index; none matched. The visible correction changes the legacy `CwlEventClan` backfill from unconditional `isCurrent = true` to deterministic `ROW_NUMBER()` ownership and adds the partial unique index `CwlEventClan_current_clan_key`. The clone has that index, 177 current rows, 174 historical rows, 177 distinct clan tags, zero duplicate current clan tags, and a maximum of six event rows per clan. The failed visible-byte attempt is retained as rolled back with error `42P01` because `legacy_event_bounds` was referenced outside the CTE statement that defined it; the successful stored variant has the corrected resulting semantics, but its exact bytes remain unproven.

These findings establish exact provenance for Raid and semantic compatibility for CWL, but they do not authorize a checksum override. Remediation options are: (1) recover and owner-attest the exact CWL migration artifact, then bind that artifact explicitly; (2) obtain a separate owner decision that the stored CWL checksum is a trusted historical variant and record its exact bytes before admission; or (3) keep strict admission blocked and treat the existing schema as manually reconciled. Any option that changes authorization, historical inventory, or database history requires separate owner approval. The Raid source file was restored under the explicit exception above; no migration history or source data was modified.

## Existing-schema delta

The protected `clashcookies_m1a_baseline` and the verified `clashcookies_m1b_validation` were inspected read-only through the documented isolated listener. Both reported PostgreSQL 17.12, role `m1a_migration_admin`, server `127.0.0.1:55433`, and database owner `m1a_migration_admin`. The authorized destination was absent before creation; only `clashcookies_m1_validation_disposable_20261129` was created, using M1b as the source. The November 13 fallback dump was discovered and fingerprinted but was not restored because M1b was available.

On the disposable clone, the actual five outstanding migrations were applied:

```text
20261121120000_add_heatmapref_bucket_targets
20261123120000_add_fwa_war_members_observations
20261123130000_add_fwa_war_members_observation_evidence
20261124030000_add_native_heatmap_reference_publication
20261124120000_add_fwa_accountability_notifications
```

The repeated real Prisma deployment reported `185 migrations found` and `No pending migrations to apply`. The 126 pre-existing application tables had zero row-count mismatches between M1b and the clone, and the `HeatMapRef` content fingerprint remained `6e6e030a66c22542afa5fa92773f9546` on both. The new catalog contains all 12 expected tables. `HeatMapRefBucketTarget` contains 126/126 expected rows, zero parity mismatches, and 15 explicit zero-count rows; the expected constraints and indexes are present.

The authenticated historical guard accepts only checksum variants computed from the authenticated retained migration bytes, including their LF/CRLF forms; it never reads an arbitrary working-directory path. Raid now matches the retained successful checksum; the clone's CWL checksum remains outside the authenticated inventory. The raw Prisma delta rehearsal therefore remains distinct from strict operational admission. Migration-bearing activation remains **NO-GO** until the CWL bytes and owner-approved historical provenance decision are complete; no broad checksum allowlist was added.

## Activation and recovery contract

Migration-bearing activation is admitted only after exact retained candidate preparation, incumbent/candidate migration inventory comparison, schema/runtime compatibility evidence, and database-destination/server/schema identity binding. Delivery authority remains separate from activation authority. Durable migration intent is recorded before incumbent disruption. The incumbent is then stopped and singleton ownership is revalidated; the retained candidate's Prisma CLI and dependencies execute in a bounded container on the effective private network. Actual database history is inspected before and after the operation, and the observed outcome is recorded before candidate startup.

Recovery re-inspects the actual Prisma migration history, including a process-level resume at incumbent-stop-observed or migration-observed. A fully applied candidate migration is recorded as already applied and is not repeated. An exact incumbent-prefix state may be retried. Partial, conflicting, checksum-mismatched, or destination/server/schema-changed state fails closed. Restart of a committed release never enters the migration phase, but it revalidates the committed database state. Operational rollback checks the actual database inventory and effective identity against the exact rollback target; application rollback does not imply database rollback.

## Activation-history retirement

The active activation table remains bounded at eight. When capacity is reached, only terminal operations whose candidate and rollback references are not active/previous and whose restart/rollback subphases are complete may be compacted into bounded `retired_activation_history`; the evicted records are represented by a bounded digest-chain archive containing authorization, delivery, migration and recovery evidence references. Retired records no longer keep obsolete physical release/prepared-runtime material eligible for cleanup. Unresolved operations, pending reservations, cleanup transactions and pointer identities remain protected. Prepared-runtime and publication cleanup now run through the coordinated garbage-collection API under one activity lock; completed preparation records are removed only after their owned runtime is deleted, including the missing-metadata recovery path. If ownership is ambiguous, admission or cleanup refuses safely.

## Rehearsal coverage and limitations

The existing lifecycle, authorization, delivery, retention, and wrapper integration paths remain the rehearsal surface. The new code covers migration intent/outcome, interruption reconciliation, code-only activation after a migrated incumbent, and exact database-compatible rollback refusal. Real PostgreSQL execution is distinct from Docker lifecycle, genuine SSH delivery, offline attestation, and synthetic signed authorization fixtures. Discord readiness in the existing public lifecycle integration is simulated; no genuine Discord readiness or unattended process-supervision claim is made.

The established `.github/workflows/deploy-prod.yml` invocation still runs `ops/deploy/deploy-prod.sh` without setting `CC_IMMUTABLE_RUNTIME_MODE` or supplying the separately installed adapter path. The immutable adapter is therefore an explicit opt-in boundary, not verified normal production-workflow consumption. This milestone does not change that production invocation, install a wrapper, or claim production migration execution.

## Evidence

Observed locally:

- Branch baseline for this correction pass is `58f4fa4456664ae502de4f78b2be154101401eda`.
- Complete local correction invocation passed: 81 tests run, 18 explicit environment/platform skips. The durable activation integration module reached its local tests and retained the Linux-only coordinator boundary as skipped. `bash -n scripts/prepare-runtime-artifact-integration.sh` and `git diff --check` passed.
- PostgreSQL 18 server tools are installed locally. A disposable Windows subprocess rehearsal did not terminate cleanly and is not counted as passing migration evidence; the temporary cluster was outside the repository. Linux CI now invokes the mandatory real fresh-chain and wrapper migration lifecycle tests on the existing private Docker network; the workstation remains outside that evidence boundary.
- Read-only discovery used the documented M1 identity, not the default PostgreSQL service. `pg_controldata` reported PostgreSQL 17 control data, system identifier `7708686239535779152`, and a shut-down cluster before the authorized start. The isolated listener was started only with `127.0.0.1:55433`; all three inspected databases reported PostgreSQL 17.12 and the authorized role/owner. The approved original dump is present at `C:\Users\tonyk\Backups\ClashCookies\clashcookies-prod-20261113T215300Z.dump`, size 29,660,211 bytes, SHA-256 `6E426AC3A58D8F771CF31978780911E6183E6F8EFFD1ADA9ACE12021C4D34796`; PostgreSQL 17 `pg_restore --list` read 841 archive entries successfully. No default service, port 5432, production database, or protected baseline was accessed or modified.
- The M1b source had 180 completed migration rows before cloning. The disposable clone had 185 after the five actual outstanding migrations. Existing application-data row counts matched across all 126 pre-existing tables, with zero mismatches. This is row-count preservation only, not a full application-data fingerprint; no pre-migration canonical full-row fingerprint was available in the retained evidence. The source `HeatMapRef` fingerprint remained equal to the clone after migration. The source database was not used as a migration destination.

Inferred/implemented:

- The known historical repair is narrow and checksum-preserving.
- Migration authorization is not granted by a mode flag or delivery evidence alone.
- Committed restart remains migration-free, and rollback compatibility is checked against observed database state.

Unverified prerequisites:

- The representative clone’s strict historical guard remains blocked by the two named content mismatches; no migration-history repair or source mutation was attempted.
- Genuine production authorization issuance, live SSH/VM readiness, installed-wrapper parity, production migration execution, and owner-approved promotion remain unverified and prohibited in this milestone.
- Exact Linux CI results must cover the complete current migration chain, real PostgreSQL historical failure/idempotence, Docker lifecycle, SSH delivery, attestation, lock-held migrator interruption/reconciliation, and history-retirement rehearsal.

## Owner authorization and observed representative validation

The owner authorization for this pass explicitly covered starting the isolated PostgreSQL 17.12 cluster at `127.0.0.1:55433` from `%LOCALAPPDATA%\ClashCookies\M1a-pg17-test\data`, using role `m1a_migration_admin`, read-only identity/integrity checks, cloning verified M1b, and creating only `clashcookies_m1_validation_disposable_20261129`. It did not authorize production, the default service/port 5432, in-place migration, credential disclosure, or protected-baseline mutation. The cluster will be stopped after publication verification.

Non-mutating discovery and the required identity check are:

```powershell
$pgBin = 'C:\Program Files\PostgreSQL\17\bin'
$pgData = Join-Path $env:LOCALAPPDATA 'ClashCookies\M1a-pg17-test\data'
$m1Host = '127.0.0.1'
$m1Port = 55433
$m1Role = 'm1a_migration_admin'
$m1Database = 'clashcookies_m1a_baseline'
& "$pgBin\pg_ctl.exe" status -D $pgData
& "$pgBin\pg_isready.exe" -h $m1Host -p $m1Port -U $m1Role -d $m1Database
$backup = 'C:\Users\tonyk\Backups\ClashCookies\clashcookies-prod-20261113T215300Z.dump'
Get-FileHash -LiteralPath $backup -Algorithm SHA256
& "$pgBin\pg_restore.exe" --list $backup
```

The authorized start used the isolated data directory and exact port:

```powershell
& "$pgBin\pg_ctl.exe" -D $pgData -o "-h $m1Host -p $m1Port" -w start
```

The observed clone used the fully qualified PostgreSQL 17 tools and explicit host/port/role. M1b was preferred because its identity and integrity checks passed; the approved dump was not restored:

```powershell
$cloneDb = 'clashcookies_m1_validation_disposable_20261129'
$dump = Join-Path $env:TEMP "$cloneDb.dump"
& "$pgBin\pg_dump.exe" --host $m1Host --port $m1Port --username $m1Role --format=custom --no-owner --no-privileges --file $dump --dbname '<owner-approved-m1b-or-baseline-source>'
if ($LASTEXITCODE -ne 0) { throw 'pg_dump failed' }
& "$pgBin\createdb.exe" --host $m1Host --port $m1Port --username $m1Role --dbname postgres $cloneDb
if ($LASTEXITCODE -ne 0) { throw 'createdb failed' }
& "$pgBin\pg_restore.exe" --host $m1Host --port $m1Port --username $m1Role --exit-on-error --no-owner --no-privileges --single-transaction --dbname $cloneDb $dump
if ($LASTEXITCODE -ne 0) { throw 'pg_restore failed' }
```

Record sanitized identity, migration fingerprints, and the documented five-delta checks on the clone before migration. Do not query `HeatMapRefBucketTarget` before confirming that the source schema contains that table; its absence in the preserved pre-target schema is expected. The actual five-delta Prisma deployment and repeat no-op were run against the disposable clone only. The final guard refusal for the two historical content mismatches is recorded above:

```powershell
& "$pgBin\psql.exe" --host $m1Host --port $m1Port --username $m1Role --dbname $cloneDb --command "SELECT current_database(), current_schema(), version(); SELECT count(*) AS migration_rows FROM \"_prisma_migrations\"; SELECT to_regclass('public.\"HeatMapRef\"') AS heatmapref_table, to_regclass('public.\"HeatMapRefBucketTarget\"') AS bucket_target_table;"
```

Capture the ordered `HeatMapRef` rows (`weightMinInclusive`, `weightMaxInclusive`, and all nine count columns) before and after the migration, and verify `HeatMapRefBucketTarget` contains the deterministic nine-bucket cross join, including zero counts. Also compare representative application row counts and primary/foreign-key/index catalogs. If the source database cannot be restored or cloned, the exact remaining operator action is to provide that owner-approved local dump/clone; the milestone remains pre-merge and production remains NO-GO. Never access live production or mutate the protected baseline.
