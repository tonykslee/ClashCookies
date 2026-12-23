# Fresh PostgreSQL bootstrap (#2216)

Status: bootstrap and forward repair implemented; **not deployed**. A fresh database initializes from the
committed chain, which now ends with `20261223010000_repair_missing_schema_objects_2216`, and its drift from
`prisma/schema.prisma` is exactly the reviewed classification
(`tests/fixtures/fresh-bootstrap-drift-classification.json`). That is **classified-drift validation**, reported as
"PASSED; NOT FULLY RESOLVED": eight statements stay deferred to a production decision and are **not** accepted, so
schema acceptance is not fully resolved. The deferred objects are never dropped or narrowed by this work. No earlier migration file or checksum changed. Applying the repair to any
existing database needs the owner's separate approval; production was never accessed.

## What the bootstrap does

`scripts/fresh_bootstrap.py` replays the committed chain with Prisma and runs one guarded step outside the
migration file at three boundaries:

| Boundary | Failure without the step | Step |
| --- | --- | --- |
| `20260305010000_currentwar_clantag_pk` | 42704, constraint missing | the existing `compatibility_sql()` renames the old `CurrentWar` primary key |
| `20260305033000_warattacks_pk_and_indexes` | 42P16, second primary key | rename `WarHistoryAttack_pkey` to `WarAttacks_pkey`, which the migration then drops |
| `20260618120000_add_cwl_event_instances` | 42P01, `legacy_event_bounds` | a temporary view of that name built from the file's own CTE text, removed afterwards |

It requires a loopback server started with `cluster_name=cc-disposable-<32 hex>`, a matching
`CC_BOOTSTRAP_SERVER_ID`, and an empty database commented `clashcookies:disposable-test-database`.
These checks stop accidents. They are not a defense against someone who controls the server.
It is not resumable: after a failure, discard the database.

## Verification

`scripts/verify_fresh_bootstrap.py` (workflow `fresh-bootstrap-diagnostic.yml`, PostgreSQL 17 and 18) covers:

- refusals that leave the database unchanged;
- execution: the PostgreSQL statement log contains each committed file once, in order, with a negative control
  showing that a `migrate resolve` history row does not pass;
- history checksums, repeat no-op, identical catalogs across two runs;
- a refused step and a failed migration at each boundary, with nothing recorded as applied that did not run.
  Prisma keeps an unfinished row with zero applied steps for a failed file, which is accurate;
- a populated pre-CWL fixture, comparing row data and event ownership with a hand-written expectation and with
  an independent copy of the CWL SQL that uses no view.

The mechanics result and the acceptance result are separate. Acceptance fails on a missing object, on any drift
statement the manifest does not list, and on a manifest entry that no longer drifts (so the manifest shrinks as
drift is repaired). The workflow runs PostgreSQL 17 and 18 with `--require-acceptance`; making it a required
check is a repository setting for the owner.

## Drift classification (PostgreSQL 17 and 18, identical)

`prisma migrate diff` from the migrated database to `schema.prisma` originally reported 103 statements.
Seven were genuinely missing objects; they are repaired. The other 96 are classified by statement:

| Class | Count | Meaning and evidence |
| --- | --- | --- |
| genuine missing schema (repaired) | 7 | `ClanNotifyConfig` table plus its two indexes (used by `WarEventLogService`; no migration ever created it, #2216 comment of Dec 18); `HomeAwaySyncAlertDelivery_alertScheduleId_fkey`; three ledger indexes |
| intentional SQL-only | 9 | Dusk ledger and heat-map composite foreign keys that exist only in SQL (`20261218210000_tb7_guild_local_wallets`, `20261124030000_...`) and enforce same-guild/wallet integrity Prisma cannot express. Dropping them would weaken integrity; schema.prisma declares the composite relation under another name (see the renames) |
| historical discrepancy | 79 | 44 index and 15 foreign-key names that differ from Prisma's generated names (truncation, table renames: `WarHistoryAttack_*` on `WarAttacks`, `WarEventLogSubscription_*` on `CurrentWar`), 20 statements dropping 23 column defaults (one also renames `WarClanHistory_pkey`) where the database keeps `CURRENT_TIMESTAMP` or `'{}'` defaults and Prisma supplies values itself. Behavior is unchanged; renaming or dropping defaults would be metadata changes for no consumer benefit |
| production decision (deferred) | 8 | `NativeHeatMapReferenceLineage.generationId` is `text`, schema says `VARCHAR(128)` (3 statements: drop key and foreign key, alter type, re-add); five indexes the database has and `schema.prisma` does not (a sixth, `ReleaseNoteDraft_status_updatedAt_idx`, arrived with dev batch #2618-#2627; the manifest check caught it and it is resolved by declaring `@@index([status, updatedAt])` in `schema.prisma`, with no migration), including unique `WarClanHistory_clanTag_warStartTime_key`, `WarEventLogSubscription_guildId_clanTag_key` (on `CurrentWar`) and `WarAttacks_warId_playerTag_attackNumber_key`. These are stricter than the schema. Dropping a unique index or narrowing a column can reject production writes or data, and the repository cannot tell whether production kept them. **Stopped here**: needs G0 evidence and an owner decision |

`prisma migrate diff` does not compare triggers, check constraints or partial indexes; an empty diff would not
prove those either.

## Forward repair (implemented)

`20261223010000_repair_missing_schema_objects_2216` is one transaction of guarded steps and never changes data:

- Each object is created only when absent. If an object of that name exists, its exact definition is compared
  (table columns, types, nullability and defaults; `pg_get_indexdef`; `pg_get_constraintdef`). An existing index must
  also be an index, on the expected table, and valid, ready and live in `pg_index` (an interrupted
  `CREATE INDEX CONCURRENTLY` leaves a correctly described but unusable one). Any difference raises, rolling back the whole migration. `IF NOT EXISTS` is deliberately not used.
- The HomeAway foreign key is added `NOT VALID`, then validated only when no orphaned delivery exists. Otherwise
  the orphans are kept, the key stays `NOT VALID` (enforced for new and changed rows) and a notice is logged.
  Deleting orphans or validating later is a separate owner decision.
- The new unique ledger index cannot fail on duplicates: `DuskLedgerReversalResolution.resolutionEntryId` is already
  unique on its own.
- Index builds and the foreign key briefly block writes to their tables. Table sizes in production are unknown.

Evidence (`verify_fresh_bootstrap.py`, 112 mechanics checks on PostgreSQL 17.12 and 18.1, plus `tests.test_fresh_bootstrap`):
retained synthetic rows in the four affected tables survive `prisma migrate deploy` of the repair unchanged; a repeat run
and a direct re-run of the SQL change nothing; a database that already has identical objects is left byte-for-byte
the same (same oids); orphans are kept with the key `NOT VALID` and a new orphan is still refused; and nine negative
controls (different columns; same-named index with another definition, on another table, or taken by a table; an
invalid index left by a real failed concurrent build; an index not ready or not live, both synthetic catalog edits because PostgreSQL does not leave such
states reachable from SQL here; a foreign key with another rule; the same key under another name) plus the missing-objects control without the repair fail for the stated reason and roll back completely.

## Production's legacy `ClanNotifyConfig` (implemented, not deployed)

The first production activation of the repair (`412155e8`, 2026-12-23) failed with P0001 and rolled back completely:
production's `ClanNotifyConfig` was created outside the chain with `timestamptz NOT NULL DEFAULT now()` for both
timestamps. The receiver had already stopped the incumbent, so the refusal was an outage until the approved rollback.

`20261223005000_normalize_legacy_clan_notify_config_timestamps` sorts before the repair, whose file is unchanged:

- It converts only that exact shape, does nothing when the table is absent or already as declared, and raises for
  anything else. The UNIQUE constraint, indexes and rows are kept.
- Instants are converted `AT TIME ZONE 'UTC'` and truncated to milliseconds. Truncation is what Prisma already returned
  for these rows; rounding would have changed 9 of the 12 production rows.
- `scripts/migration_schema_preflight.py` lets the launcher detect an incompatible schema before the incumbent stops
  ([deployment](../deployment.md)). `tests/test_fresh_bootstrap.py` freezes the bytes of the 214 migrations through
  `20261223020000`, and `verify_fresh_bootstrap.py` runs the legacy, declared, absent and unexpected shapes.

G0 and the restored-copy rehearsal were done on 2026-12-23 with a verified backup taken that day, whose public catalog was
identical to live production (3,108 definitions). The repair alone failed there exactly as in production. The three pending
migrations then applied through the receiver's migration code: history went from 211 to exactly 214, rows of the 170 tables
the migrations do not alter were identical, and there were no orphans or duplicates.

The preflight was then run read-only through the live incumbent container (`e4c4714c`, 2026-12-23): it passed for the three
pending migrations against the database identity recorded by that day's backup, and refused the original two.

If the normalization succeeds but a later migration fails, the receiver refuses both rollback and forward retry. The
preflight narrows that risk; it does not remove it. See
[partly applied migration sequence](../runbooks/production-immutable-first-release.md#partly-applied-migration-sequence).

## Remaining production-compatibility work

```mermaid
flowchart TD
  G0["G0: owner-approved read-only production catalog capture"]
  D1["Deploy the repair: owner approval, restored-copy rehearsal"]
  D2["Decide the 8 deferred statements"]
  V["Validate the HomeAway key if orphans were reported"]
  G0 --> D1 & D2
  D1 --> V
```

**G0 (done 2026-12-23, see above).** For every repaired object record from production whether it exists and its exact definition, orphaned
`HomeAwaySyncAlertDelivery` rows, the applied migration names and checksums, and the sizes of the five indexed
tables. If production already has the objects, the repair must be a no-op there; if it has them in another shape the
repair will refuse, which is the intended outcome. Rehearse on a restored copy before any approval to deploy.

The first revision of this migration was only ever applied to disposable test databases; once merged, the file is frozen and any
change goes into a new migration. A green check from this job means classified-drift validation only; the verdict line and a
workflow warning say "not fully resolved" while deferred statements remain.

## Preflight and rehearsal plan (steps 1 and 2 were done on 2026-12-23; deploying still needs separate approval)

1. **Read-only preflight** (G0): [`fresh-database-production-preflight-2216.sql`](fresh-database-production-preflight-2216.sql),
   run by the owner or an approved session with a read-only role. It sets `default_transaction_read_only`, a
   15 s statement timeout and a 1 s lock timeout, and runs in `BEGIN READ ONLY`. It reads migration history, the
   exact definition and validity of each repaired object, sizes from statistics only, orphan and duplicate counts
   capped by `LIMIT`, the deferred objects, and triggers or check constraints the diff cannot see. It was syntax-checked
   against a synthetic database only.
2. **Restored-schema rehearsal**: restore a verified backup into a disposable, loopback PostgreSQL 17 server started as
   `fresh_bootstrap.py` requires, run the same `prisma migrate deploy` of this repair, and compare the catalog before
   and after (only the five repaired objects may change). Repeat with each preflight finding reproduced (orphans,
   present-but-different objects). Time the index builds against the preflight sizes.
3. **Decide** the foreign key (validate or resolve orphans) and the eight deferred statements from that evidence.
4. **Deploy** only through the existing release procedure with its own approval. This repair is not a prerequisite for any
   release batch.

## Limits

The CWL view reproduces the committed file. The bytes production actually ran (checksum `55e55315...`) are
still unknown, and this makes no claim about them. The bootstrap records the committed checksum.
Fixtures are small and synthetic; ledger rows were inserted with foreign keys bypassed because the check is about
index creation and row retention. No approved restored-schema artifact was available in this environment.
Existing-database admission and recovery remain in #2178.
