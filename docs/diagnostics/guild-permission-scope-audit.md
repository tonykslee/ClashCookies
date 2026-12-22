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

`/permission` is registered, with the other audited commands, only in servers listed in `DISCORD_TEST_COMMAND_GUILD_IDS`. There it can show and change only the targets of commands registered in that server (`help`, `announce`, `dusk`, `base-contest` and `permission` itself). FWA, raid, ticket and other targets, and the `!` families that answer only in `GUILD_ID`, are refused ("Unknown command target"), absent from autocomplete and not listed, so another server cannot browse or pre-configure unreviewed commands. `GUILD_ID` keeps every target. `/permission add` and `remove` stay Administrator-only until that server grants a role, and each server's grants apply only to itself. A server with no stored policy gets the built-in defaults; in particular, a restriction the primary server placed on `/announce` or `/dusk` does not apply in a test server.

Verification: `tests/commandPermissionGuildScope.postgres.test.ts` against real PostgreSQL covers two-server read/write isolation, the narrowed target set, refused out-of-scope writes (no rows written) and per-server enforcement of `permission:add`. Adding a command to `ADDITIONAL_GUILD_COMMAND_NAMES` widens what `/permission` can configure there, so it needs the same audit as registering it.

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
