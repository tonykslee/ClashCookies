# Composition tools: intent-first assessment

Date: 2026-12-10 (revision 5). Status: **proposal**. Nothing described here is implemented or deployed. No production data or configuration was changed. Merging this document records the assessment; it does not approve the work in it.

Companion documents: [blacklist targeting](compo-blacklist-targeting.md), [methodology](compo-matchmaking-methodology.md) (rerunnable analysis) and [matchup capture plan](compo-matchup-capture-plan.md) (#2297, competing hypotheses, data needed).

Related: #2113, #2162, #2163, #2164, #2294, #2295, #2296, #2297, #2287.

## 1. Summary

**Objective:** improve FWA matchmaking outcomes and reduce leadership effort. Resembling an average roster is only useful if it serves that.

**We do not need to know Supercell's algorithm to build better tools.** Much of what leadership needs (open slots, allocation of fillers, unknown weights, who could be replaced, how old the data is) does not depend on it.

For the part that does, the **leading hypothesis** from one public sample is that real opponents are unusually alike in the middle of their rosters, roughly the 11th to 40th strongest accounts. A candidate score built on it, the **similar-core model**, counts how many FWA clans have a core like yours:

> **Clan R** · 8.15M · Few potential matches: 21 FWA clans have a similar core (most clans have 40 or more)

It is **not** established as the matchmaking model. Other explanations remain open (section 3.5), it has not been confirmed on independent data, and it should be built as one replaceable scoring function.

Recommended direction:

1. Start capturing real matchups with war-time weights (#2297), using requests the bot already makes.
2. Deliver the improvements that need no matchmaking model (section 9.1).
3. Build the shared engine with a swappable score, and choose the score after testing on captured data.

| Command | Meets its intent today? | Main reason |
| --- | --- | --- |
| `/compo heatmapref` | Mostly | Accurate averages, but no sense of normal variation or data age |
| `/compo state` | Partly | Shows deltas, but not which clan needs attention |
| `/compo advice` | No | Blocked; recommends abstract buckets; shows an unsupported match rate |
| `/compo place` | No | Blocked; ranks on one bucket |
| Replacements | No | Blocked; never calculates what the swap does to the clan |
| `/compo fill` | No | Blocked; allocation defects (reproduced) |

"Blocked" is as recorded in #2162–#2164; production was not checked.

**Not every clan wants an FWA match.** Some target blacklist wars. The [blacklist targeting assessment](compo-blacklist-targeting.md) proposes a saved per-clan target and one shared engine that estimates either outcome, with a strength guard for blacklist clans. Sections 3–6 below describe **FWA targeting**; where they say a change "helps", they mean toward an FWA match.

## 2. What is established, and what is not

| Statement | Status |
| --- | --- |
| Matched clans are closer in total weight than random clans | **Supported** |
| Matched clans are also similar in roster shape, beyond total weight | **Supported** in this sample |
| In current recorded weights, that similarity is concentrated in ranks 11–40 | **Observed** in this sample, consistent across most splits |
| Matchmaking itself weighs ranks 11–40 most | **Hypothesis** |
| The strongest 10 accounts matter disproportionately | **No support found**; a threshold rule or a weak effect cannot be excluded |
| The weakest 10 accounts affect matching | **No evidence** that they do |
| Having more similar clans leads to more FWA matches | **Suggestive only** |
| Following these recommendations improves matching | **Hypothesis**; needs tracking after adoption |

## 3. What the data says about importance

Data: a public FWAStats snapshot (2026-12-10 UTC) with 469 usable 50-player war rosters and **194 matched pairs** where each side's roster names the other. All figures in 3.1–3.4 are produced by the script in the [methodology](compo-matchmaking-methodology.md) unless marked *exploratory*.

### 3.1 Where are real opponents more alike than chance?

Each real opponent was compared with stand-in clans that had the *same total-weight gap*. A ratio below 1.00 means real opponents are more alike at those ranks.

| Ranks (1 = strongest) | Ratio | 95% interval | Reading |
| --- | --- | --- | --- |
| 1–10 | 0.99 | 0.90–1.09 | No different from chance |
| 11–20 | 0.81 | 0.75–0.87 | Clearly more alike |
| 21–30 | 0.76 | 0.72–0.81 | Most alike |
| 31–40 | 0.86 | 0.81–0.90 | More alike |
| 41–50 | 0.98 | 0.92–1.05 | No different from chance |

### 3.2 Which rule best picks out the real opponent?

"Rank" is where the real opponent falls among all candidates: 0.00 is always first, 0.50 is random.

| Similarity rule | Rank |
| --- | --- |
| **Ranks 11–40, compared account by account** | **0.18** |
| Sum of ranks 11–40 | 0.20 |
| Whole roster, account by account | 0.21 |
| Weight buckets, unweighted, top two merged | 0.22 |
| Weight cubed, summed | 0.24 |
| Total weight | 0.26 |
| Total, with the top 20 counted twice | 0.27 |
| Top 20, account by account | 0.31 |
| Weight buckets, unweighted | 0.33 |
| **Weight buckets with increasing multipliers (legacy style)** | **0.37** |
| Weakest 10 only | 0.37 |
| Strongest 10 only | 0.43 |

The lead of the 11–40 rule is larger than sampling noise: against total weight −0.08 (95% −0.10 to −0.06), against merged buckets −0.04 (−0.06 to −0.02), against the whole roster −0.03 (−0.05 to −0.02). The rule was chosen after looking at this data, so these intervals overstate the certainty.

Adding the top 10 to the 11–40 comparison made it steadily worse. *Exploratory:* letting a cross-validated logistic model choose importance by position gave similar results (ranks 11–40 each near 1, ranks 1–10 and 41–50 near 0).

### 3.3 Could something else produce this pattern?

| Possible confounder | What was checked | Result |
| --- | --- | --- |
| **Limited variation at the top** | Random clan pairs differ by 4.6k per account in ranks 1–10 and 10.0–10.9k in ranks 21–40, so the concern is real. Synthetic matchmakers with a known rule were run through the same analysis. | A top-10 preference as strong as the total-weight preference would show a ratio near 0.62 with exact weights and 0.83 with noisy ones. Observed: 0.99. **Limited variation alone is unlikely to hide an effect of that size.** A weaker effect, or a threshold nearly every FWA clan already passes, could be invisible. |
| **Correlated positions** | After removing total weight, ranks 1–10 move with 11–20 (+0.54) and against 31–50 (about −0.5). Synthetic matchmakers using total weight only. | Total-only matching gave 0.99–1.02 everywhere, so correlation does not create the pattern from nothing. It can still blur *which* neighbouring ranks matter; the exact boundaries 11 and 40 mean little. |
| **Current instead of war-time weights** | Cannot be checked. Synthetic runs with added noise and rounding of top weights. | Noise weakens effects, most at the top. **Open**; only captured data resolves it. |
| **Missing and estimated weights** | Restricted to pairs with few or none. | With at most 2 estimates per side (106 pairs): same pattern. With **no** estimates (29 pairs): ranks 1–10 were also alike (0.72). *Exploratory* interval 0.57–0.89. A small subgroup picked from several, and the most important lead against the 11–40 view. |
| **Same clans appearing twice** | Latest war only and previous war only, so each clan appears once. | Same pattern in both. |
| **Total-weight similarity** | Stand-ins match the real total gap; also split into lighter and heavier halves. | Pattern holds. |
| **Stand-ins not searching in the same sync** | Cannot be checked: the snapshot has no war times. Stand-ins come from the same war number, which is not the same sync. | **Open.** If clans searching in different syncs differ systematically, the ratios could be biased either way. |

The synthetic runs are a rough guide. A synthetic matchmaker using ranks 11–40 produced a much weaker pattern (about 0.95) than the real data (0.76–0.86), so their strengths are not calibrated to Supercell's.

### 3.4 Does it predict getting an FWA match?

In 69 of 469 rosters the opponent was not an FWA catalog clan.

| Clans with a similar core | Wars without an FWA opponent |
| --- | --- |
| Most | 11% |
| Second quarter | 15% |
| Third quarter | 15% |
| Fewest | 19% |

The direction is right, but the test is inconclusive (discrimination 0.56, interval 0.48–0.66, where 0.50 is useless). Non-catalog opponents also include deliberate blacklist wars, which blurs the signal.

### 3.5 Competing hypotheses still open

| Hypothesis | For | Against |
| --- | --- | --- |
| **A. Middle-weighted matching** (ranks 11–40) | Best fit to this sample | Selected after seeing the data; one snapshot |
| **B. Whole-roster matching, middle best measured** (top rounded, bottom filled with estimates) | Explains the pattern with no special rule; fits the no-estimates subgroup | Synthetic noise did not produce an effect as concentrated as observed |
| **C. Top roster also weighted** | Leadership experience; no-estimates subgroup | Not visible in the full sample; top-10 rules fit worst |
| **D. Top roster as a gate** (reject large gaps, otherwise ignore) | Consistent with everything observed | Untestable here: no sampled clan tops out below 173k |
| **E. Mostly total weight, shape secondary** | Total weight clearly matters | Shape rules fit better than total alone |

Your 140k-versus-180k example is hypothesis D. The data neither supports nor refutes it.

## 4. The candidate model

### 4.1 Definition

1. Sort a roster by weight. The **core** is ranks 11–40.
2. **Core distance** between two clans is the average weight difference, rank for rank, across the core.
3. A clan is **similar** if its core distance is 4.8k or less. Three quarters of real matched pairs were at least that close; random pairs have a median distance of 7.7k.
4. **Headline:** the number of similar FWA clans. Across 253 clans the 10th percentile is 20, the 25th is 43 and the median is 77.

| Similar clans (of ~250) | Label |
| --- | --- |
| 43 or more | Plenty |
| 20–42 | Few |
| Under 20 | Very few |

5. **Ranking changes:** use a smooth version of the count (each reference clan contributes more the closer it is) and compare *proportional* gain, so going from 21 to 26 matters more than 116 to 120.

Counts scale with the size of the reference population, so thresholds should be expressed as shares and re-derived on production data. The figures in sections 4 and 5 are *exploratory*: they come from one-off scripts that are not in the methodology.

### 4.2 Why this fits the objective

| Problem in earlier approaches | How this handles it |
| --- | --- |
| Bucket edges (180k vs 181k) | Uses actual weights |
| Targets jump between 100k bands | No bands |
| An average roster is smoother than any real clan | Compares with real clans, so several common styles can all score well |
| "How far off is too far?" | The count is already relative to real variation |
| Hand-set multipliers | One definition of "core", checked against real matchups |
| Hard to explain | "N clans could look like us" |

### 4.3 How reliable are its suggestions?

The best swap was chosen using one random half of the clans and judged using the other.

| Model | Best gain kept | Harmful suggestions |
| --- | --- | --- |
| **Similar-core** | **91%** | **1%** |
| Buckets, unweighted, top two merged (revision 2) | 82% | 5% |
| Buckets with increasing multipliers (legacy style) | 69% | 6% |

Changing the smoothing setting across a 2.5× range kept 92–97% agreement on the leading suggestion, so the result does not hinge on that constant.

### 4.4 Weaknesses

- **Blind to the top 10 and bottom 10 by design.** Under hypothesis C or D (section 3.5) it under-rates that risk. Show a warning when a roster's top 10 falls outside what similar clans have.
- It can suggest replacing a strong account with a weaker one to reach a more common shape. That is about matching, not war strength, and must be labelled.
- It assumes the clans in the reference resemble the clans searching at the same time.
- Less familiar than a Town Hall bucket table.

### 4.5 Alternatives considered

| Approach | Verdict |
| --- | --- |
| Legacy weighted buckets | Weakest at explaining matches; none of 253 real clans would score "healthy" against the live targets |
| Unweighted buckets, top two merged | Reasonable fallback; edge artifacts remain (see clan S below) |
| Nonlinear weight multipliers | Small gain over total weight only |
| Separate top-of-roster evaluation | Keep as a warning, not a score |
| Compare sorted roster with an average curve | Good, but still compares with one average |
| Penalties from population variance | Measures how rare a deviation is, not how much it matters for matching |
| Logistic model with many features | Used to test importance; unnecessary in the product |
| Machine learning | Not justified with a few hundred pairs |

## 5. Worked examples

Four real clans, anonymised. Weights shown at ranks 1 / 10 / 20 / 30 / 40 / 50. A typical clan near 8.15M is 187 / 179 / 175 / 164 / 148 / 116.

| Clan | Total | Ranks 1/10/20/30/40/50 (k) | Legacy-style score | Bucket players-different | Similar clans |
| --- | --- | --- | --- | --- | --- |
| P | 8.182M | 180/179/176/164/149/127 | 91 | 1.6 | **116 Plenty** |
| Q | 8.127M | 187/187/171/160/146/116 | 76 | 2.3 | **88 Plenty** |
| R | 8.152M | 187/186/183/174/143/55 | 182 | 13.8 | **21 Few** |
| S | 8.216M | 190/180/170/160/150/30 | 89 | 13.0 | **96 Plenty** |

**S shows a bucket problem.** S records many weights as round numbers: fourteen at exactly 170k, nine at 150k, seven at 160k. Each sits on the top edge of a bucket, so bucket methods report a very unusual clan. Its core is ordinary. *Revision 2 of this report wrongly described S as unusual.*

**Same total, different shape** (variations of Q, 8.127M):

| Roster | Legacy-style | Bucket diff | Similar clans |
| --- | --- | --- | --- |
| Q as it is | 76 | 2.3 | 88 |
| Ten strong accounts 12k weaker, ten weakest 12k stronger | 55 (says better) | 5.3 (says worse) | 92 (no real change) |
| Middle flattened: ranks 11–25 down 10k, 26–40 up 10k | 122 | 11.7 | 57 |
| No strong accounts: all fifty between 158k and 167k | 267 | 35.4 | 3 |

The second row is where the models disagree, and where the top-account hypotheses would be tested. The last row is a related case that the data can speak to: a roster with no strong accounts at all scores very poorly, because its whole shape differs.

**Advice for R**

> **Few potential matches:** 21 similar clans. Your core is much stronger than usual and your weakest accounts are very low.
> Best changes:
> - Replace a 185k account with about 156k → 33 similar clans
> - Replace a 185k account with about 166k → 29
>
> Four such changes would reach 64. *These reduce war strength.*

The legacy-style and bucket models would instead replace a 79k account (reaching 27 and 32). Under the evidence in section 3, changing a bottom account matters little unless it shifts the core.

**Advice for P and S**

> **No change needed.** You already have plenty of similar clans.

For P, the legacy-style score would suggest replacing a 179k account with 122k, which reduces similar clans from 116 to 108.

**Placement, all four clans full**

| Account | 1st | 2nd | 3rd | 4th |
| --- | --- | --- | --- | --- |
| 156k | R: 21 → 33 | Q: 88 → 88 | P: 116 → 116 | S: 96 → 93 |
| 176k | R: 21 → 26 | Q: 88 → 97 | S: 96 → 103 | P: 116 → 120 |

> **156k:** join R. No other clan benefits.
> **176k:** R benefits most proportionally; Q is close.

## 6. Assessment by command

### 6.1 `/compo heatmapref`

**Meets intent:** mostly. **Weaknesses:** averages only; no data date or age; thin bands move by up to 5–8 slots when half the sample is removed (#2294); exposes generation ids and policy versions; manual refresh (#2296).

**Recommend:** keep the familiar bucket table as description, with normal ranges, "data as of <date>" and plain confidence labels. Add the typical core by total weight. Say clearly that it describes the population and is not the scoring rule.

### 6.2 `/compo state`

**Meets intent:** partly. **Weaknesses:** dense delta grid, no status or ranking; several reference modes in one long header; ACTUAL and WAR include clans differently; vacancies are filled with ideal accounts before scoring; ACTUAL depends on a membership table with two writers (#2287 A4).

**Recommend:** one line per clan, fewest potential matches first, with total weight, similar-clan count, vacancies, unknown weights and any top-10 warning. Bucket grid behind a button. A WAR clan that can't be evaluated still appears, with the reason.

### 6.3 `/compo advice`

**Meets intent:** no. **Weaknesses:** abstract "TH14 → TH17" actions; additions only under 50 members; compares scores across bands; recommends even when nothing improves; shows a "Matchrate" from an unexplained constant (score × 0.0018); four views of internal metrics.

**Recommend:** where you are; up to three changes with before → after, naming real members; "no change needed" when that is true.

### 6.4 `/compo place`

**Meets intent:** no. **Weaknesses:** ranks on one bucket; never calculates the resulting roster.

**Recommend:** simulate joining each clan (full clans with their best replacement) and rank by proportional gain. "No clan benefits" is a valid answer.

### 6.5 Replacements

**Meets intent:** no. **Weaknesses:** never calculates the swap; changes that do nothing are mixed with ones that help.

**Recommend:** show composition effect and leadership signals (filler, last seen, missed wars, violations, unlinked) as separate columns. Many members have a similar effect, so leadership signals usually decide. Never act automatically.

### 6.6 `/compo fill`

**Meets intent:** no. Three defects reproduced with the real planner code:

| Scenario | Result |
| --- | --- |
| A full clan has 10 surplus TH17s; another is short 2 | Nothing moves; fillers inside tracked clans are in practice never usable |
| A clan's low-end slots are held by TH12s | Still sees a TH13 shortfall, because low targets are combined into TH13 |
| One clan has 3 open slots, another 1; the only filler fits the second | The first takes it anyway |

**Recommend:** fill open slots first, then improve potential matches across the alliance, then minimise transfers. Search by repeatedly applying the best single move or **pair of moves**, so "move X's filler to Y and backfill X" can be found. In revision 2's simulation this found the best plan in 93–95% of cases in about 0.3 s, against 10–47% for one move at a time. That test used the bucket score and should be repeated with this one.

A practical consequence of section 3: a filler that lands in a clan's weakest 10 barely affects matching. For most low fillers the job is simply to reach 50; placement matters when a filler is strong enough to enter a core.

## 7. Evolving with better evidence

The [capture plan](compo-matchup-capture-plan.md) lists what to collect, which hypothesis each item tests, and the tests to be fixed before the data arrives.

An independent confirmation was proposed as a second public snapshot. **It should not be taken the same way:** fwastats.com's `robots.txt` disallows `/Clan/`, which the first snapshot used (see the methodology). Production already holds retained war-roster observations; a read-only export of those is a possible substitute, with its own limits, and needs owner authorization.

Score parameters are stored with a version and re-fitted offline. A new version is adopted only if it predicts held-out matchups better, and only with owner approval. Commands do not change. Whether recommendations *improve* matching can only be shown by tracking clans before and after they act on them.

## 8. Architecture

```
FWA feeds ──► published reference (one generation: each clan's sorted weights, date,
                                   plus bucket averages for display)
                                  │
membership (one authority) ──┐    │        parameters (versioned)
weights (one resolver) ──────┼──► snapshot ──► evaluate(roster)
                             │                 simulate(roster, changes)
                             │                 allocate(alliance, fillers)
                             │                           │
              heatmapref · state · advice · place · replacements · fill
```

- Cost is small: one comparison is about 400 clans × 30 numbers.
- The score is one replaceable function, so evidence can change it without changing commands.
- The engine takes plain weights and never reads the database, so it **can be built and tested independently of #2287**. Live use needs Thread 3's membership authority (A3, A4) and weight resolver (D5/D18).
- The published generation currently stores only whole-number bucket targets. It needs each contributing clan's sorted weights, either read through its lineage or stored with it (likely an additive migration).
- Unknown weights: evaluate plausible low and high values. Give the recommendation if both agree; otherwise name the weight to collect. Unknown never becomes zero.
- One reference generation per response. Recommendations are read-only. Existing permissions and infrastructure are unchanged.

Removable once consumers move: the legacy rebuild and its modes, both bucket calculation profiles, per-bucket penalties, the "healthy ≤ 10" limit, the match rate estimate, extra advice views, spreadsheet-era dead code and the Google Sheet read in `/fwa match`.

## 9. Roadmap

### 9.1 Can proceed without a matchmaking model

| Improvement | Value | Depends on |
| --- | --- | --- |
| Capture matchups | Starts the evidence clock; every week of delay is lost data | Owner approval (migration) |
| Fix the three `fill` allocation defects; fill open slots first, then minimise transfers; search pairs of moves | Direct reduction in manual work | Pure planner changes now; live use needs `fill` unblocked (#2164) |
| `state`: show facts leadership acts on (members, open slots, total weight, unknown weights, data age), clans needing attention first | Clear overview without a score | Membership authority for ACTUAL (#2287) |
| "Weights to collect" list: unknown or old weights that affect a decision | Improves every later calculation | Weight resolver (#2287) |
| Replacement candidates by leadership signals (filler, inactivity, missed wars, unlinked) | Most replacement decisions are made on these | Existing data |
| Remove the unsupported "Matchrate" from `advice` | Stops a misleading number | Nothing |
| `heatmapref`: data date, normal ranges, plain confidence labels | Honest reference | Nothing |
| Engine interface with a swappable score, with tests | Lets scores be compared and replaced | Nothing |

### 9.2 Needs a score

Ranking advice and placement suggestions, and choosing between fill plans that fill the same slots.

If these are wanted before evidence arrives, one cautious option is to recommend a change only when the candidate scores (ranks 11–40, whole roster) agree it helps, label it experimental, and otherwise say no clear improvement. This option has not been tested.

### 9.3 Sequence

| Step | Work | Issues | Depends on |
| --- | --- | --- | --- |
| 1 | Matchup capture (serves FWA and blacklist targeting) | #2297 | Owner approval |
| 2 | Per-clan target setting, results by match type, strength guard | New, under #2113 | Owner approval |
| 1 (parallel) | `fill` planner fixes, `Matchrate` removal, `heatmapref` labels | #2164, #2162 | Nothing |
| 1 (parallel) | Membership authority and weight resolver | #2287 | Thread 3 |
| 2 | Engine with swappable score | New, under #2113 | Nothing |
| 3 | Facts-first `state` | #2162 | Membership authority |
| 4 | First test of hypotheses on captured data | #2297 | About 4–6 weeks of capture |
| 5 | Publish per-clan sorted weights; choose a score | New | 2, 4 |
| 6 | Restore `advice`, `place`, replacements, `fill` ranking | #2162–#2164 | 5 |
| 7 | Scheduled reference rebuild with gates | #2296 | 5 |
| Later | Re-fit score; better missing-weight estimates | #2297, #2295 | Data |

#2162–#2164 currently read as "restore"; their acceptance criteria should become "rebuild on the shared engine".

## 10. Decisions that need the owner

| # | Decision | Recommendation |
| --- | --- | --- |
| 1 | Authorize #2297 capture, including an additive migration and keeping the data indefinitely? | Yes |
| 2 | Start the model-independent improvements in 9.1? | Yes |
| 3 | Authorize a read-only production export to test the hypotheses sooner? | Yes |
| 4 | Show experimental recommendations before evidence arrives? | Decide after the first captured-data test |
| 5 | May advice suggest replacing strong accounts with weaker ones? | Show it, clearly labelled |
| 6 | May the provisional reference drive recommendations? | Yes, with confidence labels, a maximum age and rollback |
| 7 | Should fill reach 50 even if matching gets worse, and may it move registered fillers between our clans? | Yes to both; show the cost |
| 8 | Advise when some weights are unknown? | Yes, stating the uncertainty |

## 11. Method and limitations

- Code was read on `feature/parallel-lifecycle-ci` (39fa0cc6); the composition command, services and helpers are unchanged on `dev` at 06cba12f.
- Experiments used a one-off public FWAStats snapshot taken during Clan War League. It under-represents clans in CWL, differs from the 394-clan production population, and shows current rather than war-time weights. Missing weights were interpolated.
- 194 matched pairs; each was evaluated from both sides, with resampling by pair.
- The 11–40 definition was chosen after looking at this data. Cross-validation with fitted position weights reached the same result, but only independent data can rule out over-fitting.
- "Legacy-style score" applies increasing multipliers to seven weight groups against census averages. It represents the approach, not an exact replay of production code.
- Matching evidence is correlational. None of it demonstrates that changing a roster changes outcomes.
- The matching analysis can be rerun from the methodology document. The snapshot itself is not in the repository. Worked examples, simulations of suggestion quality and the fill search comparison used one-off scripts that are not included.
- The `fill` defects were reproduced with the real planner code. No test suite was run and no Discord output was inspected.
