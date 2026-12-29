# Guild permission and settings scope audit (#2287 Phase 2)

Static audit of `dev@c3b09ca1`, revalidated after merging `dev@d8052862`. It records what is still shared between servers after the command-permission slice. No production data was read.

## Reachability today

This section and the command-permission table below record the audit as it stood then; the current command sets are under "Public command rollout boundary" and the sections after it.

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

`/permission` is pilot-only: it is registered, and the dispatcher, autocomplete and list paginator honor it, only in servers listed in `DISCORD_TEST_COMMAND_GUILD_IDS` (and never in a platform-denied server). The public rollout flag (`DUSK_PUBLIC_GUILD_COMMANDS`) does not reach it, a server removed from the pilot list loses it at runtime and has any stale registration deleted on the next rollout pass, and explicit revocation removes it with the safe commands. It lives in `ADDITIONAL_PILOT_COMMAND_NAMES`, separate from the public `ADDITIONAL_SAFE_COMMAND_NAMES`. There it can show and change only the targets of commands in the non-primary sets (`ADDITIONAL_GUILD_COMMAND_NAMES`), minus `clan:*` and the primary-only linking targets (`link:create` is offered, for tag-only self-linking, with default everyone access). FWA, raid, ticket and other targets, and the `!` families that answer only in `GUILD_ID`, are refused ("Unknown command target"), absent from autocomplete and not listed, so another server cannot browse or pre-configure unreviewed commands. `GUILD_ID` keeps every target. `/permission add` and `remove` stay Administrator-only until that server grants a role, and each server's grants apply only to itself. A server with no stored policy gets the built-in defaults; in particular, a restriction the primary server placed on `/announce` or `/dusk` does not apply in a test server.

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

## Public command rollout boundary (#2797)

`services/AdditionalGuildCommandRegistration.ts` is the one place that decides which commands a server other than `GUILD_ID` gets.

| Set | Commands | Who gets them |
| --- | --- | --- |
| Public | `/help`, `/announce`, `/dusk`, `/link`, `/accounts`, `/todo`, `/remindme` | pilots, and every allowed server while `DUSK_PUBLIC_GUILD_COMMANDS` is on |
| Pilot only | `/permission`, `/shop`, `/roster`, `/developer` | pilots |
| Gated | `/clan`, `/duskit`, `/transfer-hub`, `/base-contest` | pilots, and public servers the feature's gate allows (turned on with a clan; Duskits on in the server's settings; transfer scope; `BASE_CONTEST_TEST_GUILD_ID`) |

The flag is off by default. Registration is per command (fetch, then create/edit/delete), never a bulk replacement, and leaves the primary guild path unchanged. Each pass deletes stale pilot-only and unapproved gated commands from the non-pilot servers it reaches; an unreadable Duskits or transfer setting changes nothing. A `/dusk setup` save that changes a Duskits or transfer gate re-registers that one server at once; other changes apply on the next pass (startup or join). The Duskits, transfer and contest handlers check their gates on every use. With the flag unset, non-pilot servers are not visited, so a removed pilot's old entries stay listed but are refused; setting the flag to `false` removes every audited name from allowed non-pilot servers. Unknown or malformed platform policy prevents registration, and `!guild-access ban ID reason` revokes one server.

`/dusk` and `/clan` carry an Administrator `default_member_permissions` in non-primary payloads; a server with a leader role gets `/clan` without it. Commands with any member-facing use, including `/announce local-time`, stay visible.

Shared reads and writes of the public commands:

| Command | Shared reads | Shared writes |
| --- | --- | --- |
| `/link` | the caller's `PlayerLink` rows, and whether a named tag is linked | `create`: a `PlayerLink` for the caller when the tag has no owner; `verify`: ownership proven by API token; `delete`: the caller's own row |
| `/accounts` | the caller's links; game data for those accounts (current player, war weights, FWA catalogues, tracked-clan rep badges); activity rows of the asking server only; profile panels of the caller's own accounts | Refresh updates the stored current-player data for the caller's accounts |
| `/todo`, `/remindme` | see below | see below |

`/announce`, `/dusk` and `/base-contest` keep the boundaries audited in #2586: template reads and writes target the invoking server, wallet and history are private and caller-only, and contest entries and ballots are private and server-scoped. `/duskit` follows the server's own Duskits settings (`services/DuskitsAvailability.ts`, shared with its handler), so a server with an approved transfer scope also offers enrollment. A server still on legacy environment settings uses the same legacy checks as the handler.

Component IDs for `/link` pages, `/accounts`, `/todo` and `/remindme` pass the same gate in the dispatcher.

Open risk: tag-only `create` lets a member of any public server claim a tag that nobody has linked. It never replaces an owner, and `/link verify` recovers the tag. The command and the website each limit a member to 10 attempts per 10 minutes (`LINK_ATTEMPTS`, counted separately per surface and reset on restart).

## Server clan list (#2796)

`/clan` in a pilot server is `commands/GuildClan.ts`, not the FWA `/clan`: `add`, `remove` and `list`, Administrator-only, private replies. It reads and writes `GuildClan` for the invoking server, plus one Clash API clan lookup per `add`; it never touches `TrackedClan`. A clan's `FWA` type is only the server's choice and starts no FWA work. It became public for turned-on servers in #2792 (see below), and `/permission` offers no `clan:*` targets outside `GUILD_ID` because those name FWA subcommands. `/help` outside `GUILD_ID` lists only the commands registered there.

## Linking in other servers (#2797)

`PlayerLink` is one global table. Outside `GUILD_ID`, `/link` offers `create` (tag only, for the caller, never replacing an owner; a tag held by someone else is refused without naming them), `verify` (writes a link after the Clash API accepts the player token), `status` (the caller's links) and `delete` (the caller's own, never the administrator override); `/accounts` shows only the caller's accounts, with no tag or user lookup, autocomplete, weight entry or todo button. No server can replace or remove another member's tag.

## `/todo` and `/remindme`

Both act only on the requesting member's own linked accounts. Reads: PlayerLink, todo snapshots, shared game data for those accounts, and (for `/todo`) only the requesting server's `GuildClan` list. Writes: the member's own reminder rules and todo usage rows. No server setting is written. Background refresh for these users is bounded (below). A turned-on public server with clans adds its own list's evidence reads, bounded below.

## Public release readiness (nothing is switched on)

`DUSK_PUBLIC_GUILD_COMMANDS` is still off. Moving another name into the public set is a code change and needs the owner's approval.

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

Before switching the flag on: these figures come from the code, not from production measurement. Check how many accounts hold reminders today and watch queue depth after opening to the first extra servers.

## Rosters in other servers

`/roster` is a pilot command. Outside `GUILD_ID`:

- Only CWL rosters, and only for clans the server added with `/clan add`. The clan picker lists only those.
- `/roster season`, member import and setting account weights are refused. Weights are shared by every server.
- Creating or refreshing a roster never writes the CWL registry, CWL state or FWA member data.

## Public `/clan` and `/roster` (#2792)

Static audit; no production data was read.

### `/clan`: public for turned-on servers with at least one clan

It has no components, modals or autocomplete. It enforces its own permissions, so the dispatcher's role policy (which names the FWA `/clan`) is skipped for it. The handler refuses a public server that is not turned on, because an old registration can outlive that.

| Subcommand | Who | Reads and writes |
| --- | --- | --- |
| `add` | Administrator | one Clash API clan lookup; writes this server's `GuildClan` under the 5-clan limit and the shared 100-clan limit (`GuildClanService.add`) |
| `remove` | Administrator | this server's `GuildClan` |
| `list` | Administrator, leader role | this server's `GuildClan` |
| `health`, `cwl` | Administrator, leader role | only a clan on this server's list; game evidence stored per clan tag, plus one clan lookup for names in `health`; no links or Discord ids |
| `raids` | Administrator, leader role | this server's raid records for a listed clan |
| `points` | Administrator | the points balance of this server's FWA clans and their current opponents; no writes |
| `rewards` | Administrator, pilots only | edits Duskit amounts; omitted from the public payload and refused by the handler |

`points` cost: at most 10 balances per use (5 clans and opponents), one at a time, cached 90 seconds per clan tag and shared between servers. Every scrape still passes the points site's direct-fetch gate. There is no per-server cooldown, so this is worth watching as public FWA servers are added.

### `/roster`: not public (fails the audit)

It stays in the pilot-only set. Before it can be public:

1. It reads the global `PlayerLink` table for any account or Discord user, which `/link` and `/accounts` deliberately do not do outside `GUILD_ID`. `manage` with `user:` or `players:` (and its autocomplete), the post settings `Add User` menu, `list user:`, `report`/`ping` and the signup board can show which Discord user holds any tag, or which tags any Discord user holds. Since any clan can be added by tag, the report covers members of clans the server does not run.
2. The `group`, `target_group` and `players` autocompletes, the posted board's `Refresh` button, the report's `Ping roster` button and the `Opt-out` button load a roster by id without checking that it belongs to the asking server. Ids are unguessable and come from the server's own messages, but nothing enforces it.

Done in this change, for pilot servers: the leader role manages rosters but cannot change display columns, delayed signup roles or a roster's Discord role (which Dusk would assign to signed-up members), and the CWL switch refuses `/roster` commands. Already posted boards and open panels keep working while CWL is off.

