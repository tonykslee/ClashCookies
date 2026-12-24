# Clan transfer swap live pilot

Two members, two full clans, one swap through verification and the 14-day bonus (#2605). Running it needs the owner's
approval. This document enables nothing.

**Proven on disposable PostgreSQL:** the path from the persisted clan feed through the scheduled sync capture,
acceptance, verification, Home change, the +20 and the +10 (`tests/transferPilot.postgres.test.ts`; the composition
reference is synthetic). **Not proven:** anything in Discord or production.

## Where it can run

Sync captures exist only for a server with a scheduled sync (`/post`), which a pilot server on the shared bot does not
have. So the live pilot runs in the primary server, or waits for a decision on test-server capture (below). There is no
member allowlist: once a server is listed, every member of it sees the transfer controls.

## Before activation: qualifying pair, emergency hold and leader controls

Run these on the production host. They need no transfer setting and no release once deployed. Output holds player tags, so
do not post it to a public channel.

```text
docker exec clashcookies-app node dist/scripts/duskTransfer.js pair-check --guild <guildId> --clans '#CLAN1,#CLAN2'
docker exec clashcookies-app node dist/scripts/duskTransfer.js hold-status
docker exec clashcookies-app node dist/scripts/duskTransfer.js hold --step all --actor <name> --reason "<why>" --confirm
docker exec clashcookies-app node dist/scripts/duskTransfer.js release --step payout --actor <name> --reason "<why>" --confirm
```

- **Activate only when `pair-check` returns at least one pair today.** It counts every linked account as opted in, writes
  nothing and messages nobody. It cannot check that both members are still in the server.
- **The hold is the immediate off switch.** `--step` is `offers` (find and propose), `acceptance`, `payout` or `all`. It
  applies to the next attempt, leaves `/compo` advice alone and cancels nothing: accepted swaps keep verifying and Home
  still moves. A payout hold keeps rewards pending; release pays each once. A credit already in progress may finish.
- **Leaders** use `/transfer-control` to pause their clan or lock an account. That stops new transfers only.

## Preconditions

| Check | Why it blocks |
| --- | --- |
| The release with the `TransferPreference` and `TransferSwap` migrations is deployed under the usual backup gates | No tables, no feature |
| Active production runtime (`POLLING_MODE=active`) | Mirror refuses swaps; payout also needs the production runtime |
| Composition reference is `enabled` and eligible (`/compo advice` gives advice) | No offers without it |
| Both clans are tracked, list exactly 50, every weight known without PlayerCurrent or WAR fallback | "Clans not ready for scoring" |
| Both clan feeds are fresh | A stale feed is never used as proof |
| Both accounts are verified with `/link verify`, not leader, co-leader, rep or filler accounts, no pending Home transfer | Not eligible |
| Two ordinary syncs in the last 7 days found each account in its clan | A swap cannot be proposed before that |
| A swap of the two accounts actually improves a clan and lowers neither | No offer. Press `Find offers` before recruiting volunteers |
| Both members can receive the bot's direct message, or are told by hand | The notice is best effort |

## Configuration

Set for the production process, then restart. `<start>` is an ISO time; swaps accepted before it are never paid.

```text
DUSK_TRANSFER_GUILD_CLANS=<guildId>=#CLAN1,#CLAN2
DUSK_TRANSFER_ACCEPT_GUILDS=<guildId>
DUSK_TRANSFER_PAYOUT_GUILDS=<guildId>=<start>
```

Leave the third unset for a pilot without Duskits. A swap accepted then is never paid later.

## Steps and evidence

Log lines start with `[transfer-swap]` and carry the server and swap id, no member or account.

| Step | Member sees (`/dusk` → `Clan Transfers`) | Log |
| --- | --- | --- |
| Both opt their account in; one presses `Find offers` and proposes | "Waiting for the other member" | `event=proposed` |
| The other accepts within 48 hours | "Accepted — move before the second sync" | `event=accepted` |
| Both move before one of the next two syncs | "Verified — Home moved" | `event=verified`, two `event=move_reward result=PAID` |
| Both stay through every sync up to the first one 14 days later | "30 Duskits paid" | two `event=retention result=PAID` |

A swap that ends without both moves logs `event=closed status=EXPIRED|FAILED reason=...` and the panel shows why.
Verification and payout run in the scheduled sync cycle, so they follow a sync by a few minutes at most. Errors log as
`event=reconcile_failed` or `event=payout_failed` and are retried.

## Stopping

Removing the server from `DUSK_TRANSFER_ACCEPT_GUILDS` stops proposals, verification **and payout of already verified
swaps**, and resumes return-home reminders for accounts in an accepted swap. Nothing is reversed: a Home already moved
stays moved, and paid Duskits are corrected only by an admin adjustment. To stop only Duskits, remove
`DUSK_TRANSFER_PAYOUT_GUILDS`.

## Decisions needed

1. **Pilot location.** Recommended: the primary server with two volunteers and payout on. Alternative: build a
   test-server sync capture first.
2. **Who may use it during the pilot.** Recommended: everyone in the server. Alternative: add a member allowlist first.
