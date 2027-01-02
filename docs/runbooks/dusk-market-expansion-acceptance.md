# Dusk Market expansion: off-sale acceptance

Nothing in this change is on sale after a deploy. This checklist is for later, separately approved steps. It does not
authorize a deploy, a migration, a price, a role grant or a Discord message.

## Gates that keep each item closed

| Item | Needed before a member can buy | Default |
| --- | --- | --- |
| Timed server role | `DUSK_REWARD_SALES` contains `timed-role`; an administrator adds a timed `/shop` item | closed |
| Clean nickname | `DUSK_REWARD_SALES` contains `clean-nickname`; in `/dusk setup` a price and On; Market open; no purchase hold | closed |
| Clan-wide +1 | a code change to `DUSK_SPONSORSHIP_SALE_OPEN` after the owner decisions | closed in code |
| Permanent and roleless `/shop` items | unchanged: a server administrator adds them | as before |

`DUSK_REWARD_SALES` is a comma-separated value in the production runtime environment file. Leave it unset until a type
is approved. Removing a type stops new purchases only; expiry and reconciliation continue.

## Before deployment

- [ ] Owner approves the merge and deployment separately.
- [ ] Review migration `20270102120000_add_dusk_reward_grants` against a verified backup and the existing schema.
- [ ] Confirm `DUSK_REWARD_SALES` is unset.

## Before selling a color role

The server already gives 16 color roles through another bot's button panel.

- [ ] The paid role is a separate role that no self-serve panel offers. Otherwise members can take it for free, and one
      who takes it free during a timed grant loses it at expiry.
- [ ] The paid role sits above the free color roles (and below Dusk's role). Discord shows the color of a member's
      highest colored role.

## Isolated test guild, per item, after the price is approved

- [ ] Purchase shows the approved price, delivers once and charges once after the effect is verified.
- [ ] A disabled or unpriced item cannot be bought, including from an old button.
- [ ] Expiry removes only what Dusk applied. A role or nickname that existed before is untouched.
- [ ] A manual change before expiry is not overwritten.
- [ ] Another guild is unaffected.
- [ ] A lost or refused Discord request leaves the Duskits held or released as the contract says.
- [ ] Personal +1 buy, reconcile and consume-win behave as before.

## Known limitation

A timed role removed and re-added by hand during the grant is still removed at expiry. To keep a hand-given role,
remove it, run `/shop end`, then add it again.

## Owner decisions still open

See [the contract](../specs/dusk-market-expansion.md#open-owner-decisions-block-activation-not-implementation).
Clan-wide +1 also needs the giveaway tool to count the separate role and winner cleanup to cover it.
