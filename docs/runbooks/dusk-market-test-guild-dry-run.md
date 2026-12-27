# Dusk Market test-guild dry-run (synthetic data)

Exercises purchase, delivery, reconcile and win consumption end to end without any Rising Dawn data, role or wallet.
**Status:** the seed and the eligibility result are checked against a migrated disposable database; the Discord steps
have not been run. Running it needs the owner's approval, and it does not enable anything in production.

## Isolation requirements (all of them)

- A separate test bot application and token, installed only in the test server.
- A new, empty PostgreSQL database. Never the production database or a copy of it.
- No shared process: do not add these values to the production runtime.
- The market runs only in an "active production" runtime, so this throwaway process sets `POLLING_MODE=active` and
  `POLLING_ENV=prod`. With an empty database and a test token it has nothing real to poll or post. Stop it afterwards.

## Setup

1. Create a permissionless role in the test server, below the bot's highest role.
2. Set for the throwaway process: `GUILD_ID=<testGuildId>`, `DATABASE_URL=<disposable database>`,
   `DUSK_WALLET_MUTATIONS_ENABLED=true`, `DUSK_MARKET_TEST_GUILD_IDS=<testGuildId>`,
   `DUSK_MARKET_PURCHASE_GUILD_IDS=<testGuildId>`, `DUSK_MARKET_ROLE_IDS=<testGuildId>:<testRoleId>`.
3. With `DATABASE_URL` set to the disposable database, build it. `migrate deploy` does not currently succeed on an empty
   database (an early migration drops a missing `CurrentWar_pkey`), so push the schema, then replace the pushed ownership-history tables with the
   migration that also installs their triggers:

   ```sh
   npx prisma db push --skip-generate
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c 'DROP TABLE "PlayerLinkOwnershipEvent", "PlayerLinkOwnershipEpoch"; DROP TYPE "PlayerLinkOwnershipEventKind";'
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/migrations/20261219000000_add_player_link_ownership_history/migration.sql
   ```

   Then seed
   [`dusk-market-test-guild-seed.sql`](dusk-market-test-guild-seed.sql). It refuses a database that already has link or
   war rows. Seed shortly before testing: membership evidence older than 24 hours no longer counts.
4. Start the bot and give the test member 100 Duskits with `/dusk-admin adjust` (an Administrator; use a source type
   such as `dry-run`).

## Checks

| Step | Expected |
| --- | --- |
| `/duskit` → `Dusk Market` as the test member | Eligible, `Buy` shown |
| Buy and confirm | Role granted, 100 Duskits spent once |
| Buy again | Refused: already held |
| `/dusk-admin consume-win` while the role is still on | Refused |
| Remove the role, post a message mentioning the member, run `consume-win` with its link | Preview names the exact entry; confirm ends it |
| Reuse that message after buying again | Refused: posted before the new entry |
| Link to a message from another server | Refused |
| Move the bot's role below the test role, then buy | Refused before any hold |

`/dusk-admin reconcile` only applies to a purchase left held (for example, stop the process between the hold and the
role read, then restart).

## Cleanup

Stop the process, drop the disposable database, delete the test role and remove the test bot from the server.
