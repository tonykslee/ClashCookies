# FB-028B-3e — Migration compatibility and end-to-end rehearsal

**Status:** implemented on the assigned feature branch; production remains **NO-GO**.  This record separates observed local evidence, implementation conclusions, and prerequisites that still require Linux CI or separately reviewed release-time evidence.

## Historical clean-chain blocker

The repository diagnosis is confirmed by the migration bytes. `20260226183000_add_war_event_log_subscription` creates `WarEventLogSubscription_pkey`; `20260303170000_rename_war_tables` renames the table to `CurrentWar` without renaming that constraint; `20260305010000_currentwar_clantag_pk` attempts to drop `CurrentWar_pkey`.

The correction is a preflight-only compatibility action in `scripts/migration_compatibility.py`. It requires the exact completed predecessor and rename records, the exact `CurrentWar` table shape, exactly one attached old primary key, and no target constraint. It renames only that constraint, then invokes the unchanged retained Prisma migration chain. If the target migration is already recorded, it verifies the target constraint and is a no-op. Any ambiguous or unexpected state fails closed. Historical migration files are not edited, so their Prisma checksums remain unchanged.

The supported clean-database procedure is: initialize an isolated PostgreSQL database, run the retained Prisma migration tooling through the wrapper's compatibility preflight, then run `prisma migrate deploy` from the retained candidate runtime. This procedure does not repair arbitrary drift, failed migration history, or non-prefix database state; those require manual reconciliation. A database must never be reset to make this path pass.

## Existing-schema delta

The protected `clashcookies_m1a_baseline` remains unchanged. The prior M1a–M1d evidence remains the representative baseline; this milestone adds inventory-based admission and migration-state checks rather than reclassifying a synthetic fixture as representative production evidence. The additional migrations are selected from the actual `prisma/migrations` inventory, including the five named in the handoff, and candidate/ incumbent inventory digests are bound into migration-bearing activation authorization.

The expected HeatMapRef backfill remains owned by its historical migration: it uses a deterministic cross join and preserves zero counts. No migration file was rewritten. Fresh representative PostgreSQL execution and the complete current chain are intended for the Linux/Docker integration group; workstation Docker is unavailable here.

## Activation and recovery contract

Migration-bearing activation is admitted only after exact retained candidate preparation, incumbent/candidate migration inventory comparison, and database-destination identity binding. Delivery authority remains separate from activation authority. Durable migration intent is recorded after incumbent stop observation and before any database mutation. The retained candidate's Prisma CLI and dependencies execute in a bounded operation; the observed outcome is recorded before candidate startup.

Recovery re-inspects the actual Prisma migration history. A fully applied candidate migration is recorded as already applied and is not repeated. An exact incumbent-prefix state may be retried. Partial, conflicting, checksum-mismatched, or destination-changed state fails closed. Restart of a committed release never enters the migration phase. Operational rollback checks the actual database inventory against the exact rollback target; application rollback does not imply database rollback.

## Activation-history retirement

The active activation table remains bounded at eight. When capacity is reached, only terminal operations whose candidate and rollback references are not active/previous and whose restart/rollback subphases are complete may be compacted into bounded `retired_activation_history`. The complete operation record is retained there, including consumed authorization, delivery, migration and recovery evidence; unresolved operations, pending reservations, cleanup transactions, and pointer identities remain protected. If bounded history is full or ownership is ambiguous, admission refuses safely.

## Rehearsal coverage and limitations

The existing lifecycle, authorization, delivery, retention, and wrapper integration paths remain the rehearsal surface. The new code covers migration intent/outcome, interruption reconciliation, code-only activation after a migrated incumbent, and exact database-compatible rollback refusal. Real PostgreSQL execution is distinct from Docker lifecycle, genuine SSH delivery, offline attestation, and synthetic signed authorization fixtures. Discord readiness in the existing public lifecycle integration is simulated; no genuine Discord readiness or unattended process-supervision claim is made.

The established `.github/workflows/deploy-prod.yml` invocation still runs `ops/deploy/deploy-prod.sh` without setting `CC_IMMUTABLE_RUNTIME_MODE` or supplying the separately installed adapter path. The immutable adapter is therefore an explicit opt-in boundary, not verified normal production-workflow consumption. This milestone does not change that production invocation, install a wrapper, or claim production migration execution.

## Evidence

Observed locally:

- Branch baseline is `1948179540fad42a750d4e3db3dee8ed41dff588`; the protected working tree was initially clean.
- Existing Python lifecycle, retention, activation, and wrapper regressions passed before this document was finalized; focused rerun is required after the final schema-contract edits.
- PostgreSQL 18 server tools are installed locally. A disposable Windows subprocess rehearsal did not terminate cleanly and is not counted as passing migration evidence; the temporary cluster was outside the repository. Linux CI remains the production-relevant PostgreSQL/Docker rehearsal boundary.
- The protected `127.0.0.1:55433` M1a endpoint was not listening during this run, so its identity and integrity were not reverified and no substitute database is called representative.

Inferred/implemented:

- The known historical repair is narrow and checksum-preserving.
- Migration authorization is not granted by a mode flag or delivery evidence alone.
- Committed restart remains migration-free, and rollback compatibility is checked against observed database state.

Unverified prerequisites:

- Representative protected-baseline identity and integrity must be independently verified by the operator if access is available; the baseline must not be modified.
- Genuine production authorization issuance, live SSH/VM readiness, installed-wrapper parity, production migration execution, and owner-approved promotion remain unverified and prohibited in this milestone.
- Exact Linux CI results must cover the complete current migration chain, Docker lifecycle, SSH delivery, attestation, interruption/recovery, and history-retirement rehearsal.
