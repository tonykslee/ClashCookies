# `/compo advice`

- **Audience / permissions:** unchanged `/compo` permissions; Refresh, More Details, the clan selector and the target-band
  selector are requester-only.
- **Issue:** [#2162](https://github.com/tonykslee/ClashCookies/issues/2162) Phase 4D.
- **Status:** implemented, not production verified or accepted in Discord. **Spotlight:** draft.
- **Invocation:** `/compo advice tag:<tracked-clan> [mode:actual|war]`

## Screenshot plan

No captures exist yet and `/example` is not implemented. The text below is **SYNTHETIC** output of the real renderer for
invented rosters and a 393-roster invented reference. It is not a Discord capture and says nothing about real
matchmaking. Capture real images in Discord (desktop and mobile, to check the table width) and crop or replace player
names.

Controls under the reply: `Refresh Data` and `More Details`, the clan selector, the target-band selector (ACTUAL with a
usable reference) and `Post to Channel`.

### 1. Full roster with near-identical replacement candidates

Caption: three similar heavy accounts read as one bucket swap, with the combined second step.

```text
Demo Clan (#PYLQ) - ACTUAL

Composition health
Members 50/50 · total 8.53M
**Comfortable** — similar to **95** of 393 reference clans (24.1%)

Composition vs 8.50–8.60M reference
Bucket Now  Ref Diff
TH19     3    0   +3
TH18    29   34   -5
TH17     8    6   +2
TH16     3    4   -1
TH15     4    4    0
TH14     3    2   +1
<=TH13   0    0    0

Replacements
• **1× TH19 → TH12**: 107 similar (27.2%), total 8.46M
• **2× TH19 → TH12**: 119 similar (30.2%), total 8.38M
Each line is the complete set of swaps, not an extra one.
Weight buckets. Simulated with specific accounts; others in a bucket can differ.

Reference data: Dec 10, 2026 · 3 day(s) old · valid for 14 days
393 clans · 7.017–8.719M · not a matchmaking probability
```

More Details (private to the requester):

```text
Demo Clan (#PYLQ) - ACTUAL - Details

Composition health
Members 50/50 · total 8.53M
**Comfortable** — similar to **95** of 393 reference clans (24.1%)

Scores
Current roster: relative score 0.243 · total 8.526m (+539k vs typical) · top-10 average 181.8k (+4.2k)

Recommended swaps, exact
1. **Demo 1** (187k) → ~116k — 107 similar, score 0.264
2. **Demo 2** (186k) → ~116k — 119 similar, score 0.287

Other tested single swaps (each alone)
• **Demo 1** (187k) → ~116k — 107 similar, score 0.264
• **Demo 10** (180k) → ~116k — 107 similar, score 0.264
• **Demo 2** (186k) → ~126k — 107 similar, score 0.264

Roster evidence
Unknown 0 · outside supported ranges 0 · fallback 0 · deferred 0
Rushed: 4
[FWA Stats](https://fwastats.com/Clan/PYLQ/Weight)

Reference and health guide
Data date Dec 10, 2026 · published Dec 10, 2026
Health by similar share: Strong ≥30% · Comfortable ≥17% · Caution ≥8% · Concern below that
Exploratory and relative to other reference clans; not a mismatch probability or a rule.
```

### 2. Incomplete clan with an automatic projected band

Caption: what to recruit, and how the finished roster compares with its projected weight band.

```text
Demo Clan (#PYLQ) - ACTUAL

Composition health
Members 44/50 (6 open) · total 7.23M
**Strong** once filled (projected) — similar to **143** of 393 reference clans (36.3%)

Composition vs 7.90–8.00M reference
Now 7.23M → projected 7.97M
Bucket Now Proj  Ref Diff
TH18    16   16   17   -1
TH17    14   14   13   +1
TH16     9    9    6   +3
TH15     4    4    5   -1
TH14     1    1    4   -3
<=TH13   0    6    5   +1

Recruit 6
**4× TH13 · 2× TH12**
Projected total 7.97M, similar to **143** of 393 reference clans (36.3%)
Weight buckets, not town halls. Refresh after anyone joins.

Reference data: Dec 10, 2026 · 3 day(s) old · valid for 14 days
393 clans · 7.017–8.719M · not a matchmaking probability
```

### 3. Manual target band

Caption: plan into a lighter band on purpose.

```text
Demo Clan (#PYLQ) - ACTUAL

Composition health
Members 50/50 · total 8.53M
**Comfortable** — similar to **95** of 393 reference clans (24.1%)

Composition vs 8.30–8.40M reference
Now 8.53M → projected 8.39M
Bucket Now Proj  Ref Diff
TH19     3    1    0   +1
TH18    29   29   29    0
TH17     8    8    7   +1
TH16     3    3    5   -2
TH15     4    5    3   +2
TH14     3    3    4   -1
<=TH13   0    1    2   -1

Target 8.30–8.40M
Weight change needed: -126k or more
Replace (all together): **1× TH19 → TH15 · 1× TH19 → TH10**
Result: 8.39M, similar to **119** of 393 reference clans (30.2%) — Strong

Reference data: Dec 10, 2026 · 3 day(s) old · valid for 14 days
393 clans · 7.017–8.719M · not a matchmaking probability
```

### 4. Conditional or unavailable evidence

Caption: advice says when it rests on a weaker weight, and when it cannot speak.

```text
Demo Clan (#PYLQ) - ACTUAL

Composition health
Members 50/50 · total 8.53M
**Comfortable** (conditional) — similar to **95** of 393 reference clans (24.1%)

Composition vs 8.50–8.60M reference · conditional
Bucket Now  Ref Diff
TH19     3    0   +3
TH18    29   34   -5
TH17     8    6   +2
TH16     3    4   -1
TH15     4    4    0
TH14     3    2   +1
<=TH13   0    0    0

Replacements · conditional
• **1× TH19 → TH12**: 107 similar (27.2%), total 8.46M
• **2× TH19 → TH12**: 119 similar (30.2%), total 8.38M
Each line is the complete set of swaps, not an extra one.
Weight buckets. Simulated with specific accounts; others in a bucket can differ.

Check before acting
1 lower-confidence fallback weight(s); advice using them is conditional.

Reference data: Dec 10, 2026 · 3 day(s) old · valid for 14 days
393 clans · 7.017–8.719M · not a matchmaking probability
```

```text
Demo Clan (#PYLQ) - ACTUAL

Composition health
Members 50/50 · total 8.00M
**UNKNOWN** — no usable reference.

Composition
Bucket Now  Ref Diff
TH18    16    ?    ?
TH17    14    ?    ?
TH16     9    ?    ?
TH15     4    ?    ?
TH14     3    ?    ?
<=TH13   4    ?    ?

Advice unavailable
Composition advice has not been enabled by an operator.
```

For a confirmed, full ACTUAL roster with 1–3 truly unknown weights, automatic advice matches the known weights to the
five nearest reference rosters and derives low, middle and high anonymous estimates from their unmatched positions.
It reports the plausible weight and total ranges without assigning a weight or Town Hall to any player. A conditional
comparison is shown only against a supported band covering the whole plausible total range. Recruitment or replacement
advice is shown only when it stays the same across the low, middle and high estimates; a player with an unknown weight
is never recommended for replacement. Four or more unknown weights, an unconfirmed roster, unavailable reference
evidence, and manual-band planning remain unscored.

### 5. WAR mode

Caption: the persisted war roster against its band; no recruitment or swaps.

```text
Demo Clan (#PYLQ) - WAR

Composition health
War positions 50/50 · total 8.00M
**Strong** — similar to **143** of 393 reference clans (36.3%)

Composition vs 7.90–8.00M reference
Bucket Now  Ref Diff
TH18    16   17   -1
TH17    14   13   +1
TH16     9    6   +3
TH15     4    5   -1
TH14     3    4   -1
<=TH13   4    5   -1

Planning
Recruitment and replacement advice is in ACTUAL mode.

Reference data: Dec 10, 2026 · 3 day(s) old · valid for 14 days
393 clans · 7.017–8.719M · not a matchmaking probability
```
