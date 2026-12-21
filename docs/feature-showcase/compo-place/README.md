# `/compo place`

- **Audience / permissions:** unchanged `compo:place`; the replacement drill-down is ephemeral and requester-only.
- **Issue:** [#2163](https://github.com/tonykslee/ClashCookies/issues/2163) Phase 4B.
- **Status:** implemented, not production verified, recommendations disabled by default. **Spotlight:** draft.
- **Invocation:** `/compo place weight:<value>`

## Screenshot plan

No captures exist yet and `/example` is not implemented. The text below is **SYNTHETIC** output of the real renderer for
invented rosters and a small invented reference.
It is not a Discord capture and says nothing about real matchmaking. Capture real images only after activation is
separately approved, and crop or replace player names in the drill-down.

### 1. Ranked placement

Caption: private shortlist, verified vacancies ahead of safe fillers. Score is relative similarity, not an in-game matching probability.

```text
145,000 | TH15

Best options
North Keep | 1 open | TH15 10/12 | fit unchanged
Sunset Bridge | Player 135 #P008029 | same-band filler | fit unchanged
Sunset Bridge | Player 136 #P008080 | same-band filler | fit unchanged
```

This is the synthetic command fixture run through both `/compo place` and `/find-clan`
(`tests/compoPlace.service.test.ts`). `Show replacements` keeps the private, filterable details and additional names.

### 2. Recommendations unavailable

Caption: facts stay visible when the reference cannot be used.

```text
Not enough evidence to say whether a clan suits this account. Factual observations are still shown.

Recommendations unavailable
Composition recommendations have not been enabled by an operator.
```

## Behaviour notes

- A clan "fits" through an open slot when the best completion that includes the account keeps at least 90% of the best
  completion without it (the shared `completion-v1-provisional` ratio). The score compares ranks 11-40, so an account that
  lands below that core changes little and can still fit.
- A full clan "fits" only when at least one single swap raises its score.
- An open slot is shown under `Open slots — conditional` when CWL returners could not be checked, an absent home member has no
  current live observation, returners would take the slot or make the account a weaker fit, or a weight is a fallback.
