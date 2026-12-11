# Matchup evidence capture: implementation plan (#2297)

Companion to the [composition tools assessment](compo-tools-intent-assessment.md). Date: 2026-12-10. Code read on `dev` at 06cba12f.

Status: **implemented in the follow-up PR; not merged, deployed or enabled.** The owner authorized #2297, the additive migration and indefinite retention on 2026-12-11. Production activation needs a separate approval.

**As built**, which refines the design below (see [operations](compo-matchup-capture-operations.md)): rows also record `previousFetchAt` (the matchup appeared after it), `maxGapSeconds` (collection silences), `sealedAt`/`sealReason` (a fetch showing no opponent, a different opponent, a changed roster or an uncaptured fetch ends the run, so an identical later matchup is a new row and an interruption is never read as continuous observation), both sides' catalog weight facts and the opponent's registry state at first sighting. Roster changes within a war are merged into one **episode** at report time, and only when continuity is proven; otherwise they stay separate and are reported as possible duplicates.

## Goal

Keep a permanent record of which opponent each FWA clan was seen facing, and what its roster looked like when seen, using only requests the bot already makes.

It should support FWA compatibility analysis, descriptive blacklist profiles and possible later blacklist analysis. It records facts and commits to no scoring model.

## What exists today

| Piece | Behaviour | Consequence |
| --- | --- | --- |
| War roster sweep (`FwaWarMembersSyncService`) | By default 6 clans every 15 minutes, about 18 hours per full pass at 421 clans | A war is usually seen within a day of appearing. Production settings were not checked. |
| WarMembers rows | Include `opponentTag`; **no war id or war time** | The opponent is free; exact war identity is not available from this feed |
| `FwaWarMembersObservation` | Immutable roster, one per `(clanTag, rosterFingerprint)`; no pruning found | Rosters are retained, but an identical roster reuses the old record and its old timestamps |
| `FwaWarMemberCurrent` | Holds `opponentTag`, overwritten by the next war | The pairing is currently lost |
| `ClanWarHistory` / `CurrentWar` | Exact war identity and times, for our own clans | Exact identity is available for a small subset |

## Review points and how they are resolved

From the review of the earlier plan on #2297:

| Point | Resolution |
| --- | --- |
| One row per matchup vs one row per side | Store per-side **sightings** as evidence. Matchups are derived from them with a stated certainty. |
| A rolling 72-hour rule can merge rematches or stretch a stale feed | Removed. No time-window judgement is made when writing. |
| The feed has no war identity | Attach exact identity only where our war history supplies it; otherwise label the pairing provisional or ambiguous. |
| First observed, first seen and weight submission times differ | All three are kept distinct. |
| Weights from a reused roster record are not proven war-time weights | Described as "as displayed when seen". |
| First-seen groups do not show clans were searching at the same time | Treated as approximate; no eligibility claim. |
| A non-catalog opponent is not necessarily a mismatch | Four classes, with unclassified kept separate. |
| The analysis script pairs by clan names without war identity | See "Pairing in analysis". |
| No new upstream requests; confirm usage with the operator | Adopted. |
| Rollback must not destroy captured evidence | Rollback is disabling the flag; the table stays. |

## Design

One new table. A row is **one unbroken run of fetches in which a clan showed the same opponent and the same roster**.

```prisma
model FwaMatchupSighting {
  id                       String    @id @default(cuid())
  clanTag                  String
  opponentTag              String
  observationId            String    // the roster shown during this run
  firstSeenAt              DateTime  // first fetch of this run
  lastSeenAt               DateTime  // latest fetch of this run
  fetchCount               Int       @default(1)
  opponentInCatalog        Boolean   // at first sighting
  catalogWeightSubmitDate  DateTime? // at first sighting
  catalogEstimatedWeight   Int?      // at first sighting
  observation              FwaWarMembersObservation @relation(fields: [observationId], references: [id], onDelete: Restrict)

  @@index([clanTag, lastSeenAt])
  @@index([opponentTag, firstSeenAt])
  @@index([firstSeenAt])
}
```

### Capture rules

1. Runs after a successful observation write in the existing sweep, including when nothing changed.
2. Compare with the clan's most recent row. Same opponent **and** same roster: update `lastSeenAt` and `fetchCount`. Anything else: insert a new row.
3. Everything except those two fields is never changed after insert.
4. Only when the rows name exactly one opponent and the roster is structurally sound. TH19-weight accounts, missing weights and non-catalog opponents are **all captured**.
5. Only on the active polling runtime, checked explicitly.
6. Best effort: a failure is logged and never fails the roster sync. A per-clan transaction lock prevents duplicate rows.
7. Behind `FWA_MATCHUP_CAPTURE_ENABLED`, default off.

A roster change during a war produces a second row for the same war. That is intended: analysis groups them and uses the earliest.

### Timing and freshness

| Time | Meaning | Not to be read as |
| --- | --- | --- |
| `firstSeenAt` | When this opponent and roster were first fetched in this run | War start or search time |
| `lastSeenAt` | Latest fetch still showing it | War end |
| Observation `firstObservedAt` | When that exact roster was first ever seen, possibly in an earlier war | When this war was seen |
| `catalogWeightSubmitDate` | When the clan last submitted weights, as known at first sighting | When each account was weighed |

FWAStats shows current weights even for past wars, so recorded weights are those **displayed when seen**, not proven war-time weights. Analysis reports weight age (`firstSeenAt` minus submission date) and checks whether results differ for fresh and stale weights.

### Pairing in analysis

| Certainty | Rule | Use |
| --- | --- | --- |
| Exact | One of our wars in `ClanWarHistory` has this opponent and its times contain the sighting, with no other candidate | All tests |
| Paired (provisional) | Each side's sighting names the other, first seen within 48 hours, one candidate each way | Pairing tests, labelled provisional |
| One-sided | Opponent known, its roster not captured | Outcome shares only |
| Ambiguous | Several candidates, or a run lasting more than four days (stale feed or an unseen rematch) | Excluded from pairing tests; counted in reports |

The thresholds are applied at analysis time, so they can be changed without losing data. One case cannot be detected at all: the same opponent twice in a row with an identical roster and nothing seen between.

The exploratory script in the methodology pairs rosters by clan names alone. In its snapshot no pair appeared twice and 1 of 194 pairs joined rosters from different war sets, so its results are not materially affected. The analysis built on captured data must use the rules above and test them.

### Outcome classes

FWA (opponent in catalog), blacklist (registry or a leader-confirmed war of ours), mismatch (leader-confirmed), unclassified (everything else). Derived at analysis time and not stored, so later registry additions apply, with a note of whether the opponent was registered before or after.

### Cost and operations

- No new upstream requests. Confirm with the FWAStats operator that current automated access is acceptable before any expansion; no research crawls.
- One lookup and one write per clan fetch.
- Roughly 200–300 new rows a day, under 100k a year, rosters referenced rather than copied. Estimates, to be measured.
- Retention: indefinite (proposed).
- Rollback: turn the flag off. The table is additive, older code ignores it, and captured rows are kept.

## Work breakdown

| Step | Change | Done when |
| --- | --- | --- |
| 1 | Additive migration | Applies to an existing schema |
| 2 | Capture service and call site (the observation write must also return the record id) | Tests below pass |
| 3 | Read-only coverage report | Runs without writing |
| 4 | Architecture ownership table and setup variable | Same PR |

One PR.

**Tests:** repeated identical fetch extends one row; new opponent inserts; changed roster inserts; A, B, then A again gives three rows; TH19, missing-weight and non-catalog cases are captured; missing or conflicting opponent writes nothing; mirror mode and flag off write nothing; later weight changes leave earlier rows untouched; capture failure leaves the roster sync successful.

**Coverage report** (two weeks after enabling): sightings; share in each pairing certainty; run lengths; delay from war start for our clans; opponents by outcome class; share of non-FWA opponents found in the registry; repeat opponents; row growth.

**Changes to the #2297 acceptance criteria** if this is accepted: "one row per matchup" becomes "one row per unbroken sighting, with matchups derived and their certainty reported"; "a missing opponent side can be completed later" is met by pairing at analysis time; war end time, war size and sync flags are joined from our war history where it exists instead of stored.

## Analysis, fixed before the data arrives

| Question | Test | Reading |
| --- | --- | --- |
| Does roster shape matter beyond total weight? | Where the real opponent ranks under the best shape rule vs total weight | No better means total weight is enough |
| Middle or whole roster? | Ranks 11–40 vs whole roster, on pairs with few estimated weights | A middle-weighted score needs a clear lead |
| Do the top ten matter? | Stand-in ratio for ranks 1–10, all and well-recorded pairs | Clearly below 1.00 means they do |
| Does the choice predict getting an FWA match? | Non-FWA share by candidate score | Needed before any score is presented as improving matching |
| Is the registry good enough? | Share of non-FWA opponents that can be classified | If mostly unclassified, blacklist figures stay descriptive |
| Does composition change the blacklist share without raising mismatch + unclassified? | Fit on earlier weeks, judge on later ones, against total weight alone | Offer the optional view only if it holds up |

Stand-ins are clans first seen around the same time, which is not proof they could have matched. Resample by clan. Fit on earlier data and judge on later data.

Hypotheses are described in section 3.5 of the assessment. A rule that only rejects very unusual rosters will remain hard to test, because few FWA clans come near one.

**When:** a first FWA read at 4–6 weeks and a second at about three months. Blacklist wars are a small share, so a first blacklist read is likely one to three months in, depending mostly on registry coverage.

## Needs owner approval

1. Authorize #2297, including the additive migration.
2. Indefinite retention, or a period.
3. Enable the flag in production after deployment.
