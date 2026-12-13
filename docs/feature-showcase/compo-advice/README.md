# `/compo advice`

- **Audience / permissions:** unchanged `/compo` permissions; refresh and clan selector are requester-only.
- **Issue:** [#2162](https://github.com/tonykslee/ClashCookies/issues/2162) Phase 4A.
- **Status:** implemented, not production verified, advice disabled by default. **Spotlight:** draft.
- **Invocation:** `/compo advice tag:<tracked-clan> [mode:actual|war]`

## Screenshot plan

No captures exist yet and `/example` is not implemented. The text below is **SYNTHETIC** output of the real renderer for
invented rosters and a 120-roster invented reference (`tests/compoAdvice.scenarios.test.ts` reproduces the scenarios).
It is not a Discord capture and says nothing about real matchmaking. Capture real images only after activation is
separately approved, and crop or replace player names.

### 1. Normal recruitment advice

Caption: what to recruit next, and what the finished roster could look like.

```text
Demo Clan (#PYLQ) - ACTUAL

Roster facts
Members: 44 / 50 (6 vacancies)
Roster weight total (known weights): 7,228,000
Weight bands: TH18 16 · TH17 14 · TH16 9 · TH15 4 · TH14 1 · <=TH13 0
Weights: unresolved 0 · outside supported ranges 0 · fallback 0 · deferred 0
Rushed: 14

Current score
Not scored. The roster has 6 vacancies, so it has no score of its own yet.

Recruitment priorities (6 to add)
1. **TH13 weight** 121k-130k — 3 in the best plan (0-5 across tested ones)
2. **TH12 weight** 111k-120k — 3 in the best plan (0-4 across tested ones)
Other acceptable mixes also use: TH18 weight, TH14 weight, TH11 weight, TH10 weight
From tested combinations only; refresh after anyone joins.

Projected completion (hypothetical)
Add 3× TH13 weight (126k-129k), 3× TH12 weight (115k-119k)
Would total 7.964m and be similar to 44 of 120 reference rosters (relative score 0.358)
Or 1× TH14 weight (131k), 2× TH13 weight (126k-130k), 3× TH12 weight (115k-119k) — total 7.966m, similar to 44
Or 1× TH14 weight (134k), 3× TH13 weight (121k-127k), 2× TH12 weight (114k-119k) — total 7.967m, similar to 44
Or 5× TH13 weight (121k-130k), 1× TH12 weight (115k) — total 7.969m, similar to 44

Reference
Age 2 day(s), limit 14
Coverage: 120 real rosters from other clans, totals 7.055m-8.662m
Provisional relative similarity. Not a matchmaking probability or a restriction.
```

With home members recently seen in a CWL clan, an additional `If CWL returners come back (hypothetical)` field shows
what would still be needed.

### 2. Full roster replacement advice

Caption: which single swaps would move a full roster closer to real reference rosters. Private response:

```text
Current score (factual)
Similar to 34 of 120 reference rosters (relative score 0.290)
Total 7.527m (-467.5k vs typical) · top-10 average 172.9k (-5k)

Replacement options
• Replace **Demo 26** (90k) with a TH18-weight account (~177k): total 7.614m, similar 34 → 37, score 0.290 → 0.321
• Replace **Demo 50** (122k) with a TH18-weight account (~177k): total 7.582m, similar 34 → 37, score 0.290 → 0.321
• Replace **Demo 49** (127k) with a TH18-weight account (~177k): total 7.577m, similar 34 → 37, score 0.290 → 0.321
Each swap is tested on its own, not combined. Ranked by score; the similar count can move differently.

Reference
Age 2 day(s), limit 14
Coverage: 120 real rosters from other clans, totals 7.055m-8.662m
Provisional relative similarity. Not a matchmaking probability or a restriction.
```

The same swaps in a `visibility:public` response name no player:

```text
Replacement options
• Replace one member (90k) with a TH18-weight account (~177k): total 7.614m, similar 34 → 37, score 0.290 → 0.321
• Replace one member (122k) with a TH18-weight account (~177k): total 7.582m, similar 34 → 37, score 0.290 → 0.321
• Replace one member (127k) with a TH18-weight account (~177k): total 7.577m, similar 34 → 37, score 0.290 → 0.321
Each swap is tested on its own, not combined. Ranked by score; the similar count can move differently.
```

### 3. Unavailable and conditional evidence

Caption: advice says when it cannot speak, and when it rests on a weaker weight.

```text
Advice unavailable
Composition advice has not been enabled by an operator.
```

```text
Current score
Not scored. 1 weight(s) are not confirmed.

Conditional weights
Lower-confidence fallback weights are assumed for: Demo 4
Anything marked conditional depends on them being right.

Replacement options · conditional
With those weights assumed, the roster would be similar to 44 of 120 reference rosters (relative score 0.358)
• Replace **Demo 32** (160k) with a TH12-weight account (~116k): total 7.954m, similar 44 → 42, score 0.358 → 0.366
• Replace **Demo 34** (159k) with a TH12-weight account (~116k): total 7.955m, similar 44 → 42, score 0.358 → 0.366
• Replace **Demo 30** (162k) with a TH12-weight account (~116k): total 7.952m, similar 44 → 43, score 0.358 → 0.365
Each swap is tested on its own, not combined. Ranked by score; the similar count can move differently.
```

A WAR roster whose summary and member rows disagree shows its facts and `Not scored. The war roster summary and its
member rows disagree. Refresh the data first.`
