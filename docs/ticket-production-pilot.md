# Native ticketing production pilot

The owner approved accepting native tickets ([#2202](https://github.com/tonykslee/ClashCookies/issues/2202)) in production with a restricted test panel, instead of on a separate test bot. Ticket Tool stays in service throughout.

Tickets run in production only when the bot is in active mode with `POLLING_ENV=prod` **and** `NATIVE_TICKETS_PRODUCTION_ENABLED=true`. Unset, they are off. Staging and mirror runtimes stay off regardless.

The flag is bot-wide, not per server: any server that publishes a ticket panel can use it. Who can open a ticket is controlled by who can see the panel channel.

## 1. Before activation

Do these in order.

1. **Enable Message Content Intent.** [Discord Developer Portal](https://discord.com/developers/applications) > the production application > **Bot** > **Privileged Gateway Intents** > turn on **Message Content Intent** > save. Reload the page and confirm it stayed on. A bot in 100 or more servers also needs Discord's approval.
   If the bot requests the intent while this is off, Discord rejects the login: the new release fails its health check and the bot can be left offline until manual recovery.
2. **Check bot permissions** listed in [ticket closing](ticket-closure.md#bot-permissions).
3. **Edit the production runtime environment file** (the private file the deployment receiver passes to the container). Confirm it already has `POLLING_ENV=prod`, then add, without quotes:

   ```
   DISCORD_MESSAGE_CONTENT_INTENT=true
   NATIVE_TICKETS_PRODUCTION_ENABLED=true
   ```

   Edit it just before deploying. A changed file takes effect only when a new release is activated, and until then the running release's restart procedure refuses it. If you need to restart the current release first, undo the edit.
4. **Deploy** a release containing this change through the [normal procedure](deployment.md). The first release with ticketing also applies its database migrations, so the usual backup confirmation matters.
5. **Check the startup log** for:

   ```
   [ticket] event=availability enabled=true message_content_intent=true
   ```

## 2. Restricted setup

Create these new in Discord. Do not reuse or change any Ticket Tool panel, category, role, channel or command.

| Item | Who can see it |
| --- | --- |
| Roles `Ticket Pilot` (testers) and `Ticket Pilot Staff` | Give them to test accounts only |
| Channel `#pilot-panel` | The two pilot roles and the bot |
| Category `Ticket Pilot` | The bot |
| Channel `#pilot-transcripts` | `Ticket Pilot Staff`, administrators and the bot. Not testers |

Then run:

1. `/ticket setup transcript-channel:#pilot-transcripts staff-roles:@Ticket Pilot Staff`
2. `/ticket panel create key:pilot channel:#pilot-panel`
3. `/ticket type create key:pilot label:Pilot category:Ticket Pilot staff-roles:@Ticket Pilot Staff panel:pilot`
4. `/ticket type edit key:pilot` and fill in the opening message. Optionally configure the intro as embeds with `/ticket embed add key:pilot` (color, title, description, image, thumbnail), set a guild default with `/ticket embed default`, and check the result with `/ticket embed preview key:pilot`; the embeds replace the single opening message. Check them in step 2 of the acceptance table
5. `/ticket type enable key:pilot`
6. `/ticket panel publish key:pilot`
7. `/ticket command set trigger:!pilothello` with no other options, and enter any reply containing `{user}` in the form
8. `/ticket command set trigger:!pilothello types:pilot`
9. `/ticket command set trigger:!pilotclose action:delayed-close close-after-minutes:10 types:pilot`

Use these `!pilot…` names so no command is shared with Ticket Tool.

## 3. Acceptance

Three accounts: a tester (`Ticket Pilot`), pilot staff, and an outsider with neither role. Use only made-up content.

| # | Step | Expected |
| --- | --- | --- |
| 1 | Outsider looks for `#pilot-panel` and `#pilot-transcripts` | Neither is visible |
| 2 | Tester chooses **Pilot** on the panel | Private channel with the opening message, the configured intro embeds in order (or the legacy opening message), **Claim** and **Close**; outsider cannot see it |
| 3 | Tester chooses it again, straight away, without refreshing Discord | The dropdown is back to its placeholder after every choice, so the same type can be chosen again; pointed to the existing ticket (reply visible only to the tester). The panel message is edited in place, not reposted |
| 4 | Staff presses **Claim** | Claimed |
| 5 | Post text, upload an image and paste an image link | All visible in the ticket |
| 6 | Staff types `!pilothello`, then the tester does | One reply for staff, mentioning only the tester; nothing for the tester |
| 7 | Staff types `!pilotclose` twice; tester presses **Cancel scheduled close**; staff presses it | Same time both times; tester refused; staff cancels |
| 8 | Staff runs `/ticket player add tag:<a real player tag>` in the ticket | Linked |
| 9 | Give an outsider role access to `#pilot-transcripts`, press **Close** and confirm, then **Delete Ticket**, then remove the access | Close works; Delete is refused; the ticket stays closed and can be reopened |
| 10 | Press **Close** and confirm | One transcript uploaded, then the channel is deleted |
| 11 | Open the transcript | Text and authors present; no images, file names or links |
| 12 | Staff runs `/ticket search` by ticket number and by player tag; outsider tries it | Found, with a working transcript link; outsider refused |
| 13 | Open another ticket, type `!pilotclose` and wait 15 minutes | Closes by itself with one transcript |
| 14 | Open and close a Ticket Tool ticket as usual | Unchanged; Dusk posts nothing in it |
| 15 | Run `/ticket embed default color:#5865F2`, then `color:none` (no `key`), then republish the panel | Both succeed; panels and embeds without their own color show the default, then Discord's default. Also try choosing a type that fails (for example disabled) and confirm the dropdown still resets |
| 16 | In the ticket, staff runs `/ticket add user:<a made-up outsider>`, then again; outsider posts; outsider tries **Claim**, **Close**, `!pilothello` and `/ticket add` | First reply says added, second says already has access (private); outsider sees the ticket, can post, react, embed and attach; all four actions refused |
| 17 | Staff runs `/ticket add role:<a test role>`, `/ticket remove role:<it>`, then tries `/ticket add role:@everyone`, `/ticket add user:<the opener>`, `/ticket remove user:<the opener>` and `/ticket remove role:<pilot staff role>` | Role added then removed; every protected or unsafe target refused with an explanation; opener and staff keep access |
| 18 | Add the outsider again, then press **Close** and confirm; try `/ticket add` in the closed ticket; press **Reopen Ticket**, **Close** again and **Delete Ticket** | Close removes the opener's and the outsider's access; the add is refused until reopened; reopening restores only the opener; Delete uploads the transcript and deletes the channel |
| 19 | Run `/ticket settings`, `/ticket panel list`, `/ticket panel view key:pilot`, `/ticket type view key:pilot` | Private, each under 2000 characters; unset values, explicit overrides and inherited defaults (default color, transcript channel and readers) are labelled; panel view shows the message link and dropdown order |
| 20 | Set a type's `emoji` to a custom emoji from a server the bot is in or a bot application emoji (`a_cheer`, `:a_cheer:` or its full token), then to one that exists nowhere the bot can see | The first saves as the canonical token; the second is refused. Unicode, static and animated custom emoji, including application emoji, all publish |
| 21 | With a custom emoji set on a type, delete that emoji, then `/ticket panel publish key:pilot` | Publish succeeds with every enabled type in its configured order (the application emoji inventory is read once; if it cannot be read, publish stops with a retry message and changes nothing); the affected type has no emoji and a private warning names it with the `/ticket type edit key:<type> emoji:none` fix |

Record results on [#2202](https://github.com/tonykslee/ClashCookies/issues/2202). Do not open the panel to real members until every step passes and the owner approves.

Restart recovery is covered by automated tests and is not forced in production. The longer lists in [ticket closing](ticket-closure.md#test-guild-acceptance) and [ticket commands](ticket-shortcuts-and-search.md#test-guild-acceptance) are optional extra checks.

## 4. If something goes wrong

### Immediately, from Discord

No deployment needed.

1. **Stop new tickets:** `/ticket type disable key:pilot`.
2. **Stop automatic closing:** press **Cancel scheduled close** in any ticket that has one, and run `/ticket command remove trigger:!pilotclose`.
3. **If closing or deletion itself looks wrong, freeze it:** in `#pilot-transcripts`, add a permission override for the bot **denying Attach Files**. Every closure, including retries, is then refused and ticket channels are kept. This has no effect if the bot has Administrator. Remove the override to resume.
4. Keep using Ticket Tool. It is unaffected.

### Turning ticketing off

1. Delete the open or closed pilot tickets first. With ticketing off, **Close**, **Reopen** and **Delete** are refused and unfinished deletions stop being retried; soft-closed tickets stay hidden from their openers and cannot be reopened or deleted, so reopen or delete them while ticketing is still enabled, before turning it off. If closing is the problem, leave the channels in place.
2. In the runtime environment file, set `NATIVE_TICKETS_PRODUCTION_ENABLED=false`. It takes effect when the next release is activated.
3. Delete the pilot panel message.

Leave `DISCORD_MESSAGE_CONTENT_INTENT` and the Developer Portal setting as they are. If you do remove them, remove the variable first and turn off the portal setting only after that release is running.

Do not roll back the release or its migrations to turn tickets off. Ticket records are kept, and turning the flag on again resumes them, including any scheduled close that has since come due.

**Rolling the application back is safe only when no ticket is soft-closed.** Older releases do not recognize the `SOFT_CLOSED` ticket state and fail to read such rows. Before any rollback, with ticketing still enabled (turning it off first blocks reopening and deleting), reopen or delete every soft-closed ticket and confirm `SELECT count(*) FROM "Ticket" WHERE status = 'SOFT_CLOSED';` returns `0`; never revert the migration (see [Migration and rollback](ticket-closure.md#migration-and-rollback)). If tickets are soft-closed, roll forward instead.


## Recruitment onboarding gate

`recruitment` is off for every type and is not part of the pilot. Enable it per type only after closure has been verified with a test screenshot (see [Recruitment onboarding and screenshots](ticket-closure.md#recruitment-onboarding-and-screenshots)). Clan recruitment profiles and applicant preferences (#2204 M6) additionally need the additive `20261216000000_add_clan_recruitment_profiles` migration (one new table and three nullable `TicketRecruitment` columns; no existing data changes; application rollback does not require reverting it). Deploying it needs the `20261212120000_add_ticket_recruitment` migration, which adds one boolean column (default false) and two new tables, and is not yet applied anywhere; disabling the type stops new intake and existing tickets still clean up on close.

### Recruitment profiles and preferences acceptance (#2204 M6)

Run on the test guild only, after the migration is applied and with `recruitment` enabled on a test type. Use made-up applicants and test clans; record results on [#2204](https://github.com/tonykslee/ClashCookies/issues/2204).

| # | Step | Expected |
| --- | --- | --- |
| R1 | `/recruitment profile list` as an administrator, before configuring anything | Private; every managed clan shows **not configured** |
| R2 | `/recruitment profile set clan:<test clan> type:A accepting-recruits:true`, then `family-friendly:true` alone, then `/recruitment profile view` | Saved privately; the second change keeps the first values; view shows A, family-friendly yes, accepting yes |
| R3 | Run `set`, `view` and `list` as a member with neither the FWA Leader role nor Administrator; then grant `recruitment:profile:view` only with `/permission` and retry | Refused with a permission message; only `view` works after the grant |
| R4 | `/recruitment profile set clan:<untracked tag> type:A` and `type` omitted with no other value | Refused with an explanation; nothing changes |
| R5 | In a second server (if available), `/recruitment profile list` | Clans from the first server's configuration show **not configured** there |
| R6 | In a recruitment ticket, the applicant presses **Preferences**, chooses type B and "Family-friendly clan required" | Private pickers pre-fill with saved values; nothing is posted publicly |
| R7 | The applicant selects accounts, adds weight and base, presses **Done** | One review panel appears (single ping to the configured roles) showing the saved preferences |
| R8 | Staff approves one weight; the applicant then changes preferences to type A / no preference | The same panel message is edited in place (no new message, no ping); the approval and base statuses are unchanged and no item returns to pending |
| R9 | Someone else presses **Preferences** on the opening message or uses the applicant's picker | Refused ("Only the applicant") |
| R10 | Soft-close the ticket, then try the old picker; reopen and retry | Refused while closed; works again once reopened |
| R11 | Applicant submits weight `141k`, then corrects it to `185k`; staff open the panel and pick the weight | Panel and individual view show expected storage **28,200** then **37,000** (never the previous value); an applicant with no weight shows "unknown", never 0 |
| R12 | Approve a weight that differs from an existing entry | Confirmation shows the existing entry, the storage for the submitted weight and an **Open base screenshot** link; the note says the image may not show storage |
