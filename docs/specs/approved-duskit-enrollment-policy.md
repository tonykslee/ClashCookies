# Approved Duskits public portal and enrollment policy

Scope authority: [GitHub issue #2776](https://github.com/tonykslee/ClashCookies/issues/2776), implementing Tony's explicitly approved product decisions. Parent setup contract remains [#2757](https://github.com/tonykslee/ClashCookies/issues/2757).

## User contract

- `/duskit` is the durable public economy portal: private wallet, Earn/quests, shop, history, and an optional Transfer Hub shortcut when enabled. Its first deliberate use in an economy-enabled guild durably enrolls the invoking Discord member and opens the wallet. Repeats do not create duplicate enrollment or awards. A reusable Start earning Duskits shortcut may be added if it is simple; it does not require an announcement or onboarding post.
- `/dusk setup` remains the authorized guild admin configuration entry. Since Discord subcommands cannot coexist with a bare `/dusk` invocation, stale legacy wallet interactions are privately directed to `/duskit`; they never open a wallet or enroll a member. Give Transfer Hub a standalone entry if current registration permits, preserving the existing activation gate and `/duskit` shortcut.
- Each guild has an audited durable account policy, defaulting to ordinary current linked accounts. Admins may require verified ownership. Verification is optional profile flair and conflict/override evidence; it is not the default eligibility gate for the economy.
- Every account-based reward/offer uses a legitimate currently linked account owned by the Discord identity, subject to existing guild scope, source evidence, caps, holds, conflict checks, and transfer obligations. Never accept arbitrary tags as reward ownership.
- Enrollment is guild and existing wallet scoped, durable and race-safe. It neither backdates evidence nor changes rates/caps. Keep existing balances and ledger history; do not infer enrollment during migration. Quest evidence is cut off at enrollment: war and raid intervals must start after enrollment, and an aggregate contribution interval that began earlier is excluded whole because the stored counters cannot be split. Ledger admission rechecks enrollment, the current guild account policy and current links transactionally; an already admitted idempotent reward remains intact. Accepted swaps keep their ownership policy snapshot even if the guild changes the policy later; legacy accepted swaps default to their existing verified-owner behavior.
- Weight Lab remains on its independent evidence admission, identity binding and weekly caps. No new cross-guild reward behavior is introduced.

## Implementation graph

One feature branch and one PR. A -> B and C; B,C -> D.

| Step | Deliverable | Depends on |
| --- | --- | --- |
| A | Enrollment persistence, guild account policy default, strict parsing, migration preserving all wallets/balances without enrollment backfill | — |
| B | `/duskit` entry point; keep `/dusk setup`; retain legacy `/dusk`; direct Transfer Hub command/shortcut where registration allows | A |
| C | Apply enrollment + ordinary/strict account eligibility to the actual reward and transfer admission paths, preserving evidence, holds, caps, conflicts, accepted obligations and Weight Lab isolation | A |
| D | Command/component path, permission, two-guild, race/idempotency, eligibility lifecycle, no-backdating, and disposable PostgreSQL migration tests; review combined diff | B, C |

## Acceptance evidence

Test command registration and actual interaction flows; setup permission and save/readback; default and strict account policies; guild isolation; repeated/concurrent enrollment; no historical award replay or duplicate; linked, unlinked and conflicting accounts; multiple linked accounts under current cap; revocation and activation changes; accepted transfer obligation preservation; and migration on disposable PostgreSQL with preexisting balances. No production database access.

## Boundaries

No `.env` edits, production setting changes, announcements, payout/role grant, new reward type, rate/cap change, Transfer Hub gate change, Weight Lab policy change, main promotion or deployment. Root is the reviewer/merger; exact-head CI and required runtime gates must be green before asking to merge.
