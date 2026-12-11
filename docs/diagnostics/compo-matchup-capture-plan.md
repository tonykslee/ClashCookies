# Matchup evidence capture: implementation plan (#2297)

Companion to the [composition tools assessment](compo-tools-intent-assessment.md) and [blacklist targeting assessment](compo-blacklist-targeting.md). Date: 2026-12-10, revised for blacklist targeting. Code read on `dev` at 06cba12f.

Status: **proposed plan**. #2297 is not yet authorized for implementation, and nothing here is built.

## Goal

Keep a permanent, war-time record of who matched whom, using only data the bot already fetches. It serves two objectives: testing what leads to FWA matches, and learning which rosters draw blacklist opponents.

Because it records **every** outcome for **every** catalog clan, it provides both the blacklist wars and the total they are drawn from.

## What exists today

| Piece | Behavior | Consequence |
| --- | --- | --- |
| `FwaWarMembersSyncService` sweep | Walks the catalog, by default 6 clans every 15 minutes (about 18 hours per full pass at 421 clans) | Each war should be seen at least once, usually within a day of appearing. Production settings were not checked. |
| WarMembers rows | Include `opponentTag`; no war id or war time | Pairing is available for free; war timing is not |
| `FwaWarMembersObservation` | Immutable roster with weights as first seen, one per `(clanTag, rosterFingerprint)`; no pruning found | War-time weights are already kept, but the opponent is not part of the record |
| `FwaWarMemberCurrent` | Holds `opponentTag`, overwritten by the next war | The pairing is lost |
| `FwaClanWarLogCurrent` | War end time, search time, sync and match flags; rolling, and the all-clan sweep is off by default | Usable only where it already exists (tracked clans) |
| `FwaClanCatalog.weightSubmitDate` | Current value only | Must be copied at capture |

## Design

One new table, **one row per clan per war**. Pairs are formed when analysing, by matching two rows that name each other.

```prisma
model FwaMatchupSighting {
  id                       String    @id @default(cuid())
  clanTag                  String
  opponentTag              String
  firstSeenAt              DateTime
  lastSeenAt               DateTime
  observationId            String    // roster and weights at first sighting
  opponentInCatalog        Boolean
  catalogWeightSubmitDate  DateTime?
  catalogEstimatedWeight   Int?
  observation              FwaWarMembersObservation @relation(fields: [observationId], references: [id], onDelete: Restrict)

  @@index([clanTag, opponentTag, lastSeenAt])
  @@index([opponentTag, firstSeenAt])
  @@index([firstSeenAt])
}
```

This differs from the issue's "one row per matchup". A row per side needs no later "complete the other half" update, makes side order irrelevant, and records non-FWA opponents naturally.

### Capture rules

1. Runs after a successful observation write in `FwaWarMembersSyncService.syncClan`, including when the roster is unchanged.
2. Only on the active polling runtime, checked explicitly (manual feed runs can reach this code too).
3. Only when the rows name exactly one opponent and the roster is structurally sound. Otherwise nothing is written. A roster with TH19-weight accounts, missing weights or a non-catalog opponent is **still captured**; nothing is filtered by composition.

The opponent's class (FWA, blacklist, mismatch, unclassified) is not stored. It is derived at analysis time from the catalog flag, `BlacklistClan` and our confirmed war types, so later registry additions apply to earlier wars.
4. Same clan and opponent seen within 72 hours of `lastSeenAt` is the same war: update `lastSeenAt` only. Otherwise insert. A per-clan transaction lock prevents duplicate inserts.
5. `observationId` and the copied catalog values are never changed after insert.
6. Best effort: a capture failure is logged and never fails the roster sync.
7. Behind `FWA_MATCHUP_CAPTURE_ENABLED`, default off.

The 72-hour window assumes a clan does not meet the same opponent twice within three days. Check this in the two-week report.

### Cost

No new upstream requests. At roughly 200 rows a day, about 70–80k rows and a few tens of MB a year including indexes. Rosters are referenced, not copied. These are estimates to confirm after two weeks.

## Work breakdown

| Step | Change | Done when |
| --- | --- | --- |
| 1 | Additive migration for the table | Applies cleanly to an existing schema; rollback is dropping the table |
| 2 | Capture service and the call site | Tests below pass |
| 3 | Read-only report script: sightings, paired share, delay since first appearance, counts by outcome class, share of non-FWA opponents found in the blacklist registry, repeat opponents | Runs against a database without writing |
| 4 | Docs: architecture ownership table, setup variable | Updated in the same PR |

One PR. Tests: a roster with TH19-weight or missing weights and a non-catalog opponent is captured; repeated sighting gives one row; later weight change does not alter the stored reference; a new opponent gives a new row; same opponent after the window gives a new row; conflicting or missing opponent writes nothing; mirror mode writes nothing; flag off writes nothing; capture error leaves the roster sync successful.

Rollout (each step needs owner authorization): merge, deploy with the flag off, enable, check after 48 hours, report after two weeks. Disabling the flag is the rollback.

## Which data would help tell the hypotheses apart

Hypotheses are defined in section 3.5 of the assessment: **A** middle-weighted, **B** whole roster with the middle best measured, **C** top also weighted, **D** top as a gate, **E** mostly total weight.

| Data | Distinguishes | Extra requests | Extra storage | Verdict |
| --- | --- | --- | --- | --- |
| Opponent pairing | Everything depends on it | None | The new table | **Capture** |
| War-time weights | A vs B vs C: removes drift since the war | None | None (referenced) | **Capture** |
| First-seen time, used to group clans into sync cycles | Limits stand-ins to clans actually searching; removes the eligibility confound | None | One column | **Capture** |
| Non-FWA opponent (not in catalog) | D and A: which rosters fail to find an FWA match | None | One column | **Capture** |
| Weight submission date | B: does the top matter more when weights are fresh? | None | One column | **Capture** |
| Estimated and missing weight counts | B | None | Already on the observation | Use |
| Blacklist registry and our confirmed war types | Which non-FWA wars were blacklist | None | Join at analysis | **Use** |
| Search time and blacklist flags for tracked clans, from the war log | Cleans outcomes for our own wars | None | Join at analysis | Use where present |
| War log for all catalog clans | Exact sync grouping | About 20 requests every 15 minutes, to a path `robots.txt` disallows | Moderate | **Not now**; revisit if first-seen grouping proves too coarse |
| Attack results, player history, clan level, win streak | Not needed for these hypotheses | Varies | Larger | **Skip** |

### What will remain hard

**D (a gate) needs rosters that approach the gate.** Ordinary FWA clans rarely do, so more data of the same kind helps slowly. Useful signals are the rare unusual rosters and whether they ended up with non-FWA opponents more often. Deliberately weakening a clan's top accounts to test it would cost real wars and is not proposed.

First-seen grouping is approximate: a clan swept late could be assigned to the wrong cycle. The two-week report should measure how often both sides of a pair land in the same group.

## Tests, fixed before the data arrives

Writing these down now limits choosing whichever result looks best later. "Stand-ins" means clans seen in the same sync cycle.

| Question | Test | Reading |
| --- | --- | --- |
| Does shape matter beyond total? | Mean rank of real opponent: best shape rule vs total weight | If no better, E |
| Middle or whole roster? | Rank of ranks 11–40 vs whole roster, on pairs with at most 2 estimates | A needs 11–40 ahead with an interval excluding zero; if the gap closes as data quality rises, B |
| Does the top count? | Ranks 1–10 stand-in ratio on war-time weights, all pairs and well-recorded pairs | Interval below 0.95 supports C; interval above 0.95 argues against an effect of useful size |
| Is there a gate? | Largest top-10 gap among real pairs vs among stand-ins; non-FWA rate for unusual tops | A sharp ceiling absent in stand-ins supports D |
| Does the choice predict matches? | Non-FWA opponent rate by candidate score | Needed before any score is presented as improving matching |

Intervals resample by pair and note that clans recur. Fit on the earlier part of the data and judge on the later part.

### Blacklist tests

| Question | Test | Reading |
| --- | --- | --- |
| Is the registry good enough? | Share of non-FWA opponents that can be classified | If most are unclassified, improve the registry before drawing conclusions |
| Does composition change the blacklist rate? | Predict blacklist outcome from similar rosters, fitted on earlier weeks and judged on later ones, against total weight alone and the overall rate | Show composition advice only if it beats both |
| Does timing? | Blacklist rate by search time relative to the sync, our clans | A difference is an action leaders can take without changing rosters |
| Is it just some clans? | Compare repeat outcomes within a clan before and after its roster changes | Separates composition from clan behaviour |

## When there is enough

At the 40–100 pairs a day plausible for this population, about 1,000 pairs takes two to four weeks. Pairs from the same clans are not fully independent, so plan the first read at **4–6 weeks** and a second at about three months.

Blacklist wars are a small share of all wars. A first blacklist read needs a few hundred classified ones, likely one to three months, depending mostly on registry coverage.

## Optional earlier check

Production already retains observations. A read-only export could be converted to the methodology's input format, but past opponents were not stored with them, so only pairs recoverable from the current roster table and war log would be usable, likely a small and tracked-clan-biased set. It needs owner authorization and may not be worth the effort once capture is running.

## Needs owner approval

1. Authorize #2297, including the additive migration.
2. Keep the sightings indefinitely (proposed), or set a retention period.
3. Enable the flag in production after deployment.
