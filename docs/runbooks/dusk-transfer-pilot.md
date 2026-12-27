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
| Every clan in the CWL registry for the sync's month has a recorded CWL event with a resolved round 1 start | Otherwise every sync in that month has unknown CWL timing and cannot verify a swap or close the 14-day bonus |
| Both clans are tracked, list exactly 50, every weight known without PlayerCurrent or WAR fallback | "Clans not ready for scoring" |
| Both clan feeds are fresh | A stale feed is never used as proof |
| Both accounts are verified with `/link verify`, not leader, co-leader, rep or filler accounts, no pending Home transfer | Not eligible |
| The two latest sync captures of the last 7 days both found each account in its clan | A swap cannot be proposed before that |
| A swap of the two accounts actually improves a clan and lowers neither | No offer. Press `Find offers` before recruiting volunteers |
| Both members can receive the bot's direct message, or are told by hand | The notice is best effort |

## Configuration

These settings live in the private production runtime file and are applied **only by activating a new release**. A
restart does not apply them: a committed-runtime restart refuses an added or changed line and marks the restart
`recovery-required`, and the launcher does not re-run a SHA that is already released. **A restart after deleting a line
can look successful while the old setting stays in force**, so removing a line turns nothing off until a new release.

1. Decide all three values first. Changing one later needs another release.
2. Promote a new `dev` to `main` revision. It carries everything else merged to `dev`.
3. Before starting `scripts\deploy-prod.cmd`, edit the runtime file and keep a private recovery copy, as in
   [How runtime configuration changes](dusk-api-https-ingress.md#how-runtime-configuration-changes-verified-and-its-limit)
   and steps 2 to 4 of that runbook's [Activation](dusk-api-https-ingress.md#activation) (the file handling only, not
   its API settings). Do not touch the file at any other time.

`<start>` is an ISO time with a zone; a value without one is ignored and nothing is paid. Swaps accepted before it are
never paid. It is written before the release, so choose a time safely after the release should finish and ask members
not to accept a swap before it. When turning payout back on after removing it, **reuse the original `<start>`**: a later
one permanently drops rewards and bonuses still owed to earlier swaps. Reusing it also pays swaps accepted during the
pause.

```text
DUSK_TRANSFER_GUILD_CLANS=<guildId>=#CLAN1,#CLAN2
DUSK_TRANSFER_ACCEPT_GUILDS=<guildId>
DUSK_TRANSFER_PAYOUT_GUILDS=<guildId>=<start>
```

Leave the third unset for a pilot without Duskits. A swap accepted then is never paid later.

Malformed values are ignored without an error. After the release, check that `/duskit` shows `Clan Transfers` in the server.

## Steps and evidence

Log lines start with `[transfer-swap]` and carry the server and swap id, no member or account.

| Step | Member sees (`/duskit` → `Clan Transfers`) | Log |
| --- | --- | --- |
| Both opt their account in; one presses `Find offers` and proposes | "Waiting for the other member" | `event=proposed` |
| The other accepts within 48 hours | "Accepted — move before the second sync" | `event=accepted` |
| Both move before one of the next two syncs | "Verified — Home moved" | `event=verified`, two `event=move_reward result=PAID` |
| Both stay through every sync up to the first one 14 days later | "30 Duskits paid" | two `event=retention result=PAID` |

A swap that ends without both moves logs `event=closed status=EXPIRED|FAILED reason=...` and the panel shows why.
Verification and payout run in the scheduled sync cycle, so they follow a sync by a few minutes at most. Errors log as
`event=reconcile_failed` or `event=payout_failed` and are retried.

## Stopping

**Use the [operator hold](#before-activation-qualifying-pair-emergency-hold-and-leader-controls) to stop at once.** It
needs no release. `--step all` stops offers, acceptance and payout; accepted swaps keep verifying and Home still moves.

To switch transfers off altogether, remove the server from `DUSK_TRANSFER_ACCEPT_GUILDS`. That stops proposals,
verification **and payout of already verified swaps**, and resumes return-home reminders for accounts in an accepted
swap. To stop only Duskits, remove `DUSK_TRANSFER_PAYOUT_GUILDS`. Either change takes effect only with a new release, as
under [Configuration](#configuration). Either member can also withdraw an open proposal from `/duskit`.

Nothing is reversed: a Home already moved stays moved. Paid Duskits are corrected only by `/dusk-admin adjust`, which
needs `DUSK_WALLET_MUTATIONS_ENABLED=true` in the same runtime file.

## Decisions needed

1. **Pilot location.** Recommended: the primary server with two volunteers and payout on. Alternative: build a
   test-server sync capture first.
2. **Who may use it during the pilot.** Recommended: everyone in the server. Alternative: add a member allowlist first.
