# Dusk shop entitlement foundations

Recorded 2026-12-23 against `dev@9b19b97` (#2287). Nothing here is activated, priced or wired to a command.

## Terms

- **Personal +1:** the member's own Duskits giveaway entry (`DUSKITS_PLUS_ONE`), win-consumed.
- **Clan-wide +1:** one sponsor funds an entry for each eligible Discord member of a clan. Separate from, and stacks with, the personal +1.
- **Temporary clean nickname** (timed) and **custom Dusk response** (lifetime undecided): shop items the owner wants. Their exact meaning is open (questions below).

## What `dev` already has

- One open (`PENDING` or `ACTIVE`) entitlement per member and item key, so different items stack.
- Holds, verified delivery, win consumption and Administrator reconciliation for the personal +1.
- The M3 row in the [roadmap](../roadmaps/dusk-economy.md) still says eligibility and leader consumption are not started; both have code in `dev` (default-off).

## What this slice adds

`src/services/DuskShopEntitlements.ts`, pure and unwired: separate item keys and lifetimes, expiry counted from delivery, phase evaluation that answers `unknown` on a lifetime/expiry mismatch, nickname restoration that never overwrites a later change, and one-per-member clan-wide recipient planning.

## Gaps before any of these can be sold

| Gap | Why |
| --- | --- |
| Clan-wide needs a sponsorship record with one grant per recipient | `DuskEntitlement` is one-to-one with a wallet reservation |
| Clan-wide needs its own Discord role | A member cannot hold the personal +1 role twice |
| Timed items need an ended-by-expiry state and a removal job | Allowed endings are only `CONSUMED` and `REVOKED`; `expiresAt` is unused |
| Entitlements require a role ID | A nickname or response item has no role |
| Nickname sync must skip members holding a temporary nickname | `AutoRoleApplyService` would re-apply the template at the next refresh |

No migration is included: the table shapes depend on the answers below.

## Owner answers (2026-12-24)

1. **Temporary clean nickname:** the member's current nickname without the clan suffix, no typed text, 7 days (#2690).
2. **Custom Dusk response:** parked until the owner says what triggers it and who writes the text.
3. **Clan-wide +1 (#2691):** each recipient keeps it until a win, on a second role the owner creates. Recipients pass the
   personal +1 rules; the sponsor is included only if they pass too; one active clan-wide entry per recipient, stacking
   with the personal +1; unknown eligibility is skipped and the sponsor sees the eligible count before confirming.

Prices are unset and neither item is on sale. Price (500 is only a proposal), the sponsor's six-month rule and event
limits stay open in the roadmap.

## Integrated (2027-01-02)

Server shop roles (permanent and timed), the clean nickname and clan-wide +1 sponsorship are now wired, with every new
sale closed by default. Current behavior and open decisions: [contract](../specs/dusk-market-expansion.md). Owner
checklist before any sale: [off-sale acceptance](../runbooks/dusk-market-expansion-acceptance.md).
