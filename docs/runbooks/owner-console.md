# Owner console runbook

Tracking issue: [#2906](https://github.com/tonykslee/ClashCookies/issues/2906), part of [#2903](https://github.com/tonykslee/ClashCookies/issues/2903).

**Status: not deployed.** The code and the role script are in the repository; nothing has been applied to any server or database. The owner's separate approval is needed for each of: the DNS record and HTTPS proxy, the redirect URL on the Discord application, creating the database role, and starting the process. No Caddy, Compose or deploy file includes the console.

## What it is

A process of its own (`node dist/OwnerConsole.js`, source `src/OwnerConsole.ts`) through which the platform owner reads and saves the platform feature policy. It does not log in to Discord, starts no poller, and starts and stops independently of the bot: it saves while the bot is stopped, and stopping it does not affect the bot. It serves JSON only; it has no pages, so after sign-in the browser is sent to `/`, which answers `not_found`.

A save records the policy and its history. It changes nothing in the bot while the policy reader is dormant (see [Platform feature policy](../architecture-contract.md#platform-feature-policy)).

## Settings

Give the console its own private environment file. **Never give it the bot's:** it refuses to start when `DISCORD_TOKEN` is set, even to nothing. Do not run it from a checkout that has a `.env` with the bot's settings, because Prisma can load that file.

| Setting | Value |
| --- | --- |
| `DUSK_OWNER_CONSOLE_ENABLED` | `true`. Anything else, or nothing, keeps it off. |
| `DUSK_OWNER_CONSOLE_ORIGIN` | The exact `https://` origin, with no path or trailing slash. Requests with another `Host` are refused. |
| `DUSK_OWNER_CONSOLE_SESSION_SECRET` | At least 32 random characters, used by nothing else. It must differ from `DUSK_WEB_SESSION_SECRET`. |
| `DUSK_OWNER_CONSOLE_DATABASE_URL` | PostgreSQL URL of the `dusk_owner_console` role below. `DATABASE_URL` is ignored. |
| `DUSK_PLATFORM_OWNER_ID` | Discord user ID of the only account that can sign in. |
| `DISCORD_OAUTH_CLIENT_ID`, `DISCORD_OAUTH_CLIENT_SECRET` | The Discord application's OAuth credentials. |
| `DUSK_OWNER_CONSOLE_PORT` | Optional, default `8084`. |
| `DUSK_OWNER_CONSOLE_HOST` | Optional, default `127.0.0.1`. The listener speaks plain HTTP: keep it private behind an HTTPS proxy that passes `Host` through unchanged. |

The Discord application needs the redirect URL `<origin>/auth/discord/callback`. Sign-in asks only for the `identify` scope.

## Database role

`ops/owner-console/database-role.sql` creates the role `dusk_owner_console`. It can read, insert and update `PlatformPolicyState`, read and insert `PlatformPolicyChange` (no update, delete or truncate), and only read `PlatformPolicyRuntime`. It grants no other table. It is not a Prisma migration and nothing runs it automatically.

After the platform policy migration has been applied, a database administrator runs, against the bot's database:

```bash
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f ops/owner-console/database-role.sql
psql "$ADMIN_DATABASE_URL" -c '\password dusk_owner_console'
```

The script sets no password, so the role cannot sign in until the second command. Running the script again is safe. On PostgreSQL 14 and earlier, every role may create tables in `public` unless that default was revoked; check this before relying on the role.

## Start and stop

```bash
npm run build
set -a; . /path/to/owner-console.env; set +a
node dist/OwnerConsole.js
```

`event=listening` means it is serving. `event=not_started reason=disabled|bot_token_present|invalid_config` with exit status 1 means it did not start; no setting value is logged.

Stop it with `SIGTERM` or `SIGINT` (Ctrl+C). It refuses new connections, gives unfinished requests up to 8 seconds, releases the database and exits 0.

## Sessions

A session lasts 12 hours and works on this origin only. The configured owner is checked on every request, so changing `DUSK_PLATFORM_OWNER_ID` and restarting ends the previous owner's access.

Sign-out ends the session, including any copy of its cookie, but **that is remembered only until the process restarts**. After a restart a copy taken before sign-out works again until it expires. **To end every session for certain, change `DUSK_OWNER_CONSOLE_SESSION_SECRET` and restart.** Do this if a cookie may have been copied.

## API

Every `/api` request needs a session; without one the answer is `401 {"outcome":"signed_out"}` whatever the path. Every `POST` needs `Origin` equal to the console's origin, and a save or undo also needs `Content-Type: application/json`. There is no cross-origin access.

| Request | Purpose |
| --- | --- |
| `GET /auth/discord/login` | Sign in. |
| `POST /auth/logout` | Sign out. |
| `GET /api/session` | Who is signed in, and until when. |
| `GET /api/policy` | Saved policy, feature catalog and what the runtime last applied. |
| `GET /api/history?limit=&before=` | Changes, newest first, at most 100 a page. |
| `POST /api/policy/changes` | `{requestId, expectedVersion, reason, change}` |
| `POST /api/policy/undo` | `{requestId, expectedVersion, reason, version}` |

`change` is `{kind:"set-stage",feature,stage}`, `{kind:"set-test-server",guildId,on}` or `{kind:"set-tester",userId,on}`. Saves and undos are limited to 30 in 10 minutes. A `service_error` after a save leaves its result unknown: repeat it with the same `requestId`, which is applied at most once.

## Verification

`tests/ownerConsole.server.test.ts` covers sign-in and requests, `tests/ownerConsole.process.test.ts` covers start-up, stopping and what the process loads, and `tests/ownerConsole.postgres.test.ts` runs the process against real PostgreSQL through the role script (`scripts/verify-postgres-suites.sh`). Discord is stubbed in all three; a real sign-in has not been verified.
