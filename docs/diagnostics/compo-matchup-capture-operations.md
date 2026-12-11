# Matchup evidence capture: operations (#2297)

Implements M1a of #2297 as agreed in the [capture plan](compo-matchup-capture-plan.md). Date: 2026-12-11.

Status: **implemented in the PR that adds this page; not merged, deployed or enabled.** Capture is off unless `FWA_MATCHUP_CAPTURE_ENABLED=true`, and production activation needs a separate owner approval. The migration and indefinite retention were approved by the owner on 2026-12-11.

## What it records

`FwaMatchupSighting` holds one row per **unbroken run of successful WarMembers fetches in which one clan showed the same opponent and the same roster**. It reuses the fetch the sweep already makes. No upstream request is added, and a roster is referenced (`observationId`) and never copied.

| Field | Meaning | Not to be read as |
| --- | --- | --- |
| `firstSeenAt`, `lastSeenAt` | Sync-clock time of the first and latest fetch of the run (the same clock as `FwaFeedSyncState.lastSuccessAt`) | War start, war end, search time |
| `previousFetchAt` | Last successful fetch of this clan before the first sighting | Proof of when the matchup began. `firstSeenAt - previousFetchAt` is only an **observation interval**. A clan's first capture, or one after a restart or disabled period, may already have been in that matchup at the previous fetch |
| `fetchCount`, `maxGapSeconds` | Fetches in the run and the largest interval between consecutive ones | Continuous watching: a large gap is a silence, not an observation |
| `sealedAt`, `sealReason` | Why the run stopped or could not be proven continuous | Anything about who won or what the war was |
| `clanCatalogWeightSubmitDate`, `opponentCatalogWeightSubmitDate`, estimated weights | FWAStats catalog facts as known at first sighting | Proven war-time account weights |
| `opponentInCatalog`, `opponentRegistryStatus/Source/FirstSeenAt` | Classification inputs as known at first sighting, so later registry edits cannot rewrite them | A leader confirmation |
| `exactWarBindingStatus` | Source evidence status at first sighting. The feed has no war identity, so this is normally `UNAVAILABLE` | Proof of one war |
| `observationId` | The roster shown during the run. An identical roster reuses its original record and timestamps | When this war's roster was first seen |

### Seal reasons

| `sealReason` | Meaning |
| --- | --- |
| `ROSTER_CHANGED` | Same opponent, new roster: usually the same war, merged into one episode at report time when continuity is proven |
| `OPPONENT_CHANGED` | A different opponent followed |
| `NO_OPPONENT` | A later fetch showed no opponent, so an identical later matchup is a **new** run |
| `OPPONENT_CONFLICT`, `UNSOUND_ROSTER` | A later fetch could not be recorded safely |
| `UNCAPTURED_FETCH` | The clan was fetched successfully after the run's last capture without being captured (flag off, restart, or a failed capture). Continuity cannot be claimed |

## Rules the code enforces

1. Writes only when `FWA_MATCHUP_CAPTURE_ENABLED` is `true` or `1` and `POLLING_MODE` is `active`. Mirror runtimes never write.
2. Runs after the roster sync's own transaction, in its own transaction. A capture failure logs `event=matchup_sighting_failed` and never fails or rolls back the roster sync.
3. A per-clan advisory lock serializes concurrent syncs of one clan (sweep plus tracked watch).
4. After insert, only `lastSeenAt`, `fetchCount`, `maxGapSeconds`, `sealedAt` and `sealReason` change. First-sighting facts are never rewritten.
5. A replayed or older sync clock changes nothing, whether it is older than the run's last fetch or than its seal, so a retried fetch is never counted twice and nothing is inserted before a known seal.
6. No time-window judgement is made when writing. Silences are recorded as `maxGapSeconds`; thresholds are applied when reading.
7. The observation foreign key is `RESTRICT`, so a referenced roster cannot be deleted by cleanup.

## Counting wars correctly

A roster change during one war produces two rows by design. Counts used as denominators must come from **episodes**, not rows. The coverage report builds episodes this way:

- Rows join into one episode only when the earlier row ended with `ROSTER_CHANGED` (a successful fetch saw the change, with nothing uncaptured between) and the silence between them is within the gap threshold (default 48 h).
- Rows against the same opponent that cannot be proven continuous stay **separate episodes** and are counted as `possibly_duplicated`, an upper bound on double counting, rather than merged on a guess.
- `NO_OPPONENT` between two identical matchups proves two episodes.
- One case is undetectable: the same opponent twice in a row, identical rosters, with no fetch showing anything else between.

Episodes are built from all sightings including lead-in before the report window, then scoped explicitly: an episode is in the window when its first sighting is. In-window roster changes that continue an earlier episode are reported as `continuing_earlier_episodes`, not as new wars. Episodes that begin at a clan's first captured run are reported as `at_capture_boundary`, because their true start may predate capture.

Pairing certainty is derived at read time: `EXACT` (exactly one war in our history contains the episode and nothing competes), `PAIRED_PROVISIONAL` (one reciprocal episode each way within 48 h), `ONE_SIDED` (opponent roster not captured) and `AMBIGUOUS` (interrupted, longer than 96 h, several candidates, or a war that other episodes of the same clan and opponent also claim; an ambiguous binding is never retried under another rule). Ambiguous episodes are excluded from pairing tests and counted in the report. A recorded war type is used for classification only for `EXACT` episodes.

## Coverage report (read-only)

```
npm run report:fwa-matchup-coverage -- [--days 14] [--max-gap-hours 48] [--long-run-hours 96] [--json]
```

On a built runtime use `node dist/scripts/reportFwaMatchupCoverage.js` with the same options. It only reads `FwaMatchupSighting`, `ClanWarHistory`, `BlacklistClan` and a `FwaClanCatalog` count, in bounded pages. Output is aggregate and contains no tags, names or Discord ids. It needs the application's database role: **do not grant the read-only diagnostic role access to this table just for the report**.

It reports: sightings and clans covered against the catalog, how runs ended, fetches per run, the largest gap inside runs, the observation interval, new rows per day, deduplicated episodes with absorbed sightings, possible duplicates, interrupted and long episodes, pairing certainty, opponent classes with later registrations kept separate, and the age of the clan's catalog weight submission at first sighting.

The two-week acceptance report for #2297 is this command with `--days 14`: pairs captured, share paired from both sides, and the observation interval as the capture delay (an interval between fetches, not proof of when a matchup began).

## Activation, rollback, retention

- **Activation** (separate approval, not part of the PR): set `FWA_MATCHUP_CAPTURE_ENABLED=true` on the production active runtime and restart through the normal approved path. The migration is additive and applies on deploy while the flag is off.
- **Rollback:** unset the flag. The table, rows and constraints stay; older code ignores them. Dropping the table is not a rollback and needs its own approval.
- **Retention:** indefinite, approved 2026-12-11. Expected growth is roughly 200–300 rows a day (an estimate to be measured by the report), under 100 k a year.
- Disabling the flag creates a silence, which the next capture records honestly: a fetch made while disabled is detected as `UNCAPTURED_FETCH`, so a run is never silently extended across the interruption.

## Not included

- No change to `/compo`, `heatmapref`, HeatMapRef generation, Type A/B/C, recommendations or any user-facing output.
- No manual weight entry and no extra crawl.
- Automatic registration of leader-confirmed blacklist opponents is a **separate follow-up**. Capture records the registry state at first sighting and does not depend on it. Whether a recorded war type was leader-confirmed is not kept by war history, so reports label it `RECORDED_BL_WAR` / `RECORDED_MISMATCH_WAR` rather than confirmed.
- Analysis (M1b) is not implemented; the questions and hypotheses stay as fixed in the capture plan.
