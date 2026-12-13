# `/compo fill`

- **Audience / permissions:** unchanged `compo:fill`; paging is requester-only.
- **Issue:** [#2164](https://github.com/tonykslee/ClashCookies/issues/2164).
- **Status:** implemented, not production verified, recommendations disabled by default. **Spotlight:** draft.
- **Invocation:** `/compo fill`

## Screenshot plan

No captures exist yet and `/example` is not implemented. The text below is **SYNTHETIC** output of the real renderer for
invented rosters and a small invented reference (links shortened to their labels, pages joined). Reproduce it with
`COMPO_FILL_PRINT=1 npx vitest run tests/compoFill.scenarios.test.ts`. It is not a Discord capture and says nothing
about real matchmaking. Capture real images only after activation is separately approved, and crop or replace names.

### 1. Fills and one transfer/backfill pair

Caption: vacancies are filled first; a tracked account moves only with its backfill.

```text
Clans under 50: 2 | Open slots: 4 | Available fillers: 5 | Recommended moves: 5 | Left open after moves: 0 | Member list unproven: 1 clan(s), vacancies not counted

Recommended Moves
Charlie #CHARLIE 50/50
→ 50/50 after moves · best projected score 0.977 → 1.000
— | Synthetic One (#FILL1) | 145k | ⚜️ outside tracked clans | ↔ Pair #4 step 2, backfills: Synthetic Tracked → AL

Recommended Moves
Alpha #ALPHA 49/50
→ 50/50 after moves · best projected score 1.000 → 1.000
— | Synthetic Tracked (#Q00Y) | 175k | ⚜️ Charlie | ↔ Pair #4 step 1, opens a slot, then: Synthetic One → CH

Recommended Moves
Bravo #BRAVO 47/50
→ 50/50 after moves · best projected score 1.000 → 1.000
— | Synthetic Two (#FILL2) | 160k | ⚜️ outside tracked clans
— | Synthetic Three (#FILL3) | 150k | ⚜️ outside tracked clans
— | Synthetic Five (#FILL5) | 140k | ⚜️ outside tracked clans

Remaining Open Slots
Delta #DELTA member total UNKNOWN | member list not proven current

Filler Summary
Unavailable Fillers: 1
• 1 × clan membership unknown

Reference
Age 2 day(s), limit 14. Scores are provisional relative similarity, not a matchmaking probability; weight ranges are a guide, not a restriction.
Nothing is moved automatically. Refresh after real moves so the plan is recalculated.
```

### 2. Recommendations unavailable

Caption: facts stay visible and nothing is planned.

```text
Clans under 50: 2 | Open slots: 4 | Available fillers: 4 | Recommended moves: 0 | Left open after moves: 4 | Member list unproven: 1 clan(s), vacancies not counted

Recommendations unavailable
Composition recommendations have not been enabled by an operator.

Remaining Open Slots
Delta #DELTA member total UNKNOWN | member list not proven current
Alpha #ALPHA 49/50 | 1 open slot
Bravo #BRAVO 47/50 | 3 open slots

Filler Summary
Unused Available Fillers: 4
Unavailable Fillers: 2
• 1 × clan membership unknown
• 1 × their clan cannot be compared
```

## Behaviour notes

- "Best projected score" is the best 50-account completion reachable before and after the moves. It can fall slightly when
  a filler is not the ideal weight: reaching 50 comes first.
- A clan left short lists what it still needs as weight-band counts with approximate ranges, not exact required weights.
- Weight bands are defensive-weight ranges, not town halls.

## Allocation benchmark

`COMPO_FILL_BENCHMARK=1 npx vitest run tests/compoFillAllocation.benchmark.test.ts` measures the pure allocation on
synthetic alliances (no database or Discord), paced as the service paces it. One developer-workstation run, 2026-12-13;
timings are machine-dependent. "Longest block" is the longest gap between event-loop turns.

| Case (400 reference rosters unless noted) | Total | Longest block | Moves / pairs |
| --- | --- | --- | --- |
| 8 clans, 1 vacancy each, 20 fillers | 0.12 s | 31 ms | 8 / 0 |
| 8 clans, 1-15 vacancies, 60 fillers | 1.6 s | 23 ms | 47 / 3 |
| 8 clans, 15 vacancies each, 130 fillers | 3.6 s | 26 ms | 115 / 5 |
| 15 clans, 1-15 vacancies, 120 fillers | 4.9 s | 25 ms | 96 / 16 |
| 8 clans, 15 vacancies, 30 fillers | 1.6 s | 22 ms | 22 / 2 |
| 8 clans, 1-15 vacancies, 100 references | 0.4 s | 22 ms | 48 / 4 |

Loading and verifying the reference from the database is not part of these figures. A page change loads and verifies it
again but does not recalculate while the records and reference are unchanged; a new command or `Refresh Data` always
does.
