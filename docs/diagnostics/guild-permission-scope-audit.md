# Guild permission and settings scope audit (#2287 Phase 2)

Static audit of `dev@c3b09ca1`, revalidated after merging `dev@d8052862`. It records what is still shared between servers after the command-permission slice. No production data was read.

## Reachability today

Slash commands are registered in `GUILD_ID`, and only `/help`, `/announce`, `/dusk` and `/base-contest` in opted-in test servers (`DISCORD_TEST_COMMAND_GUILD_IDS`). `!` clan, layout, help and welcome shortcuts answer only in `GUILD_ID`. Global state written by any other command is therefore not reachable from a second server through registered commands today. It becomes reachable as soon as that command is registered elsewhere, so each row below blocks widening registration.

## Command permission policy (isolated by this slice)

| Access | Before | After |
| --- | --- | --- |
| `CommandPermissionService` policy reads (every gated command, button, modal and `!` family) | four global `command_roles*` keys per target | the asking server's keys |
| `/permission add`, `remove`, `list` | same global keys | the asking server's keys |
| `/post sync time` leader-role fallback | global `command_roles:post*` | the asking server's keys |
| Clan rep-role conflict check | every `command_roles%` and `fwa_leader_role%` row | the checked server's rows |
| Unused whitelist setters on the service | wrote global keys, no callers | removed |
| Public command directory | built-in defaults only, never stored policy | unchanged |

`fwa_leader_role:<guildId>`, ticket staff roles, autorole, rosters and base-contest eligibility were already per server.

`/permission` is pilot-only: it is registered, and the dispatcher, autocomplete and list paginator honor it, only in servers listed in `DISCORD_TEST_COMMAND_GUILD_IDS` (and never in a platform-denied server). The public rollout flag (`DUSK_PUBLIC_GUILD_COMMANDS`) does not reach it, a server removed from the pilot list loses it at runtime and has any stale registration deleted on the next rollout pass, and explicit revocation removes it with the safe commands. It lives in `ADDITIONAL_PILOT_COMMAND_NAMES`, separate from the public `ADDITIONAL_SAFE_COMMAND_NAMES`. There it can show and change only the targets of commands registered in that server (`help`, `announce`, `dusk`, `base-contest` and `permission` itself). FWA, raid, ticket and other targets, and the `!` families that answer only in `GUILD_ID`, are refused ("Unknown command target"), absent from autocomplete and not listed, so another server cannot browse or pre-configure unreviewed commands. `GUILD_ID` keeps every target. `/permission add` and `remove` stay Administrator-only until that server grants a role, and each server's grants apply only to itself. A server with no stored policy gets the built-in defaults; in particular, a restriction the primary server placed on `/announce` or `/dusk` does not apply in a test server.

Verification: `tests/commandPermissionGuildScope.postgres.test.ts` against real PostgreSQL covers two-server read/write isolation, the narrowed target set, refused out-of-scope writes (no rows written) and per-server enforcement of `permission:add`. Adding a command to either set widens what `/permission` can configure there, so it needs the same audit as registering it.

## Still shared between servers (not changed)

| State | Writers | Why not in this slice |
| --- | --- | --- |
| `BotSetting` Google Sheet ids and tabs | `/sheet link`, `/sheet unlink` | Needs an owner decision: per-server sheets or one platform sheet |
| `TrackedClan` columns not yet covered by `TrackedClanGuildConfig`, `RaidTrackedClan`, `CwlTrackedClan` | `/clan` | Clan identity and configuration conversion (DB-C), needs migration decisions |
| `LayoutRecord`, `FwaLayouts`, layout and FWA weight alert configuration | `/layout`, `/fwa` | Shared-versus-server-owned is undecided; schema change |
| Heat-map reference, native regeneration and Compo activation settings | staff FWA commands, schedulers | Platform-wide reference data; who may operate it is a platform-permission decision |
| User time zone and last-viewed preferences | the user | Personal and portable by design |
| Platform guild denylist and its audit (merged from `dev@d8052862`) | the platform owner | Platform-wide by design; it governs servers rather than belonging to one |
| Activity, points-fetch and link-sync job state | schedulers | Operational state, not server settings |

This table covers `BotSetting` and the clan and layout configuration models. It is not a column-by-column audit of every unscoped Prisma model.

## Public command rollout boundary

The default-off `DUSK_PUBLIC_GUILD_COMMANDS` switch can add only the #2586 audited set: `/help`, `/announce`, `/dusk`, and `/base-contest`. Additional guild command registration is per-command (fetch then create/edit), never a bulk replacement, and leaves the primary guild path unchanged. Startup takes one fresh `PlatformGuildAccess` snapshot for all joined guilds; each later join refreshes once. Unknown or malformed policy prevents registration. Slash, autocomplete and recognized Help/Dusk/Base Contest controls check the same feature gate and policy, so stale registrations and controls are inert after revocation. The owner can revoke a single guild with `!guild-access ban ID reason`; no other guild is changed. Setting the flag explicitly to `false` removes these four command names from allowed non-pilot guilds during startup, while preserving pilots, denied guilds and the primary registry. Existing explicitly configured pilots remain an independent route, still subject to the platform denylist.

The set's handlers retain their existing boundaries: announcement template reads/writes target the invoking guild and require Manage Server; announcements require channel send permission and constrain role mentions to that guild. Dusk wallet and history are private and caller-only, while market and transfer buttons remain behind their own guild gates. Base-contest remains behind its per-guild operator gate; setup and resolution require Administrator, and entries/ballots are private and guild-scoped. `/permission`, `/dusk-admin`, link/account mutations and all other commands remain unavailable in additional guilds.

Next slices before widening beyond these four: (1) audit shared `TrackedClan` and FWA/layout readers/writers and decide which data is platform-wide versus guild-owned; (2) audit raid/war data, points and collectors for cross-guild reads and event fan-out; (3) decide per-guild sheet configuration and permission management; (4) separately review verified link operations, ownership impact and account linking before exposing any `/link` path. The current remaining shared-state table is not a full audit of every Prisma model, so these domains stay blocked.

## Server clan list (#2796)

`/clan` in a pilot server is `commands/GuildClan.ts`, not the FWA `/clan`: `add`, `remove` and `list`, Administrator-only, private replies. It reads and writes `GuildClan` for the invoking server, plus one Clash API clan lookup per `add`; it never touches `TrackedClan`. A clan's `FWA` type is only the server's choice and starts no FWA work. It is pilot-only (the public rollout flag does not register it), and `/permission` offers no `clan:*` targets outside `GUILD_ID` because those name FWA subcommands. `/help` outside `GUILD_ID` lists only the commands registered there.

## Linking in other servers (#2797)

`PlayerLink` is one global table. Outside `GUILD_ID`, `/link` offers only `verify` (writes a link after the Clash API accepts the player token), `status` (the caller's links) and `delete` (the caller's own, never the administrator override); `/accounts` shows only the caller's accounts, with no tag or user lookup, autocomplete, weight entry or todo button. Token-proven ownership applies to every server, so no server can claim or remove another member's tag. Tracked-clan data is not read.

## Pilot additions: `/todo` and `/remindme`

Both act only on the requesting member's own linked accounts. Reads: PlayerLink, todo snapshots, shared game data for those accounts, and (for `/todo`) only the requesting server's `GuildClan` list. Writes: the member's own reminder rules and todo usage rows. No server setting is written. Public rollout still needs a bound on snapshot refresh for activated users.

## Public release readiness (nothing is switched on)

Pilot-only today: `/permission`, `/clan`, `/link`, `/accounts`, `/shop`, `/todo`, `/remindme`. `DUSK_PUBLIC_GUILD_COMMANDS` registers only the safe set, so none of these can reach other servers through that flag. Making one public is a code change (move its name to the safe set) and needs the owner's approval.

Background cost that grows with other servers:

| Work | Bound | Calls per pass |
| --- | --- | --- |
| Server clan evidence (15 minutes) | 100 clans a pass, taking turns above that; 10 clans per server | per clan: 1 war read if competitive, 1 member read, plus CWL reads on days 1-12 |
| To-do refresh outside tracked clans | 500 accounts per activity cycle, taking turns above that | up to 1 player read per account |
| Personal reminders (every minute) | 250 accounts a pass, taking turns above that; 100 rules per member | up to 1 player read per account |

Game API budget: all of the bot's requests share one queue with a 120 ms base spacing (`COC_REQUEST_QUEUE_BASE_SPACING_MS`), so about 8 requests a second or 500 a minute before any rate-limit slowdown. At the bounds above:

- Personal reminders can take at most 250 a minute, half that budget. With more than 250 distinct accounts holding reminders, each is re-read every few minutes instead of every minute, so a reminder can arrive for an attack just made.
- The server clan pass is at most about 200 reads in 15 minutes outside CWL, plus CWL reads on days 1-12.
- The to-do cycle is at most 500 reads, about a minute of the whole budget, per cycle.

Before approving: these figures come from the code, not from production measurement. Check how many accounts hold reminders today and watch queue depth after opening to the first extra servers.

## Rosters in other servers

`/roster` is a pilot command. Outside `GUILD_ID`:

- Only CWL rosters, and only for clans the server added with `/clan add`. The clan picker lists only those.
- `/roster season`, member import and setting account weights are refused. Weights are shared by every server.
- Creating or refreshing a roster never writes the CWL registry, CWL state or FWA member data.

