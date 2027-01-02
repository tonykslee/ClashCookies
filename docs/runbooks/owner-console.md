# Owner console runbook

Tracking issues: [#2906](https://github.com/tonykslee/ClashCookies/issues/2906) (process) and [#2907](https://github.com/tonykslee/ClashCookies/issues/2907) (screens), part of [#2903](https://github.com/tonykslee/ClashCookies/issues/2903).

**Status: prepared, not applied.** The console, its role script and the [server setup](#put-it-live) are in the repository; nothing has been applied to any server, database, DNS zone or Discord application. The owner's separate approval is needed for each of: the DNS record, the redirect URL on the Discord application, and running `apply` (which adds the HTTPS proxy block, creates the database role and starts the console).

**Sign-in is Discord only.** The console has no passkey of its own yet, so two-factor or a passkey on the owner's Discord account is what protects it.

## What it is

A process of its own (`node dist/OwnerConsole.js`, source `src/OwnerConsole.ts`) through which the platform owner reads and saves the platform feature policy. It does not log in to Discord, starts no poller, and starts and stops independently of the bot: it saves while the bot is stopped, and stopping it does not affect the bot. It serves its own pages and a JSON API; after sign-in the browser is sent to `/`.

A save records the policy and its history. A running bot applies it within seconds and then updates Discord's command lists server by server; a stopped bot applies it when it next starts. The exact rules are in [Platform feature policy](../architecture-contract.md#platform-feature-policy).

**Before the first save,** add every server now in `DISCORD_TEST_COMMAND_GUILD_IDS` (and `BASE_CONTEST_TEST_GUILD_ID`) as a test server, or make that the first saves: a saved policy replaces those settings. Set each personal feature to what its `DUSK_PERSONAL_*` switch gives today.

## Screens

- **Sign-in.** A failed sign-in and another account's sign-in show the same message.
- **Features.** Features still being staged have Off, Test servers and Every server. The others are on by themselves, grouped by what turns them on, and can be turned off everywhere and back on. Where code sets a lower limit the higher stage is disabled.
- **Test servers and testers.** A server is picked by name from the servers the bot has recorded, or added by pasting its ID, and is shown with both. Testers are pasted account IDs.
- **Servers.** Every recorded server: turned on, waiting for room or not; clan count; test-server switch; what Discord did for the applied version; and the [blacklist member ties](../architecture-contract.md#blacklist-member-ties) as counts, never names. A server is flagged, "None flagged" (every blacklisted clan observed within 48 hours), "Not checked yet" or "Check is out of date". Nothing here approves or blocks a server.
- **Clans.** Every clan a server links, plus the home server's own (`TrackedClan`), those needing a decision first, with filters (all, needs a look, won a lose war) and search. Allow, Hold and Back to automatic are saved with a reason; the switch turns automatic holds off and on. The home server's clans have no buttons: it is never held. With no saved policy the screen says nothing is held.
- **Personal.** Whether anyone used the [personal commands](#what-the-personal-screen-counts) in the last 30 days, and for each one the people, uses, failures and last use, split by direct message and server without Dusk. Totals only: no user ID, name or server ID reaches the browser.
- **Changes.** History with reason, before and after, undo and older pages.

Every change asks for a reason. The status at the top comes from the runtime's own record: a version is called applied only when `appliedVersion` has reached it and the heartbeat is at most 90 seconds old. No record reads "Dusk hasn't reported yet", which is what it shows before the bot has run this release. For the applied version the screens count the joined servers Discord has updated, is waiting on or has failed, from the bot's own records only. With nothing saved, the screens say the policy is not in force, and the first save asks for an explicit confirmation that it puts every feature's starting stage in force.

### What the Clans screen can show

- **Blacklist check.** `BlacklistClan` and the saved decisions. An empty or unreadable blacklist shows "Unknown", never clear. "Needs a look" is a blacklisted clan with no decision.
- **Similar lineups.** The `/clan-health` "Similar FWA lineups" computation as captured at the clan's latest sync (`SyncClanReadinessSnapshot`) in the last 7 days; it is not recomputed live. Captures exist only for the home server's tracked clans, and only when the comparison reference was available. Any other FWA clan a server links is compared by the bot from its stored war lineup ([Linked clan health](../architecture-contract.md#linked-clan-health)), and the panel says "From the war lineup" with the lineup's date. "n/a": no complete lineup from the last 7 days, too many unknown weights, or no reference. "Unknown": it could not be read.
- **Last 5 syncs**, oldest first, from the last 60 days. `ClanWarHistory` for clans Dusk keeps history for; for other FWA clans the stored FWA war log. The bot reads it every 12 hours for FWA clans that turned-on servers link and that are on the FWA list, not held (at most 100); other clans have it only if Dusk read it for something else. The log names FWA and blacklisted opponents and records no expected result, so it never shows a mismatch or a lose war won; anything it cannot prove is 🔘. War clans that are not FWA have none.
- 🏴‍☠️ only when the stored expected result is a loss, the war was won and the clan scored over 100 stars.

### What the Personal screen counts

- `/todo`, `/potion` and `/account`, from the bot's hourly command totals (`TelemetryUserCommandAggregate`), counted in the database ([#2962](https://github.com/tonykslee/ClashCookies/issues/2962)).
- A use is personal when it was a direct message, or in a server Dusk has never recorded being in (no `PlatformPolicyGuild` row). A server that has Dusk, or had it since the bot began recording servers, is never counted.
- Nothing before 28 December 2026 is counted: personal use did not exist, and servers Dusk had left earlier are not recorded.
- It reads "Unknown", never zero, when no server is recorded, or when the totals or the server records cannot be read (an older install, until `apply` runs again).
- "Failed" includes a command that answered with its own error message only from the release that added this screen; earlier ones were stored as successes. It does not include invalid input, "link an account first", or a `/todo` page that could show at least one account; one that could check none counts. An `/account` tag Dusk has never seen that does not load counts only when Dusk was too busy to ask. Button presses are not counted at all.

## Page files

The pages are plain HTML, CSS and JavaScript modules in `src/owner-console`, with their own copy of the two fonts and their licences. `npm run build` copies that folder to `dist/owner-console` (`scripts/compile-typescript.js`), so the runtime artifact, which ships `dist`, carries it. The process reads the files once at start and fails to start if one is missing. It serves only the paths in `PAGE_FILES` (`src/services/web/OwnerConsoleServer.ts`); a new file must be added there.

Anyone can fetch these files without signing in, so they must hold no data and no feature name. Their content security policy allows scripts, styles, fonts, images and requests from the console's own origin only: no inline script or style attribute.

## Put it live

`ops/owner-console/setup.py` does the server side: it copies the console out of the bot's current release, writes the console's own settings file (`/etc/clashcookies/owner-console.env`, root only), creates the database role, starts the container `dusk-owner-console` with no public port, and adds one marked `admin.duskhq.xyz` block to the live Caddyfile. It never restarts or changes the bot, database, Grafana, networks, volumes or firewall; Caddy is restarted only when its block changes. It undoes its own changes if anything fails, including Ctrl+C or a dropped connection.

Before you start: the bot's current release must include the console, its platform policy migrations must be applied, and Git Bash must be installed on the workstation. `<login>` below is your usual SSH login for the server.

1. **DNS.** At the DNS provider for `duskhq.xyz`, create one record: type `A`, name `admin`, value the same address as `api`. No `AAAA` or `CNAME` record for `admin`.
2. **Discord.** Developer Portal, the bot's application, OAuth2, Redirects: add `https://admin.duskhq.xyz/auth/discord/callback` and save. Keep the redirects already there.
3. **Your ID.** Discord, Settings, Advanced, turn on Developer Mode, then right-click your name and choose Copy User ID. Turn on two-factor or a passkey for the account.
4. **Make the package** (Windows CMD, in the repository on the approved commit):
   ```bat
   cd C:\Projects\ClashCookies
   bash ./ops/owner-console/build-package.sh
   scp ..\owner-console-setup.tar.gz <login>:
   ```
5. **Check.** This changes nothing:
   ```bat
   ssh -t <login> "rm -rf owner-console && mkdir owner-console && tar -xzf owner-console-setup.tar.gz -C owner-console && cd owner-console && sudo python3 setup.py check --owner-id=<id>"
   ```
   It ends `CHECK PASSED. Nothing was changed.` or `STOPPED:` with the reason. Read what it says it will do.
6. **Apply:**
   ```bat
   ssh -t <login> "cd owner-console && sudo python3 setup.py apply --owner-id=<id>"
   ```
   If the bot has no OAuth client ID and secret, it asks for them; paste them from the Developer Portal (nothing is shown). It ends `CONSOLE IS UP`.
7. Open `https://admin.duskhq.xyz`, sign in, and follow the "before your first save" list that `apply` printed.

### After a bot release

The console keeps running the copy it was installed with, so releases do not affect it. To give it the new release's console, run step 6 again (make and copy a new package first if `ops/owner-console` changed). It keeps the existing settings, and if the new console fails it puts the previous one back. It keeps one previous copy under `/opt/dusk-owner-console/releases`.

If the ingress Caddyfile is ever replaced with the repository's copy, the console block goes with it: run step 6 again.

### Take it off the internet

```bat
ssh -t <login> "cd owner-console && sudo python3 setup.py rollback"
```

Removes only the console's Caddy block and containers and stops the database role signing in. Settings, database data, the copied files and later changes to the Caddyfile stay; `apply` brings it back. It is safe to repeat and after a half-finished `apply`. To also end all sign-in sessions, see [Sessions](#sessions).

### After a host reboot

The console and Caddy restart by themselves (`unless-stopped`) if the Docker service starts at boot. The database restarts only if its own restart policy says so; `check` prints it. The bot does not restart by itself (see [Deployment](../deployment.md)); the console saves policy while the bot is stopped.

### Rehearsal

`sudo bash ops/owner-console/rehearse.sh` runs the whole procedure on a scratch Docker host with real PostgreSQL, Node and Caddy (Caddy's test certificate authority, stand-in DNS), including a forced failure at each stage and a search for planted secrets. It refuses to run where production names exist. Hosted CI runs only the Python unit tests (`tests/test_owner_console_setup.py`).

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

`ops/owner-console/database-role.sql` creates the role `dusk_owner_console`. It can read, insert and update `PlatformPolicyState`, read and insert `PlatformPolicyChange` (no update, delete or truncate), and only read `PlatformPolicyRuntime`, `PlatformPolicyGuild`, `GuildClan` and `BlacklistClan`. For the Servers and Clans screens it can also read the two blacklist member tie tables (counts only) and named columns of `GuildSetup`, `TrackedClan`, `ClanWarHistory`, `FwaClanWarLogCurrent`, `SyncClanReadinessSnapshot` and `LinkedClanHealth`, which leave out channels, roles and player tags. For the Personal screen it can read six columns of `TelemetryUserCommandAggregate`: hour, server ID, user ID, command and the two counts. It grants no other table. It is not a Prisma migration. `setup.py apply` runs it and sets the password (only its SCRAM verifier reaches the server); no deploy or release runs it.

To apply it by hand instead, after the platform policy migrations have been applied, a database administrator runs, against the bot's database:

```bash
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f ops/owner-console/database-role.sql
psql "$ADMIN_DATABASE_URL" -c '\password dusk_owner_console'
```

The script sets no password, so the role cannot sign in until the second command. Running the script again is safe, and needed after an upgrade that adds a table or grant: without the grant on `PlatformPolicyGuild` the console shows no server names, and without those on `GuildClan` and `BlacklistClan` it reports holds as unknown and cannot save a clan decision. Without one of the other read grants only that part of the Servers and Clans screens reads as unknown, and without the one on `TelemetryUserCommandAggregate` the Personal screen does. On PostgreSQL 14 and earlier, every role may create tables in `public` unless that default was revoked; check this before relying on the role.

## Start and stop

On the server `setup.py` runs the console as the container `dusk-owner-console`; `sudo docker restart dusk-owner-console` restarts it. Elsewhere:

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
| `GET /api/overview` | What the Servers and Clans screens show, read when they open: `{blacklistKnown, similarKnown, homeKnown, truncated, servers, clans}`, at most 500 of each, null for a list that cannot be read. Cached for 15 seconds or until the policy version changes. |
| `GET /api/personal-use` | What the Personal screen shows: `{since, use}`, with `use` `{people, commands: [{command, total, direct, server}]}` and each of the last three `{people, uses, failed, lastUsedAt}`. `use` is null when unknown. Cached for 15 seconds. |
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
