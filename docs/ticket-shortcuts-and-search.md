# Ticket commands, delayed closing and search

Part of native tickets ([#2202](https://github.com/tonykslee/ClashCookies/issues/2202)). Like the rest of ticketing, using these works only [where tickets are enabled](ticket-production-pilot.md). Commands can be configured anywhere.

## Custom commands

Staff type a command, such as `!welcome`, as a whole message in an open ticket. It needs the [Message Content intent](ticket-closure.md#message-content-intent).

| To | Run |
| --- | --- |
| Write or edit a reply, with its clan name and link | `/ticket command set trigger:!welcomeak` (opens a form) |
| Create a delayed-close command | `/ticket command set trigger:!ct action:delayed-close` |
| Change the delay | `/ticket command set trigger:!ct close-after-minutes:180` |
| Override the delay once | Staff type `!ct 5m`, `!ct 30m`, `!ct 2h` or `!ct 24h` (a whole number plus `m` or `h`, 1 minute to 7 days); plain `!ct` uses the configured delay; other delayed-close shortcuts take no duration. Archive and deletion run on the existing five-minute recovery sweep after the deadline, so expect up to about five minutes of lag. The saved delay never changes, `{close_time}` shows the actual deadline, and an invalid argument gets a usage message with nothing scheduled. An existing schedule is reported, not overwritten: cancel it, then run `!ct <duration>` again. |
| Limit who can use it | add `roles:@Reps` (`none` returns it to ticket staff) |
| Limit it to some ticket types | add `types:fwa,support` (`none` allows all) |
| List or delete | `/ticket command list`, `/ticket command remove trigger:!ct` |

**Who can use a command:** with no roles listed, the ticket's saved staff roles; with roles listed, those roles instead. Administrators always can. A delayed-close command additionally requires ticket staff, whatever roles it lists. Anyone else is ignored without a reply.

**Placeholders:** `{user}` (mentions the opener), `{username}`, `{number}`, `{type}`, `{clan_name}`, `{clan_link}`, and `{close_time}` in delayed-close commands. The Ticket Tool spellings `{ticket.user}`, `{ticket.user.name}`, `{clan name}` and `{clan link}` also work. Only the opener is ever pinged. Templates are plain text, up to 2,000 characters once filled in.

Each welcome variant is its own command with its own clan name and link, for example:

```
{ticket.user}
# Welcome to [{clan name}]({clan link}) {ticket.user.name}!
```

## Welcome shortcut (`!welcomeRR`)

One saved template serves every clan: `/ticket command set trigger:welcome-template` (opens a form, no `clan-name`, `clan-link`, `roles` or delayed close). Staff then type `!welcome` followed by a tracked clan's **uppercase** short name (set with `/clan configure short-name`), for example `!welcomeRR`, as a whole message in an open ticket. Dusk posts the template with the clan's name, in-game link and **mail channel** (`/clan configure mail-channel`), then deletes the typed command, in that order. If sending fails the command is left in place; if only the delete fails, nothing is posted twice and the failure is logged and audited.

In addition to the placeholders above, the welcome template supports `{mail_channel}` (also written `{mail channel}` or `{RR mail channel}`), and `:name:` shortcodes for the bot's application emoji are expanded (existing `<:name:id>` syntax is used as written). Guild-specific text, the guide link and emoji all live in the template, not in code. Copy-ready Rising Dawn template (paste it into the form that `/ticket command set trigger:welcome-template` opens; it uses only supported placeholders, and `:risingdawn:` and `:crown:` must be bot application emoji names, or replace them with `<:name:id>` tokens):

```
{user}
# :risingdawn: Welcome to [{clan_name}]({clan_link}) {username}!

We are excited to welcome you into our family. If you have any questions, first check https://discord.com/channels/1324040917602013261/1325247418404569179. If you still need help after that, you can ping a :crown: FWA Rep. Don't be afraid to ask questions even a month down the road! Ensure your FWA Base is active when joining. When requesting to join the clan, mention your discord username and let us know when you request to join the clan.

{mail_channel} - FWA War outcomes will be posted here and in game.

See you on the other side!
```

`{mail_channel}` is what makes a saved command the welcome template: only that name accepts it, and a response containing it is never run as a typed shortcut. A runnable ticket command that already uses the name `!welcome-template` keeps working, and saving the template over it (or turning the template back into a runnable command) is refused until you remove or rename one of them.

The command is case-sensitive (`!welcomerr` is ignored), needs a staff member of that ticket (or an Administrator) in an **open** ticket, and also respects the `!welcome commands` entry in `/permission`. A short name shared by two clans, an unusable short name, a missing template, or a missing or foreign mail channel gets an explanation instead of a guess. The template is stored as `!welcome-template`; a runnable `!welcome` command you already have keeps working. Existing per-clan commands such as `!welcomeak` keep working unchanged when typed in lowercase. Typing `!welcomeAK` with the uppercase abbreviation of a tracked clan runs the built-in instead, and `/ticket command list` flags such saved commands (and legacy `!help`/`!thNN` ones, which `!help` no longer lists because they cannot run) so nothing is shadowed silently. Triggers `!help` and `!th10`-`!th19` are built in and cannot be created as new ticket commands.

## Delayed closing

A delayed-close command schedules the ticket to close (default 3 hours) and posts its response with a **Cancel scheduled close** button for ticket staff and administrators.

- Typing it again keeps the original time. To change the time, cancel first. A button only cancels the schedule it was posted for.
- Nothing closes unless the notice was posted and recorded. If the bot stops in between, or the notice's delivery cannot be recorded, the schedule is dropped when it falls due and the ticket is told so.
- **Close** is a reversible soft close and does not cancel a deadline; `!ct` works on open **and** soft-closed tickets (staff only) and still archives and deletes at the deadline. A deadline set before a soft close survives it and a reopen until staff cancel it. **Delete Ticket** deletes immediately and replaces the schedule. See [Close, reopen and delete](ticket-closure.md#close-reopen-and-delete).
- The deadline is saved, so it survives restarts. A sweep runs every 5 minutes, so closing starts up to 5 minutes after the deadline; one that passed while the bot was down starts at startup.
- Closing then follows [the same checks as Delete Ticket](ticket-closure.md#what-closing-and-deleting-does). Permission is checked when it is scheduled, not again at the deadline.
- If a scheduled close is blocked (for example the ticket has threads, or the transcript channel is exposed), the bot posts **one** notice in the ticket saying why, with the Cancel button if closing has not started. It keeps retrying up to 20 times without posting again. Once the cause is fixed, press **Delete Ticket** (on a closed ticket) if it has not closed on its own. If the bot cannot post in the ticket, only the logs show it: `[ticket] event=recovery_failed ticket=<id>`.

## Search

`/ticket search query:<text>` finds tickets by ticket number, opener's Discord username, display name or user ID, or a linked player's name or tag. Results are private, newest first, at most 10, with a link to the saved transcript.

Search access is per ticket and follows the audience the archive was written for: the roles recorded when its transcript upload started (never today's routing, so changing a type's channel or roles does not expose earlier archives; tickets archived before roles were recorded have an unknown audience and are limited to administrators), and the member must really have View Channel and Read Message History on the transcript channel, checked fresh each time. A role that is no longer configured anywhere still finds the archives it was recorded on. A ticket with no archive yet follows its type's effective transcript roles, and its own staff keep handling it from within the ticket's own channel. Once archived, managing its players needs the same audience and channel access (administrators always may). Other tickets are skipped while paging, so they are never listed or counted (a search reads at most 1,000 matching tickets), and an unknown ticket number gets the same answer as one the member cannot manage.

## Linking players

`/ticket player add tag:<tag> [number:<ticket>] [name:<name>]` and `/ticket player remove tag:<tag> [number:<ticket>]`. Without `number`, they apply to the ticket you are in. The ticket's staff, transcript staff and administrators can use them. If no name is given, Dusk uses one it already has for that tag.

## Permissions

Typed `!` commands answer only in the server configured by `GUILD_ID`, and are governed by `/permission` family targets, shown as `!layout commands`, `!clan commands`, `!welcome commands`, `!help commands` and `!ticket commands`. `!help [page]` includes built-in layout/clan commands with access labels and, inside a ticket, only applicable welcome and configured ticket triggers (including `!ct`). It labels access denials `No permission`, wrong context `Ticket only`, and configuration problems `Unavailable configuration`. Outside tickets it lists only the public forms `!ct` and `!welcome<CLAN>` as `Ticket only`; configured triggers, replies and template details stay private. Pages are sent one message per request; follow the `!help N` hint until the final page. Help never includes saved reply text, role IDs or private configuration, and a public clan shortcut shadowed by a configured trigger is marked `Unavailable configuration`. `!ticket commands` can **narrow** who may run configured ticket shortcuts (for example `/permission remove command:prefix:ticket role:@Reps`), but never widens them: each shortcut's own roles, types and the delayed-close staff rule always apply. Removing a named role excludes it even for members who also hold @everyone or other roles; removing @everyone turns the public default off, and `/permission add` of a role then grants it explicitly (see [permissions](permissions.md#typed--command-families)). Every recognized attempt, including these shortcuts, can be audited with `/bot-logs type:prefix-commands`; inside a ticket the log line omits the ticket channel and exact trigger, because the destination may be public.

`/ticket command …` is administrator-only by default. `/ticket search` and `/ticket player …` are open to run but check the ticket roles above; `/permission` can restrict them further.

## Test guild acceptance

Not yet performed. The [production pilot](ticket-production-pilot.md#3-acceptance) covers the essentials. For this fuller list, do the [closure setup](ticket-closure.md#test-guild-acceptance) on a test bot first.

| # | Step | Expected |
| --- | --- | --- |
| 1 | Create two welcome commands with different clans; staff types each in a ticket | Correct opener mention, name, clan and link; only the opener is pinged |
| 2 | The opener types a welcome command | Nothing happens |
| 3 | Create `!ct` with `close-after-minutes:10`; staff types it twice | One notice with a Cancel button, then "already scheduled" with the same time |
| 4 | The opener presses **Cancel scheduled close** | Refused |
| 5 | Staff presses it, then waits past the time | Ticket stays open |
| 6 | Type `!ct`, restart the bot, wait | Ticket closes with one transcript |
| 7 | Type `!ct`, stop the bot until the time passes, start it | Closes shortly after startup |
| 8 | Link a player, close the ticket, search by number, username, user ID, player name and tag | Found each time; the transcript link opens |
| 9 | A member without transcript staff roles runs `/ticket search` | Refused |
| 10 | Type `!ct`, cancel, type it again, then press the first notice's button | The new schedule stays |
| 11 | Add a thread to a scheduled ticket and wait past the time | One notice saying why; no repeats on later sweeps |
| 12 | Save the `welcome-template` template; staff types `!welcomeRR` in an open ticket | Template posted with clan name, link, mail channel and the emoji; only the opener pinged; the typed command is removed after |
| 13 | Type `!welcomerr`, `!welcomeRR` as the opener, in a closing ticket and in an ordinary channel | Ignored; nothing posted or deleted |
| 14 | With `/bot-logs type:prefix-commands` set, repeat 12 and 13 | One safe audit line per recognized attempt (success, denied, failure) and none for ordinary chat |
