# `/compo place`

- **Audience / permissions:** unchanged `compo:place`; the replacement drill-down is ephemeral and requester-only.
- **Issue:** [#2163](https://github.com/tonykslee/ClashCookies/issues/2163) Phase 4B.
- **Status:** implemented, not production verified, recommendations disabled by default. **Spotlight:** draft.
- **Invocation:** `/compo place weight:<value>`

## Screenshot plan

No captures exist yet and `/example` is not implemented. The text below is **SYNTHETIC** output of the real renderer for
invented rosters and a small invented reference (`tests/compoPlacement.scenarios.test.ts` reproduces the scenarios).
It is not a Discord capture and says nothing about real matchmaking. Capture real images only after activation is
separately approved, and crop or replace player names in the drill-down.

### 1. Ranked placement

Caption: open slots first, then full clans where one swap helps.

```text
Weight: 155,000
Weight band: TH16

Factual observations
WF — 50/50 · observed 9 TH16-weight · source <relative time>
ST — 50/50 · observed 10 TH16-weight · source <relative time>
OS — 49/50 · observed 9 TH16-weight · source <relative time>
SL — member list stale · 50 rows on record · current total UNKNOWN · observed 10 TH16-weight (not complete) · source <relative time>

Open slots — nobody has to leave
1. OS — 1 open · best projected score 1.000 → 1.000 with this account

Replacements — full clans
WF — replace one 100k account · similar rosters 10 → 10 of 10 · score 0.992 → 1.000 · 25 account(s) worth replacing
ST — full; no single swap improves it

Not evaluated
SL — member list not proven current (stale)

Reference
Age 2 day(s), limit 14 · 10 real rosters, never the evaluated clan's own
Scores are provisional relative similarity, not a matchmaking probability or a restriction.
```

A `Possible replacements` field and the `Show replacements` button follow; neither names a player in the public embed.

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
