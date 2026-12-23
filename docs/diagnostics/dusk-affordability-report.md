# Duskit affordability report (read-only, simulation only)

Tracks #2287 and the **Coin budget** item in the [economy roadmap](../roadmaps/dusk-economy.md). It answers one question for a *candidate* policy: how many Discord members would reach the 100-Duskit entry price, and by which week.

## What it is

`buildDuskAffordabilityReport` (`src/services/DuskAffordabilityReport.ts`) is a pure function. It reuses `evaluateDuskRepWorkRewards` for dedupe and ELIGIBLE / INELIGIBLE / UNKNOWN classification and applies the caller's candidate rate, weekly cap and target on top. It does not re-implement classification and does not use the evaluator's fixed draft rate or cap.

A **rep-work event** is anything recorded as rep work. A **rep action** is the subset that earns under the approved rules (#2606): a bot-sent clan mail or a base-swap announcement, the first of each per clan war, whoever repeats it. Only rep actions are counted, through the same `selectPayableRepActions` rule that live earning uses. Checklist reactions, repeats and rows without a war identity are reported as `notPayableEvents`. Supply earlier events too when a war may have started before `from`, because they can already hold that war's slot.

The reconciliation preview is intentionally not part of the pipeline: it compares evaluated evidence with ledger claims, and explicitly supplied evidence has no ledger. Rewards remain unwired.

Run it on a JSON file that you supply (synthetic or approved sanitized evidence). It opens no database and needs no credentials:

```powershell
npm run build
npm run diagnose:dusk-affordability -- --input evidence.json [--json]
```

Input: `scope` (`guildId`, Monday-aligned `from`/`to`, at most 12 weeks), `policy` (`rateDuskits`, `weeklyCapDuskits` or `null`, `targetDuskits`), `events[]` in the rep-work event row shape, `members[]` (`discordUserId`, optional `accountTags`) and optional `unavailableEvidence[]` (`weekStart`, optional `discordUserId`).

## Reading the output

- **Members, not accounts.** The cohort is the explicit `members` list, deduplicated by Discord user. Linked accounts share one weekly cap and one balance; they are reported only as a count.
- **Zero is not unavailable.** A member-week is `AVAILABLE` (a zero is a real zero), `PARTIAL` (UNKNOWN rows exist, so earnings are a lower bound) or `UNAVAILABLE` (declared missing; earnings are `null`). Zero-earning counts and medians use `AVAILABLE` members only.
- **Shares are a range.** `shareReachedTarget` counts only observed balances. `shareCouldReachTarget` also credits each unresolved row, or a full cap for an unavailable week (no cap makes it unbounded), so a thin evidence base shows a wide range instead of false precision. Rows that cannot be attributed to a member or placed in a week widen every member's bound.
- **Caps.** Capped members and Duskits lost to the cap are listed per week. A total equal to the cap is not capped.
- Eligible evidence for users outside the cohort is counted and excluded. Balances accumulate with no spending and cover rep-work only.

## Not decided here

No rate, cap or price is chosen or approved, no Duskits are issued and no shop or earning write path is touched. Results from synthetic fixtures say nothing about real earning pace; calibration needs approved sanitized evidence under the existing authorization process.

Regression coverage: `tests/duskAffordabilityReport.test.ts` (sparse activity, duplicates, multi-account members, cap boundaries, unavailable and partial evidence, bounds, input validation).
