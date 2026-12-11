# Blacklist targeting: assessment

Companion to the [composition tools assessment](compo-tools-intent-assessment.md). Date: 2026-12-10. Code read on `dev` at 06cba12f.

Status: **proposal**. Nothing here is implemented or authorized. Production data was not queried.

## 1. Summary

Two objectives, set per clan: **FWA targeting** (match another FWA clan) and **blacklist targeting** (match a blacklist clan, while staying strong enough to compete).

- **Your proxy hypothesis is sound, with one correction.** The FWA rosters that matched blacklist clans do indicate where blacklist clans sit. But a profile of *only those rosters* mostly describes where FWA clans are. The useful number is a **rate**: of the wars played by rosters like this one, what share were blacklist?
- **The existing implementation cannot provide that**, and has defects that limit even its own output (section 2).
- **One engine serves both objectives.** The same record of who matched whom answers both; only the outcome being maximised differs.
- **The #2297 table needs no new columns.** It already records every outcome for every catalog clan. That widens blacklist evidence from our own clans to the whole FWA population, with no new requests and no data entry.
- **We cannot yet say which compositions attract blacklist matches.** No data available to this assessment separates blacklist wars from other non-FWA wars.

## 2. The existing implementation

`/fwa blacklist-import` registers blacklist clan tags. `/fwa blacklist-samples rebuild` creates `BlacklistMatchSample` rows from `ClanWarHistory` wars against registered tags. `/fwa blacklist-profile rebuild` averages them into `BlacklistHeatMapRef`, shown by `/compo heatmapref mode:blacklist`.

| Finding | Consequence |
| --- | --- |
| Any roster with one account at 181–190k is rejected (`unsupported_th19`) | In the public snapshot, 332 of 471 50-player rosters (70%) have one. Strong clans, the ones that want blacklist wars, are the most likely to be dropped. |
| Weights come from `FwaPlayerCatalog.latestKnownWeight` at rebuild time | A sample describes today's weights, not the war's, and changes on every rebuild |
| Source wars come from `ClanWarHistory` | Evidence is limited to wars the bot records for its own clans, a handful per sync |
| Only successful blacklist matches are used | No denominator, so it cannot say whether any composition makes a blacklist match *more likely* |
| Selection uses registry membership only; `matchType` is ignored | Confirmed blacklist wars against unregistered clans are missed |
| The registry is filled only by manual import | Opponents already confirmed as blacklist in our wars are not added |
| Confidence is mostly sample count × 25 | Three samples are labelled "high" |
| Profiles are averaged bucket counts in 100k bands | Same edge and averaging problems as the FWA reference, with far fewer samples |
| Rebuilds are manual | Goes stale silently |

Worth keeping: the registry, the match type classification, and the `mode:blacklist` option.

## 3. What existing data can tell us

### 3.1 Stored blacklist samples: not yet examined

They are in the production database, which this assessment did not access. Two earlier read-only exports available locally cover 25 wars across four syncs and contain no blacklist wars.

Appendix A is a read-only query that returns the counts needed to judge them. Expect a small set, restricted to our clans, biased against strong rosters by the rejection above.

Something better may be recoverable: retained `FwaWarMembersObservation` rosters have war-time weights. Where one exists near the start of a recorded blacklist war, that war can be reconstructed without using current weights. Query 5 measures how many.

### 3.2 Public snapshot: non-FWA opponents

Of 469 usable rosters, 69 (15%) faced an opponent outside the FWA catalog. That group **mixes blacklist clans, random mismatches and possibly uncatalogued FWA clans**, so it is a weak stand-in. Full output and script are in the [methodology](compo-matchmaking-methodology.md).

| Question | Result |
| --- | --- |
| Does total weight matter? | Lighter fifths 14–18% non-FWA, heaviest fifth 10%. Intervals overlap heavily. |
| Does composition matter, at the same total weight? | No clear difference. The strongest leads: a wider gap between 5th and 45th account (discrimination 0.56, interval 0.48–0.65) and more accounts at 130k or less (0.55, 0.47–0.63). 0.50 means no signal. Ten traits were tested, so treat these as leads only. |
| Do top accounts matter? | No signal (0.50–0.52) |
| Do the same opponents recur? | Mostly not: 63 distinct opponents in 69 wars |
| Do the same clans recur? | **Yes.** After a non-FWA war, 8 of 23 clans (35%) drew another; after an FWA war, 30 of 193 (16%). One-sided p ≈ 0.03. |

The last row is the most encouraging: outcomes are not purely random per war. The cause could be composition, when the clan searches, or deliberate behaviour. The data cannot say which.

## 4. How to model it

### 4.1 Rate, not profile

Invented numbers to show the difference:

| Rosters like… | All wars seen | Blacklist wars | Blacklist rate |
| --- | --- | --- | --- |
| Shape A (common) | 600 | 42 | 7% |
| Shape B (uncommon) | 100 | 15 | **15%** |

A profile built only from blacklist wars points to A, because A has most of them. A blacklist-targeting clan should move toward B.

### 4.2 Calculation

For a roster, take the observed wars of the most similar rosters in the same period and count each outcome:

`blacklist rate = (blacklist wars nearby + k × overall rate) / (all wars nearby + k)`

The `k` term pulls thin evidence toward the overall rate. With an overall rate of 9% and k = 50, "3 of 12" reads as 12%, not 25%.

FWA targeting is the same calculation counting FWA wars. "Similar" is the same replaceable similarity function proposed for FWA targeting; whether the same ranks matter for blacklist matching must be tested, not assumed.

### 4.3 Outcome classes

| Class | Evidence | Counts as blacklist? |
| --- | --- | --- |
| FWA | Opponent in the FWA catalog | No |
| Blacklist | Opponent in the active registry, or a **confirmed** `BL` war of ours | Yes |
| Mismatch | Confirmed `MM` | No |
| Unclassified | Not in catalog or registry, nothing confirmed | Left out of the blacklist rate, shown as its own share |

Inferred match types are not treated as confirmed. Unclassified is never silently counted either way. If the unclassified share is large, the blacklist rate is a lower bound and should say so.

Registry coverage therefore limits everything. Adding confirmed blacklist opponents to the registry automatically would grow it with no manual entry (a behaviour change needing approval).

### 4.4 Population or individual clans?

**Population first.** In the snapshot most non-FWA opponents appeared once. A per-clan profile needs many matches against that clan, and blacklist clans change rosters. Revisit for any opponent seen about ten times or more; until then show it only as history ("met 3 times").

### 4.5 Pitfalls and handling

| Issue | Handling |
| --- | --- |
| Timing | Compare only wars from the same sync cycles. Search time relative to the sync may itself matter; record it for our clans from war start times. |
| Repeated opponents | Cap how much one opponent contributes per month |
| Repeated source clans | Same cap; resample by clan when stating uncertainty |
| Sample diversity | Require several distinct source clans and opponents before showing a difference |
| Changing compositions and registry | Weight recent wars more; classify at analysis time so later registry additions apply |
| Missing weights | Keep the roster, carry the count, check results with and without |
| Classification uncertainty | Section 4.3 |
| Proxy blur | Matching tolerance is wide (median total gap 135k in FWA pairs), so blacklist "locations" are broad. Expect modest differences between compositions. |

### 4.6 How much data

Telling a 20% rate from a 10% base needs on the order of 100 wars from similar rosters (about ±8 points). At roughly 200 observed wars a day across the catalog, with perhaps 10–30 non-FWA, a few hundred classified blacklist wars could accumulate in one to three months, **if the registry covers most blacklist opponents**. All of these rates are estimates to be replaced by the two-week capture report.

## 5. Competitive strength

A blacklist-targeting clan wants a war it can win, so strength is a **constraint**, not something traded away silently.

- Default for blacklist-targeting clans: never suggest replacing a stronger account with a weaker one. Leaders can lift this per request.
- Every suggestion shows its strength effect next to its matching effect.
- Do not place low fillers into these clans unless a leader asks; a filler is a weak base in a war that counts.
- Show our own record by match type (wins, stars) from war history.

Blacklist opponents' rosters are not available from the data used here, and we do not ask leaders to enter them. So the tools can say how strong our roster is and how our past blacklist wars went, but not predict a specific opponent.

## 6. The commands

**Preference:** store a target on each tracked clan (FWA by default, or blacklist), set by authorized leadership. Commands that suggest changes accept a one-off `target:` override that saves nothing. Alliance-wide commands use each clan's saved target. A persistent setting is better than asking every time because `fill` and `place` must reason about all clans at once.

| Command | FWA target | Blacklist target |
| --- | --- | --- |
| `heatmapref` | Typical composition | Blacklist rate by total weight, with war counts; composition differences only where supported |
| `state` | Facts, then FWA outlook | Facts, strength, recent results by match type, then blacklist outlook |
| `advice` | Changes that raise the FWA rate | Changes that raise the blacklist rate without losing strength |
| `place` | Where the account helps most | Same, judged by each clan's own target; strong accounts are favoured for blacklist clans |
| Replacements | Composition effect plus leadership signals | Same, with the strength guard |
| `fill` | Fill open slots, then improve outlook | Fill open slots with real attackers; no low fillers by default |

### Examples

All figures are invented to show the output; no model exists yet.

Enough evidence:

> **Clan K** · Target: blacklist · 8.36M
> Blacklist outlook: **16%** (31 of 190 wars by similar rosters; alliance-wide 9%)
> One option without losing strength: swap a 148k account for 172k → **19%**
> The difference is small compared with the uncertainty.

Thin evidence:

> **Clan M** · Target: blacklist · 8.71M
> Too few similar wars to judge (3 blacklist of 12). Alliance-wide rate: 9%.
> No change recommended.

Placement:

> **New 183k account**
> 1. Clan K (blacklist): adds strength; outlook unchanged
> 2. Clan T (FWA): small FWA gain

### What works before any rate exists

The saved target, strength display, results by match type, the strength guard and keeping low fillers out of blacklist clans need no model.

## 7. Does the #2297 design support this?

**Yes, with changes to rules and reporting, not to the table.**

| Need | Covered by the plan? |
| --- | --- |
| FWA-side roster with war-time weights | Yes, the referenced observation |
| Opponent identity, including non-FWA | Yes, every sighting stores `opponentTag` |
| Denominator (all outcomes) | Yes, one row per clan per war |
| Strong rosters | Yes, nothing is filtered by weight bucket |
| Timing | Approximate, from first-seen time |
| Blacklist classification | Not stored; join the registry and our confirmed war types at analysis time |
| Blacklist opponent's roster | No, and not needed for the rate |

Revisions made to the [capture plan](compo-matchup-capture-plan.md): the goal covers both objectives; a roster with TH19-weight or missing weights must still be captured; the two-week report adds counts by outcome class and registry coverage; blacklist tests are listed.

## 8. Recommended sequence

| Step | Work | Needs |
| --- | --- | --- |
| 1 | Run the Appendix A query | Owner, read-only |
| 1 | #2297 capture | Owner approval |
| 2 | Per-clan target setting, results by match type, strength guard | Approval; additive field |
| 2 | Add confirmed blacklist opponents to the registry automatically | Approval |
| 3 | First blacklist analysis: does any composition trait or timing change the rate? | A few hundred classified blacklist wars |
| 4 | Show blacklist rates in commands, only if step 3 finds a usable difference | Step 3 |
| Later | Retire `BlacklistMatchSample` and `BlacklistHeatMapRef` rebuilds | Step 4 in use; keep the old data until then |

It is possible step 3 finds that composition barely affects blacklist matching. Then the honest product is the strength tools plus the observed rate, without composition advice for that target.

## 9. Decisions for the owner

1. Should the target be a saved per-clan setting with a one-off override? (Recommended.)
2. Should blacklist-targeting clans be protected from weaker-account suggestions and low fillers by default? (Recommended.)
3. May confirmed blacklist opponents be added to the registry automatically? (Recommended.)
4. Who may change a clan's target?

## Appendix A: read-only query for existing data

Written against the current schema but **not executed**. It only reads. Output includes our clan tags and counts, no player data.

```sql
BEGIN TRANSACTION READ ONLY;

-- 1. Stored blacklist samples
SELECT confidence, COUNT(*) AS samples,
       COUNT(DISTINCT "sourceClanTag") AS our_clans,
       COUNT(DISTINCT "opponentBlacklistTag") AS opponents,
       MIN("warStartTime")::date AS first_war, MAX("warStartTime")::date AS last_war
FROM "BlacklistMatchSample" GROUP BY 1 ORDER BY 1;

-- 2. How often each blacklist opponent repeats
SELECT times_met, COUNT(*) AS opponents
FROM (SELECT "opponentBlacklistTag", COUNT(*) AS times_met
      FROM "BlacklistMatchSample" GROUP BY 1) t
GROUP BY 1 ORDER BY 1;

-- 3. Outcomes by clan
SELECT "clanTag", COALESCE("matchType"::text, 'UNKNOWN') AS match_type,
       COALESCE("actualOutcome", 'UNKNOWN') AS outcome, COUNT(*) AS wars
FROM "ClanWarHistory" GROUP BY 1, 2, 3 ORDER BY 1, 2, 3;

-- 4. Registry size and how many BL wars it covers
SELECT active, COUNT(*) AS registered FROM "BlacklistClan" GROUP BY 1;

SELECT COUNT(*) AS bl_wars,
       COUNT(b."clanTag") AS opponent_registered,
       COUNT(DISTINCT h."opponentTag") AS distinct_opponents
FROM "ClanWarHistory" h
LEFT JOIN "BlacklistClan" b
  ON b.active AND upper(replace(b."clanTag", '#', '')) = upper(replace(h."opponentTag", '#', ''))
WHERE h."matchType" = 'BL';

-- 5. BL wars with a retained war-time roster near the war start
SELECT COUNT(*) AS bl_wars,
       COUNT(*) FILTER (WHERE EXISTS (
         SELECT 1 FROM "FwaWarMembersObservation" o
         WHERE upper(replace(o."clanTag", '#', '')) = upper(replace(h."clanTag", '#', ''))
           AND o."firstObservedAt" BETWEEN h."warStartTime" - interval '1 day'
                                       AND h."warStartTime" + interval '1 day'
       )) AS with_nearby_roster
FROM "ClanWarHistory" h
WHERE h."matchType" = 'BL';

ROLLBACK;
```

Query 5 finds candidates only; each roster would still need to be checked against that war's participants.
