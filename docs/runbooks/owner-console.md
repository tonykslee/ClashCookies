# Owner console runbook

Tracking issues: [#2906](https://github.com/tonykslee/ClashCookies/issues/2906) (process) and [#2907](https://github.com/tonykslee/ClashCookies/issues/2907) (screens), part of [#2903](https://github.com/tonykslee/ClashCookies/issues/2903).

**Status: not deployed.** The code and the role script are in the repository; nothing has been applied to any server or database. The owner's separate approval is needed for each of: the DNS record and HTTPS proxy, the redirect URL on the Discord application, creating the database role, and starting the process. No Caddy, Compose or deploy file includes the console.

## What it is

A process of its own (`node dist/OwnerConsole.js`, source `src/OwnerConsole.ts`) through which the platform owner reads and saves the platform feature policy. It does not log in to Discord, starts no poller, and starts and stops independently of the bot: it saves while the bot is stopped, and stopping it does not affect the bot. It serves its own pages and a JSON API; after sign-in the browser is sent to `/`.

A save records the policy and its history. A running bot applies it within seconds and then updates Discord's command lists server by server; a stopped bot applies it when it next starts. The exact rules are in [Platform feature policy](../architecture-contract.md#platform-feature-policy).

**Before the first save,** add every server now in `DISCORD_TEST_COMMAND_GUILD_IDS` (and `BASE_CONTEST_TEST_GUILD_ID`) as a test server, or make that the first saves: a saved policy replaces those settings. Set each personal feature to what its `DUSK_PERSONAL_*` switch gives today.

## Screens

- **Sign-in.** A failed sign-in and another account's sign-in show the same message.
- **Features.** Features still being staged have Off, Test servers and Every server. The others are on by themselves, grouped by what turns them on, and can be turned off everywhere and back on. Where code sets a lower limit the higher stage is disabled.
- **Test servers and testers.** A server is picked by name from the servers the bot has recorded, or added by pasting its ID, and is shown with both. Testers are pasted account IDs.
- **Changes.** History with reason, before and after, undo and older pages.

Every change asks for a reason. The status at the top comes from the runtime's own record: a version is called applied only when `appliedVersion` has reached it and the heartbeat is at most 90 seconds old. No record reads "Dusk hasn't reported yet", which is what it shows before the bot has run this release. For the applied version the screens count the joined servers Discord has updated, is waiting on or has failed, from the bot's own records only. With nothing saved, the screens say the policy is not in force, and the first save asks for an explicit confirmation that it puts every feature's starting stage in force.

There are no Servers or Clans screens yet. The API already reports [linked clan holds](../architecture-contract.md#linked-clan-holds); the pages only show their changes in history.

## Page files

The pages are plain HTML, CSS and JavaScript modules in `src/owner-console`, with their own copy of the two fonts and their licences. `npm run build` copies that folder to `dist/owner-console` (`scripts/compile-typescript.js`), so the runtime artifact, which ships `dist`, carries it. The process reads the files once at start and fails to start if one is missing. It serves only the paths in `PAGE_FILES` (`src/services/web/OwnerConsoleServer.ts`); a new file must be added there.

Anyone can fetch these files without signing in, so they must hold no data and no feature name. Their content security policy allows scripts, styles, fonts, images and requests from the console's own origin only: no inline script or style attribute.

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

`ops/owner-console/database-role.sql` creates the role `dusk_owner_console`. It can read, insert and update `PlatformPolicyState`, read and insert `PlatformPolicyChange` (no update, delete or truncate), and only read `PlatformPolicyRuntime`, `PlatformPolicyGuild`, `GuildClan` and `BlacklistClan`. It grants no other table. It is not a Prisma migration and nothing runs it automatically.

After the platform policy migrations have been applied, a database administrator runs, against the bot's database:

```bash
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f ops/owner-console/database-role.sql
psql "$ADMIN_DATABASE_URL" -c '\password dusk_owner_console'
```

The script sets no password, so the role cannot sign in until the second command. Running the script again is safe, and needed after an upgrade that adds a table or grant: without the grant on `PlatformPolicyGuild` the console shows no server names, and without those on `GuildClan` and `BlacklistClan` it reports holds as unknown and cannot save a clan decision. On PostgreSQL 14 and earlier, every role may create tables in `public` unless that default was revoked; check this before relying on the role.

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

`GET` and `HEAD` on the page files need no session. Every `/api` request needs one; without one the answer is `401 {"outcome":"signed_out"}` whatever the path. Every `POST` needs `Origin` equal to the console's origin, and a save or undo also needs `Content-Type: application/json`. There is no cross-origin access.

| Request | Purpose |
| --- | --- |
| `GET /auth/discord/login` | Sign in. |
| `POST /auth/logout` | Sign out. |
| `GET /api/session` | Who is signed in, and until when. |
| `GET /api/policy` | Saved policy, feature catalog, what the runtime last applied, up to 500 recorded servers and `holds`. |
| `GET /api/history?limit=&before=` | Changes, newest first, at most 100 a page. |
| `POST /api/policy/changes` | `{requestId, expectedVersion, reason, change}` |
| `POST /api/policy/undo` | `{requestId, expectedVersion, reason, version}` |

`change` is `{kind:"set-stage",feature,stage}`, `{kind:"set-test-server",guildId,on}`, `{kind:"set-tester",userId,on}`, `{kind:"set-auto-hold",on}` or `{kind:"set-clan-decision",guildId,clanTag,value}` with `value` `"allow"`, `"hold"` or `"auto"`.

`holds` is `{autoHold, blacklistKnown, truncated, clans}`. `autoHold` is null before the first save. `clans` lists up to 500 linked clans that are held, allowed or blacklisted, leaving out `GUILD_ID`, each `{guildId, clanTag, name, type, decision, blacklisted, held}`; `blacklisted` and `held` are null when they cannot be known. `clans` null means the server clan lists cannot be read; `blacklistKnown` false means a clan missing from the list is not known to be clear. Saves and undos are limited to 30 in 10 minutes. A `service_error` after a save leaves its result unknown: repeat it with the same `requestId`, which is applied at most once.

## Verification

`tests/ownerConsole.server.test.ts` covers sign-in and requests, `tests/ownerConsole.process.test.ts` covers start-up, stopping and what the process loads, and `tests/ownerConsole.postgres.test.ts` runs the process against real PostgreSQL through the role script (`scripts/verify-postgres-suites.sh`). Discord is stubbed in all three; a real sign-in has not been verified.

The screens are tested in a real browser against the compiled console and its real policy store over an in-memory database. It needs Playwright with Chromium and `openssl`, and hosted CI does not run it:

```bash
npm run build
node --test tests/ownerConsole.browser.test.mjs
```

Set `OWNER_CONSOLE_SHOTS` to a folder to write screenshots with sample data.
