# Blacklist intelligence: assessment

Companion to the [composition tools assessment](compo-tools-intent-assessment.md). Date: 2026-12-10. Code read on `dev` at 06cba12f.

Status: **proposal beyond the synthetic offline preview documented below**. Production data was not queried; no live Advice changes or blacklist ranking are implemented.

## 1. Direction

Set by the owner:

- **FWA compatibility is the default and primary objective for every clan.** All our clans are FWA clans.
- **Blacklist information is optional analysis.** It is not a clan setting and never changes recommendations on its own. Leadership decides what to do with it.
- **Every clan gets the same composition analysis.** The alliance's Type A/B/C participation classifications (#2204) are independent of composition data, calculations, scoring and recommendations.
- No restrictions on lower-weight accounts or fillers. Defensive weight is not the same as competitive strength.
- No manual collection of opponents' weights.

The useful question is therefore: **among FWA-compatible compositions, do some draw blacklist opponents more often without drawing noticeably more mismatches?** We cannot answer it yet.

## 2. The existing implementation

`/fwa blacklist-import` registers blacklist clan tags. `/fwa blacklist-samples rebuild` creates `BlacklistMatchSample` rows from `ClanWarHistory` wars against registered tags. `/fwa blacklist-profile rebuild` averages them into `BlacklistHeatMapRef`, shown by `/compo heatmapref mode:blacklist`.

| Finding | Consequence |
| --- | --- |
| Any roster with one account at 181–190k is rejected (`unsupported_th19`) | In the public snapshot, 332 of 471 50-player rosters (70%) have one |
| Weights come from `FwaPlayerCatalog.latestKnownWeight` at rebuild time | A sample describes today's weights, not the war's, and changes on every rebuild |
| Source wars come from `ClanWarHistory` | Evidence is limited to wars the bot records for its own clans |
| Only successful blacklist matches are used | No denominator, so it cannot say whether any composition makes one more likely |
| Selection uses registry membership only; recorded match type is ignored | Wars recorded as `BL` against unregistered clans are missed |
| The registry is filled only by manual import | Opponents a leader has already confirmed are not added |
| Confidence is mostly sample count × 25 | Three samples are labelled "high" |
| Rebuilds are manual | Goes stale without notice |

Worth keeping: the registry, the match type classification and the `mode:blacklist` view.

## 3. What existing data can tell us

### 3.1 Our historical blacklist evidence

Not yet examined; it is in production. A [read-only diagnostic](compo-blacklist-diagnostic.md) is prepared and tested locally, awaiting the owner's decision to run it. It shows how much evidence exists, how well the registry covers it, and how many past wars still have a roster from the time.

Two earlier read-only exports available locally cover 25 wars across four syncs and contain no blacklist wars.

One limit is already known from the code: war history keeps the match type but **not whether a leader confirmed it** or it was inferred. Past `BL` records must be treated as "recorded as blacklist", not "confirmed".

### 3.2 Public snapshot: non-FWA opponents

Of 469 usable rosters, 69 (15%) faced an opponent outside the FWA catalog. That group **mixes blacklist clans, mismatches and possibly uncatalogued FWA clans**, so it is a weak stand-in. Output and script are in the [methodology](compo-matchmaking-methodology.md).

| Question | Result |
| --- | --- |
| Does total weight matter? | Lighter fifths 14–18% non-FWA, heaviest fifth 10%. Intervals overlap heavily. |
| Does composition matter, at the same total weight? | No clear difference. Strongest leads: a wider gap between 5th and 45th account (discrimination 0.56, interval 0.48–0.65) and more accounts at 130k or less (0.55, 0.47–0.63). 0.50 means no signal. Ten traits were tested, so these are leads only. |
| Do top accounts matter? | No signal (0.50–0.52) |
| Do the same opponents recur? | Mostly not: 63 distinct opponents in 69 wars |
| Do the same clans recur? | Yes. After a non-FWA war, 8 of 23 clans (35%) drew another; after an FWA war, 30 of 193 (16%). One-sided p ≈ 0.03, small sample. |

Something about a clan appears to matter. It could be composition, when it searches, or behaviour.

## 4. How to measure it

### 4.1 Keep the full denominator

For any group of similar rosters, every observed war falls in exactly one class, and the shares add to 100%:

| Class | Evidence |
| --- | --- |
| FWA | Opponent in the FWA catalog |
| Blacklist | Opponent in the registry, or a leader-confirmed `BL` war of ours |
| Mismatch | Leader-confirmed `MM` war of ours |
| Unclassified | Anything else |

Unclassified wars stay in the denominator and are never counted as blacklist or as mismatch. Show them as their own share. The true blacklist share lies between "blacklist" and "blacklist + unclassified"; the true mismatch share between "mismatch" and "mismatch + unclassified".

Across the wider FWA population we will rarely be able to confirm a mismatch, so unclassified will carry most of that uncertainty. Registry coverage determines how useful any of this is.

### 4.2 Rate, not profile

A profile built only from blacklist wars mostly shows where FWA clans are numerous. What matters is the share of wars that were blacklist, among rosters like this one.

### 4.3 The combined view

1. Start from compositions that are FWA-compatible under the normal analysis.
2. For each, show blacklist, mismatch and unclassified shares.
3. Point out those with a higher blacklist share **and** no substantial rise in mismatch + unclassified.

Judge safety by mismatches, not by the FWA share: a blacklist match takes the place of an FWA match, so any rise in one lowers the other.

Invented numbers:

| Roster shape | Wars | FWA | Blacklist | Mismatch | Unclassified | Reading |
| --- | --- | --- | --- | --- | --- | --- |
| X (typical) | 200 | 80% | 10% | 3% | 7% | Baseline |
| Y | 200 | 70% | 18% | 4% | 8% | More blacklist; mismatch + unclassified 10% → 12% |
| Z | 200 | 55% | 20% | 15% | 10% | A little more blacklist than Y, but 25% mismatch + unclassified |

Y is worth showing to leadership. Z is not an improvement. How large a rise is "substantial" is a decision to take when there are real numbers.

### Offline first slice (#2297)

`npm run report:fwa-compo-diff -- --fixture <synthetic-file.json> [--json]` accepts only an explicitly supplied local JSON fixture of type `synthetic-fwa-compo-diff-v1`. The fixture includes a cutoff window, 50 current members and one replacement, a supplied native fixture cohort/bands, an optional sharedTarget (provenance synthetic_fixture, with 50 supported weights), and retained-shaped `sightings`, `observations`, `wars`, and `registryNow` arrays. The fixture builder in `tests/fwaCompoDiff.report.test.ts` demonstrates the shape. This first slice has no database connection, production export, live command, or automatic action.

- A proposed swap must meet the existing provisional Comfortable/Strong FWA guideline, without changing normal Advice ranking. It may cross a total-weight band. Weight stratification is only a control for comparing observed outcome shares: those shares are withheld when the two lineups are in different or unsupported bands.
- The ordinary Advice composition table is reused: weight buckets, Now, Proj (after the swap), Ref (one shared blacklist target), signed Diff (Proj − Ref), and total weight before/after. The same Ref is shown for every clan, independent of weight band. This first slice accepts one explicit fixed synthetic target or reports Ref/Diff unavailable. It does not select a production target. Observed outcome counts are separate.
- Each side uses the same time window, eligible band and shared roster-shape cutoff. Only catalog-side first sightings with all 50 raw defensive weights can be compared. It combines continued sightings using the existing episode model, collapses unique reciprocal pairs and sets aside ambiguities or incomplete evidence. Exclusion counts are side episodes, not new wars.
- Every comparable event is one of FWA, BL, MM or unknown. Contradictory evidence and later-only registry entries stay unknown. Exact-bound recorded BL/MM categories are labeled as recorded, not leader-confirmed. Missing registry or FWA-catalog membership does not imply mismatch. Unknown outcomes remain in the denominator. The two samples can overlap; the report shows how many events they share and does not claim independence or causation.
- Tiny or one-sided samples are explicitly insufficient. The implementation uses an exploratory display floor (at least five comparable episodes, two source clans and two opponents per side, with at least one classified outcome), not a power calculation or readiness gate. Even a larger result is descriptive only: no recommendation, modeled probability, private identifiers or exact timestamps appear in the output.

**Follow-on before optional /compo advice integration:** Review a separately authorized sanitized input against the retained collector contract. Measure usable full rosters, genuine episode deduplication, classification coverage, per-clan/opponent diversity, and effective/cross-slice sample sizes over multiple syncs. Research one shared target from the strongest supported observed blacklist-match rate among FWA-compatible candidates, with coverage/uncertainty review and no increase in apparent mismatch risk; no target is presumed from the first five syncs. Five syncs are a place to begin measuring, not proof that the results are stable. This preview does not exercise live data or validate timing, outcome prediction, safe increases, or any recommended roster changes. Only after review should an opt-in separate blacklisting view (proposed `/compo advice view:blacklist`, distinct from roster-source `mode`) reuse the report and bucket-table contract without adding a button or changing default rendering/recommendation ranking.

### 4.4 Pitfalls

| Issue | Handling |
| --- | --- |
| Timing | Compare wars from the same period; sync grouping is approximate (see the capture plan) |
| Repeated opponents and clans | Limit how much any one contributes; resample by clan when stating uncertainty |
| Sample diversity | Require several distinct clans and opponents before showing a difference |
| Changing rosters and registry | Weight recent wars more; classify at analysis time and note whether an opponent was registered before or after the war |
| Missing weights | Keep the roster and check results with and without |
| Proxy blur | Matching tolerance is wide, so expect modest differences |
| Small samples | Telling 20% from 10% needs on the order of 100 wars per group |

No particular similarity measure or scoring model is committed to.

## 5. `/compo heatmapref mode:blacklist`

Keep it, as a **descriptive** reference: what FWA rosters that met blacklist clans looked like. It is useful before any recommendation is possible, provided it does not read as a target.

Modernised, built from captured sightings:

- Typical composition by total weight, **including 181–190k accounts**, next to all FWA rosters in the same range.
- For each range: blacklist wars, all wars, distinct clans, distinct opponents, unclassified share.
- Period covered and data date. Thin ranges say so instead of showing a composition.

> **Blacklist reference** · 14 Dec – 25 Jan · descriptive, not a target
> 8.2–8.4M: met blacklist in **34 of 310** wars (22 clans, 19 opponents) · 41 unclassified

(Invented figures.)

Until then, the current view should say that it excludes rosters with 181k+ accounts, uses current weights, and rests on only our own wars.

> **Status (milestone 2, implemented in this PR):** the current view now states exactly these limits, its data date (last rebuild, not war dates), and plain confidence labels (Low = thin sample). The modernised sighting-based view above is still not built.

## 6. The other commands

| Command | Default behaviour | Blacklist information |
| --- | --- | --- |
| `heatmapref` | FWA reference | `mode:blacklist` descriptive view |
| `advice` | FWA compatibility | Possibly later: shown on request beside a suggestion. Never reorders suggestions. |
| `state`, `place`, replacements, `fill` | FWA compatibility | None |

The optional detail in `advice` is built only if captured evidence shows differences large enough to matter.

## 7. Adding confirmed opponents to the registry

Proposed, as a small behaviour change needing approval:

- **Trigger:** at war end, the war is `BL` and a leader confirmed it (`CurrentWar.inferredMatchType = false`). Inferred types never register. Implementation must verify no automatic path sets that flag.
- **Add only.** Never overwrite an existing entry or its source, and never reactivate one that was deactivated.
- **Provenance:** source label `confirmed-war:<warId>`; first-seen time from that war.
- **No backfill** from history, because confirmation was not kept.
- **Correction:** an administrator deactivates a wrong entry with the existing import command.

No migration is needed. It reduces manual entry; it does not make the registry complete.

> **Status (milestone 2, implemented in this PR; not merged, deployed or activated):** implemented as specified, after verifying provenance:
>
> - `CurrentWar.inferredMatchType = false` is written only by the `/fwa match` explicit match-type confirmation button (`buildFwaMatchTypeConfirmationUpsertInput`, usable only by the requesting user of a permission-gated command). Every other writer passes through the existing value or defaults to `true`; a changed war identity resets it to `true`. `ClanWarHistory`/`WarLookup` keep no confirmation (the archived `fwa.inferred` is `Boolean(snapshot?.inferredMatchType)`, which reads `false` when no snapshot exists), which is why nothing is backfilled and why the trigger reads the live `CurrentWar` row only.
> - Trigger: `WarEventHistoryService.persistWarEndHistory`, after the archive transaction commits, only when the war-ended event is `BL`, the exact-identity `CurrentWar` row is `BL` with `inferredMatchType === false`, and the call is not a historical recovery. The insert runs in one short transaction that first locks the exact `CurrentWar` row (`SELECT ... FOR UPDATE`; clan, optional guild, start time, opponent; a null `warId` is accepted, a conflicting known one is rejected) and requires it to still be `BL` with `inferredMatchType === false`; a concurrent leader correction either commits first (registration is skipped) or waits until the insert commits. Real-PostgreSQL concurrency tests: `tests/blacklistClan.postgres.test.ts` (env-gated by `BLACKLIST_REGISTRY_PG_TEST_URL`). Failure is logged and never fails the archive.
> - Write: one `createMany({ skipDuplicates: true })` — an existing row (active or deactivated, any source) is never touched. Provenance `sourceLabel = confirmed-war:<warId>`, `firstSeenAt`/`lastSeenAt` = war start.
> - Residual risk: a leader can confirm the wrong type; the registry then gains a wrong entry that an administrator deactivates with `/fwa blacklist-import ... active:false`. The existing entry then stays deactivated.

## 8. Does capture support this?

Yes. The [capture plan](compo-matchup-capture-plan.md) records every observed opponent for every catalog clan with the FWA-side roster, which gives both blacklist wars and the total they come from. It stores facts only, so classification and scoring can change later. No blacklist-specific fields are needed.

It is possible composition turns out to barely affect blacklist matching. Then the descriptive reference is the whole feature.
