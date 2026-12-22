# Fresh PostgreSQL bootstrap (#2216)

Status: diagnostic. A fresh database can be **initialized**, but it is **not accepted**: it does not match
`prisma/schema.prisma`, and the missing `ClanNotifyConfig` table means the bot cannot run on it. Nothing here
changes an existing database, the deployment path or any migration file.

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

`scripts/verify_fresh_bootstrap.py` (workflow `fresh-bootstrap-diagnostic.yml`, PostgreSQL 17) covers:

- refusals that leave the database unchanged;
- execution: the PostgreSQL statement log contains each committed file once, in order, with a negative control
  showing that a `migrate resolve` history row does not pass;
- history checksums, repeat no-op, identical catalogs across two runs;
- a refused step and a failed migration at each boundary, with nothing recorded as applied that did not run.
  Prisma keeps an unfinished row with zero applied steps for a failed file, which is accurate;
- a populated pre-CWL fixture, comparing row data and event ownership with a hand-written expectation and with
  an independent copy of the CWL SQL that uses no view.

The mechanics result and the acceptance result are separate. Acceptance is printed, written to the job summary
and artifact, and raised as a warning. It does not fail the job until the gaps below are closed;
`--require-acceptance` makes it exit 2. The job is not a required check.

## Acceptance gaps

| Gap | Kind |
| --- | --- |
| table `ClanNotifyConfig` | missing object; `/notify` and war-event polling query it |
| foreign key `HomeAwaySyncAlertDelivery_alertScheduleId_fkey` | missing object; deleting a schedule does not cascade |
| indexes `DuskLedgerReversalResolution_resolutionEntryId_guildId_wall_key` (unique), `DuskLedgerEntry_walletId_sourceEventType_sourceEventId_bene_idx`, `DuskLedgerSourceEvent_createdAt_idx` | missing objects |
| `NativeHeatMapReferenceLineage.generationId` is `text`, schema says `VarChar(128)` | declaration mismatch; the foreign key exists |
| extra indexes, including unique `WarClanHistory_clanTag_warStartTime_key` | database stricter than schema |
| column defaults, constraint and index names, composite foreign keys that exist only in SQL | declaration mismatch |

The full list is `drift.sql` in the job artifact. `prisma migrate diff` does not compare triggers, check
constraints or partial indexes, so an empty diff would not by itself prove those.

## Forward repair plan (proposal, not implemented)

```mermaid
flowchart TD
  G0["G0: owner-approved read-only production catalog capture"]
  S1["S1: schema.prisma declarations only"]
  R1["R1: ClanNotifyConfig"]
  R2["R2: Dusk ledger indexes"]
  R3a["R3a: HomeAway FK, NOT VALID"]
  R3b["R3b: HomeAway FK, VALIDATE"]
  R4["R4: extra index decisions"]
  A["A: acceptance gate becomes required"]
  G0 --> S1 & R1 & R2 & R3a & R4
  R3a --> R3b
  S1 & R1 & R2 & R3b & R4 --> A
```

**G0, before anything else.** For every object above record from production: whether it exists, its exact
definition, the applied migration names and checksums, orphaned `HomeAwaySyncAlertDelivery` rows, and
duplicates that would block the unique ledger index. Production may already have some of these objects
(`db push` or manual SQL); the repository cannot tell.

**Rules for every forward migration.** Create only when absent. When present, compare the exact definition and
raise on any difference; `IF NOT EXISTS` alone is not enough. Never edit an earlier migration. Rehearse on a
fresh bootstrap and on a restored copy. Each is a separate owner approval to deploy.

| Item | Depends on | Change | Main risk and precheck |
| --- | --- | --- | --- |
| S1 | G0 | No migration. Declare in `schema.prisma` what the database already does: keep defaults, names (`map:`), and `generationId` as `@db.Text` | Dropping defaults or SQL-only foreign keys instead could break raw inserts or integrity. SQL-only composite keys Prisma cannot express stay in an explicit accepted list |
| R1 | G0 | Create `ClanNotifyConfig` and its two indexes | A production table of a different shape must stop the migration |
| R2 | G0 | Create the three ledger indexes | Duplicates block the unique index; index builds lock writes, so check table sizes |
| R3a | G0 | Add the HomeAway foreign key `NOT VALID` | Orphans must be counted first; deleting them is a separate owner decision |
| R3b | R3a, orphans resolved | `VALIDATE CONSTRAINT` in its own migration | Fails while orphans remain |
| R4 | G0 | Decide per extra index: declare in `schema.prisma` or drop | `WarClanHistory_clanTag_warStartTime_key` is stricter than the writer's conflict target `(warStartTime, clanTag, opponentTag)`; confirm no caller relies on it |
| A | all above | Accepted list is empty or explicit; run with `--require-acceptance` and make the job required | Gate only once it can pass |

## Limits

The CWL view reproduces the committed file. The bytes production actually ran (checksum `55e55315...`) are
still unknown, and this makes no claim about them. The bootstrap records the committed checksum.
Fixtures are small and synthetic. Existing-database admission and recovery remain in #2178.
