# Duskit pilot: test-server launch checklist

Two environments, never mixed:

- **Live pilot:** the existing Dusk runtime, in your opted-in test server (an additional server listed in
  `DISCORD_TEST_COMMAND_GUILD_IDS`, not `GUILD_ID`). No second production bot, no seeded or copied data.
- **Disposable:** all synthetic data and the full journey test, on throwaway databases only.

Every settings change on the live runtime, and its restart, needs the owner's approval. Nothing here has been run
against production or Discord.

## 0. Confirm what is running

- Confirm the exact running revision and completed migrations in the live runtime before changing any setting; this
  checkout cannot establish current production state. For earning, use the [Dusk earning launch preflight](dusk-earning-launch-preflight.md).
- Confirm the running command UI and wallet behavior from the live runtime; repository history alone cannot establish
  which revision is deployed.

## 1. What the live test server can exercise without sync captures

A sync capture needs `/sync time post`, which is not offered to additional servers.

| Feature | In the test server | Setting | Writes |
| --- | --- | --- | --- |
| `/duskit` wallet, lifetime earned, history; another server's balance not shown | Yes | `DISCORD_TEST_COMMAND_GUILD_IDS` | None |
| `Dusk Market` preview (eligibility shows unavailable) | Yes | `DUSK_MARKET_TEST_GUILD_IDS` | None |
| `Clan Transfers` panel, account and destination opt-in | Yes | `DUSK_TRANSFER_GUILD_CLANS` | Opt-in rows for this server |
| `Find offers` preview | Yes, with the conditions below | Same | None |
| Raid weekly quest and its +8 | Possible after about three raid weekends, conditions below | `RAID_CLAN_GUILDS`, `DUSK_EARNING_GUILDS` | Permanent ledger entries |
| War +4, rep-action +2, proactive swap +8, war quest | **No:** `/notify`, mail and `/fwa base-swap` are not offered there, so it records no wars or rep actions | | |
| Propose, accept, verify, +20, +10 | **No:** residence and verification need this server's sync captures | | |

### Settings

Add the test server to the runtime's environment, keeping any IDs already listed, then restart the normal way.

```env
DISCORD_TEST_COMMAND_GUILD_IDS=TEST_GUILD_ID
DUSK_MARKET_TEST_GUILD_IDS=TEST_GUILD_ID
DUSK_TRANSFER_GUILD_CLANS=TEST_GUILD_ID=#CLAN_A,#CLAN_B
```

The first also offers `/help`, `/announce`, `/base-contest` and `/permission` there. Do **not** add the test server
to `DUSK_TRANSFER_ACCEPT_GUILDS` or `DUSK_TRANSFER_PAYOUT_GUILDS`, and do not set `DUSK_PUBLIC_GUILD_COMMANDS`,
`DUSK_MARKET_PURCHASE_GUILD_IDS` or `DUSK_WALLET_MUTATIONS_ENABLED` for this pilot.

### Offer preview conditions

Both clans must be tracked, with 50 confirmed members of known weight. Two different members, each with a
token-verified account in a different one of those clans, must opt in **in the test server**. The composition
reference must already be active; if `Find offers` says scoring is unavailable, stop there (this pilot does not
change eligibility or reference settings). There may also be no beneficial swap.

Naming alliance clans lets this server's members see, in an offer, the other opted-in account's name and the two
clans' similarity counts. Opt-ins, Home state and captures stay per server.

### Raid quest conditions (optional)

Only with a spare raid clan: listing it moves its raid history to the test server alone, and the primary server
stops showing it.

```env
RAID_CLAN_GUILDS=TEST_GUILD_ID=#SPARE_RAID_CLAN
DUSK_EARNING_GUILDS=TEST_GUILD_ID=YYYY-MM-DDT00:00:00Z
```

The clan must already be a tracked raid clan, and the member token-verified and raiding in it. A raid quest can be
picked only after a captured weekend is at least a week older than the quest week. The pick is random and weekly;
a war quest drawn there cannot complete. Leave `DUSK_QUEST_THRESHOLDS` alone: it applies to every server.

### Checks

| Step | Expected |
| --- | --- |
| Test member runs `/duskit` | Private reply with that server's balance only (0 on a first run); `View History`, `Dusk Market`, `Clan Transfers` |
| `Dusk Market` | Price and eligibility; no `Buy` button |
| `Clan Transfers`, tick an account, reopen | Still ticked; no accept or propose control |
| `Find offers` with two opted-in members | A preview, or why there is none |
| Untick the account | Opt-in removed |

To stop, remove the test server from each variable and restart. Opt-in rows and ledger entries remain.

## 2. Smallest safe real transfer test

The test server cannot run one without giving it sync captures, which is new access and is **not** built here.
Without code changes, the only route is the primary server, on its ordinary syncs, with Duskits off:

```env
DUSK_TRANSFER_GUILD_CLANS=PRIMARY_GUILD_ID=#CLAN_A,#CLAN_B
DUSK_TRANSFER_ACCEPT_GUILDS=PRIMARY_GUILD_ID
```

Leave `DUSK_TRANSFER_PAYOUT_GUILDS` unset: swaps verify but nothing is credited, and they are never back-paid.
Two consenting members who have stayed in their clans for the last two syncs (within seven days) propose and
accept, then both move by the second sync. No data is copied. Before approving, know that:

- it is a real, permanent Home move, and both accounts' return-home reminders pause while it is open;
- any primary-server member with an eligible opted-in account can also propose while the setting is on;
- removing `DUSK_TRANSFER_ACCEPT_GUILDS` stops verification, so keep it until the swap is verified or expired;
- there may be no beneficial swap between the two volunteers, and it cannot be forced.

## 3. Disposable proof and rehearsal (synthetic data)

`scripts/verify-postgres-suites.sh` runs the full journey (`duskPilot`) with `duskEarning`, `transferHub` and
`transferSwap` against a disposable server, including replayed earnings, payouts and swap controls.

The optional hand rehearsal below uses a throwaway local database and a **test** Discord application, never the
production runtime. From **Windows CMD**. Its database steps and earning result were checked on PostgreSQL 16 on
2026-12-23 (clock moved forward instead of waiting 24 hours); the bot start and every Discord step were not.

### Dependencies

- A test Discord application and token, installed only in the test server, with the **Server Members** intent on.
- A Clash of Clans API key that is not production's, allowed for this machine's IP (the bot will not start without one).
- A local PostgreSQL 16 or newer with `psql` and `createdb` on `PATH`, and Node with `npm`.
- A **fresh clone** of the commit under test with **no `.env` file**: the bot loads `.env`, which could supply
  production settings or extra flags.
- One test member account (no special role) and one Administrator. Their Discord IDs and the server ID.

### 1. Database

Run in one CMD window, from the fresh clone. Replace the password and IDs.

```cmd
set "DATABASE_URL=postgresql://postgres:LOCAL_PASSWORD@127.0.0.1:5432/dusk_dryrun"
```

```cmd
createdb --maintenance-db="postgresql://postgres:LOCAL_PASSWORD@127.0.0.1:5432/postgres" dusk_dryrun
```

```cmd
npm ci && npx prisma db push
```

`migrate deploy` is not used: this dry-run builds the schema by push, then installs the ownership triggers.

```cmd
psql "%DATABASE_URL%" -v ON_ERROR_STOP=1 -f docs/runbooks/duskit-pilot-reset-ownership.sql
```

```cmd
psql "%DATABASE_URL%" -v ON_ERROR_STOP=1 -v guild=TEST_GUILD_ID -v member=TEST_MEMBER_ID -f docs/runbooks/dusk-market-test-guild-seed.sql
```

```cmd
psql "%DATABASE_URL%" -v ON_ERROR_STOP=1 -v guild=TEST_GUILD_ID -f docs/runbooks/duskit-pilot-war.sql
```

The seed's older wars earn nothing, by design: they predate the link. Only the pilot war can pay.

### 2. Settings

Same window.

```cmd
set "DISCORD_TOKEN=TEST_BOT_TOKEN" && set "COC_API_TOKEN=NON_PRODUCTION_COC_KEY" && set "GUILD_ID=TEST_GUILD_ID"
```

Earning runs only in an "active production" runtime, so this throwaway process declares one:

```cmd
set "POLLING_MODE=active" && set "POLLING_ENV=prod"
```

Set the start to **today's UTC date**. Activity before it is never paid.

```cmd
set "DUSK_EARNING_GUILDS=TEST_GUILD_ID=YYYY-MM-DDT00:00:00Z" && set "DUSK_QUEST_THRESHOLDS=compliantWars=1"
```

```cmd
set "DUSK_TRANSFER_GUILD_CLANS=TEST_GUILD_ID=#2PP0PP,#2QQ0QQ"
```

Optional, for the second-server check:

```cmd
set "DISCORD_TEST_COMMAND_GUILD_IDS=SECOND_GUILD_ID"
```

These must stay **unset**: `DUSK_TRANSFER_ACCEPT_GUILDS`, `DUSK_TRANSFER_PAYOUT_GUILDS`,
`DUSK_PROACTIVE_SWAP_GUILDS`, `DUSK_WALLET_MUTATIONS_ENABLED`, `DUSK_MARKET_TEST_GUILD_IDS`,
`DUSK_MARKET_PURCHASE_GUILD_IDS`, `DUSK_MARKET_ROLE_IDS`, `DUSK_PUBLIC_GUILD_COMMANDS`. Check with:

```cmd
set DUSK_
```

### 3. Start

```cmd
npm run build && node dist/ClashCookies.js
```

Expect `Dusk earning loop enabled (every 60 minute(s)).` in the log. The invented clan tags make Clash API
lookups fail; that is expected.

### 4. Checks

| Step | Expected |
| --- | --- |
| Test member runs `/duskit` | Private reply: 0 balance, 0 lifetime, quest `Fight 1 compliant FWA wars` **0/1** or **1/1**; buttons `View History`, `Clan Transfers`; no `Dusk Market` |
| `Clan Transfers` | `#PYLQ0`: "not in a transfer clan right now"; no accept or propose control |
| Select the account, reopen `Clan Transfers` | Still ticked |
| `Find offers` | No beneficial swap; nothing awarded |
| Another member presses a button on that reply | Cannot (the reply is private) |
| Wait 24 hours, then restart (or wait for the hourly run) | Log: `event=run ... status=COMPLETED credited=2` |
| `/duskit`, then `View History` | 12 balance, 12 lifetime: `+4` compliant war (sync 1000) and `+8` weekly quest |
| Restart again | `credited=0 already_credited=2`; balance still 12 |
| `/duskit` in the second server | 0 balance, no quest, no `Clan Transfers` |
| Stop; `set "DUSK_EARNING_GUILDS="` and `set "DUSK_TRANSFER_GUILD_CLANS="`; start; `/duskit` | No earning loop line; no quest or `Clan Transfers`; history still shows 12 |

The quest line shows the current week, so after a Monday 00:00 UTC it reads 0/1 while the earned 12 stays.

### 5. Cleanup

Stop the process (Ctrl+C), then:

```cmd
dropdb --maintenance-db="postgresql://postgres:LOCAL_PASSWORD@127.0.0.1:5432/postgres" dusk_dryrun
```

Close the CMD window (it holds the tokens), remove the test bot from the servers and delete the clone.

The Market purchase path has its own [dry-run](dusk-market-test-guild-dry-run.md).

## Before any real launch (not covered or approved here)

- **Gates:** `DUSK_EARNING_GUILDS`, `DUSK_PROACTIVE_SWAP_GUILDS`, `DUSK_TRANSFER_GUILD_CLANS`,
  `DUSK_TRANSFER_ACCEPT_GUILDS`, `DUSK_TRANSFER_PAYOUT_GUILDS` are read at runtime from the environment, all
  off when unset.
- **Rollback:** removing a server from `DUSK_TRANSFER_ACCEPT_GUILDS` also stops verification and any pending
  payout and retention bonus for it; they resume if it is listed again. Clearing only
  `DUSK_TRANSFER_PAYOUT_GUILDS` keeps swaps verifying without paying.
- **Release:** the `dev` to `main` promotion, migrations, backup gates and activation each need their own approval.
