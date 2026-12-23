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

## Owner questions (copy-ready)

1. **Temporary clean nickname:** does "clean" mean (a) your nickname without the clan suffix Dusk adds, or (b) a nickname you type? If (b), who can reject or remove it? How long does it last?
2. **Custom Dusk response:** what triggers it, who writes the text, where can it appear, is it temporary (and for how long), and who can approve or remove it?
3. **Clan-wide +1 lifetime:** does each recipient keep it until they win, like the personal +1, or only for one giveaway?
4. **Clan-wide +1 recipients:** does the sponsor receive one? May a member hold two from two sponsors? What makes a recipient eligible, and does the sale go ahead if some members are unknown? Is there a recipient limit?
5. **Clan-wide +1 role:** will you create a second role for it?

Price (500 is only a proposal), the sponsor's six-month rule and event limits stay open in the roadmap.
