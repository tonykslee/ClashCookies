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

### 3. Blacklist profile groups

Caption: guild-configured clan types and recruiting status alongside existing placement facts. This is not a recommendation or applicant preference.

```text
Blacklist

Type A — Swap to war base and attack seriously
North Keep · composition fits · 1 vacancy · accepting recruits

Type B — Help when available, but don't sweat it
Sunset Bridge · composition unknown · vacancies unknown · not accepting recruits

Type C — Prefer a relaxed experience
No clans configured for this type.

Type not configured
River Gate · composition does not fit · 0 vacancies · recruiting not configured
```

This state is covered by `tests/compoPlaceShortlist.test.ts` and
`tests/compoPlace.service.test.ts`. Clan names are synthetic. No applicant identity is available to `/compo place`.

## Behaviour notes

- A verified current opening leads the staff shortlist when the entrant takes the incoming weight bucket to no more
  than one above its reliable target. The view describes the simulated fit change in plain language, including when
  fit is lower. Potential CWL returns do not change today's shortlist or its supporting pages.
- An opening whose current roster, weight, or target evidence is insufficient stays under `Other openings` with the
  known reason. A full clan's replacement shortlist still requires safe filler or positive score evidence.
- The Blacklist page reads only the invoking guild's A/B/C and accepting-recruits profile fields for clans in the
  current placement context. Missing type and recruiting status remain explicitly unconfigured. These facts do not
  alter the existing placement ranking or authorize a join.
