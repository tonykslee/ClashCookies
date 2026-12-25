# Ticket closing, transcripts and attachment privacy

Applies to native tickets ([#2202](https://github.com/tonykslee/ClashCookies/issues/2202)) and the retention requirement in [#2203](https://github.com/tonykslee/ClashCookies/issues/2203).

Tickets run in an active-mode local development runtime, and in active-mode production only when `NATIVE_TICKETS_PRODUCTION_ENABLED=true`. For production setup, acceptance and switching off, follow the [production pilot](ticket-production-pilot.md).

## Close, reopen and delete

**Close** is reversible (follow-up [#2346](https://github.com/tonykslee/ClashCookies/issues/2346), related [#2202](https://github.com/tonykslee/ClashCookies/issues/2202)). It never archives or deletes anything; **Delete Ticket** (and a scheduled `!ct` deadline) runs the terminal closure described in [What deleting does](#what-closing-and-deleting-does).

1. The opener, the ticket's saved staff roles or an administrator presses **Close** and confirms. Permission is checked on both clicks, against current roles and the ticket's own channel.
2. `TicketLifecycleService` saves the durable `SOFT_CLOSED` state first (distinct from `CLOSING` and the terminal `CLOSED`). From then on nothing that requires an open ticket works: claims, `/ticket add|remove`, recruitment and applicant changes, plain `!` replies and `!welcome`.
3. It then **denies the opener View Channel with a member overwrite** (which also beats any saved staff role the opener holds; only Discord's Administrator bypass cannot be removed), withdraws every supplemental participant and clears the supplemental lists. Saved staff roles, administrators and the bot keep access.
4. Dusk re-reads the channel from Discord and only reports the ticket closed once the opener is denied, supplemental access is gone and nobody unexpected can see it. Otherwise it says some changes are not confirmed yet and keeps retrying (startup and every 5 minutes).
5. It disables the opening message's buttons and posts one closed-state message with **Reopen Ticket** and **Delete Ticket**. Messages, claim, recruitment data and attachments are untouched, and the opener's reservation (`openKey`) is kept, so asking for another ticket of that type answers that staff must reopen the closed one; no duplicate is created and the channel is not revealed.

**Reopen Ticket** (ticket staff and administrators, rechecked on every press): is refused until the closed-state access has been verified ("still being closed"). It then takes the ticket's exclusive work lease, saves a reopen intent, restores exactly the opener's original access, verifies the channel is private again (the same check used when a ticket opens), then returns the ticket to `OPEN` in one write that is conditional on still holding the lease. Supplemental participants are **not** restored; staff re-add them with `/ticket add`. A failure rolls back under the same lease (opener hidden and verified again); an interruption is rolled back by the recovery sweep once the lease expires. Success is never reported before the ticket is `OPEN`.

**Serialized permission changes.** Every Discord permission change to a soft-closed ticket (the close sync, the recovery sweep, a reopen, and the permission re-check before a deletion) runs under one exclusive, time-limited work lease on the ticket (`workClaimToken`/`workClaimedAt`, two minutes, renewed before each Discord call), so two of them can never interleave. A press that finds the lease taken is answered "being changed right now, try shortly" (or reported as pending) and changes nothing. A worker whose lease was taken over (it stalled past the limit) stops at its next write. Its in-flight permission edit may still land afterwards, so it then reconciles the channel against the ticket's *current* state in both directions: a closed ticket is marked unverified (a durable repair marker that refuses reopen and deletion) and re-hidden under a new lease; an open ticket's restore marker is raised and the opener's access re-asserted. A verification already underway cannot be recorded over such a marker, and a failed repair is retried by the recovery sweep. A reopen can only start after the close has verified the channel. The one thing no database fence can stop is a Discord call already sent when the lease is lost; it is detected right after the call and repaired, so the channel can be wrong only briefly and never silently.

**Restoring the normal controls.** After the ticket is `OPEN`, retiring the closed-state buttons and restoring the opening message's buttons (claim state kept) are tracked by a durable marker (`controlsRestorePendingAt`). If either fails, the reopen still reports success but says the controls are not restored yet, and the recovery sweep retries every 5 minutes until both succeed, then clears the marker. Closing the ticket again clears the marker, so a late restore can never re-enable controls on a closed ticket.

**Delete Ticket** (ticket staff and administrators; asks for confirmation): runs the unchanged terminal workflow below, with the staff member recorded as the closer. If the ticket cannot be archived (unsafe transcript channel, threads, missing permissions) it stays closed and reopenable. Delete Ticket and a scheduled deadline go through one guarded transition (`SOFT_CLOSED` → `CLOSING`) that takes the same work lease, so a deletion cannot race an active reopen: it waits. Terminal deletion requires verified closed access however it was lost (an interrupted reopen, an unfinished close, or a recovery that cleared the reopen intent but failed to re-hide the opener): the opener is hidden again and verified before archiving starts; if that cannot be done the ticket stays closed and the deletion or deadline is retried.

**Immediate prefix deletion (`!ct now`)** is available to ticket staff and administrators in an OPEN or SOFT_CLOSED ticket. The invocation checks the same prefix ticket policy and ticket staff/admin roles as other `!ct` uses, then posts **Delete ticket** and **Cancel** buttons. Only the requester can cancel that public prompt. Confirm re-reads the current `!ct` delayed-close command, including its allowed types and command roles, and rechecks prefix policy and saved ticket staff/admin roles. For an OPEN ticket, archive preflight runs before one revision-guarded transition directly to terminal `CLOSING`; if preflight refuses, the ticket stays OPEN. For a SOFT_CLOSED ticket, the confirmation is bound to that exact close stamp and revision at lease acquisition, so a reclose cannot inherit an old confirmation. Both paths use the same archive-before-channel-delete workflow, transcript privacy checks and recovery behavior as **Delete Ticket**. A schedule is cleared only when confirmed terminal deletion starts. If a scheduled deadline or another ticket change wins while confirmation is pending, the stale confirmation is refused and the existing state owner continues recovery.

Closed-state buttons carry the ticket id and the time of that particular close, so a button from an earlier close, another ticket or another channel is refused as out of date, and a repeated or simultaneous press is answered once.

**Scheduled closure (`!ct`)** keeps its purpose: scheduled archive and delete, not soft close. It works on open **and** soft-closed tickets (staff only; the closed-state message mentions an active deadline). A deadline set before a soft close is kept through the close and a reopen unless staff cancel it, and a deadline that passes while soft-closed archives and deletes the ticket through the same guarded transition as Delete Ticket (waiting for, never overriding, an active reopen; a blocked attempt keeps the deadline and is retried, counting only real failures). If a reopen finishes first, the preserved deadline then applies to the open ticket. `!ct <duration>` (for example `!ct 30m` or `!ct 2h`; whole numbers with `m` or `h`, 1 minute to 7 days) overrides the configured delay for that invocation only (`!ct` only; other delayed-close shortcuts keep their saved delay and take no argument). Deletion happens on the existing five-minute recovery sweep after the deadline, so it can run up to about five minutes late. Cancellation, deduplication (a second `!ct`, with or without a duration, keeps the first deadline) and restart recovery are unchanged.

## What closing and deleting does

1. Staff press **Delete Ticket** and confirm (or a scheduled `!ct` deadline passes). Permission is checked on both clicks.
2. The bot checks that the transcript channel is still visible only to transcript staff, that the channel is tagged as this ticket's, that it has no threads, and that the bot can read, lock and delete it. If any check fails, the ticket stays open.
3. Everyone except the bot loses permission to post. Administrators bypass channel permissions, so Discord cannot stop them.
4. The bot reads the history, builds the transcript and uploads it to the transcript channel.
5. The upload is saved in the database, and the bot then deletes the ticket channel only if every check below passes.

Immediately before **every** deletion, including retries and recovered uploads, the bot re-reads from Discord and requires:

- the ticket channel still tagged as this ticket's, locked and readable;
- the saved transcript in the currently configured transcript channel, which is still restricted;
- that message still posted by the bot with this ticket's transcript file;
- no active, archived public or archived private threads;
- a channel history that still matches the transcript. The file name carries a digest of the archived text, so a message added, edited or removed since capture is detected.

If the transcript is gone or the history changed, the bot saves a new transcript and checks again. An older transcript may remain in the transcript channel. In every other case the ticket channel is kept.

An interrupted deletion is resumed at startup and every 5 minutes. An upload that Discord did not confirm is looked for in the transcript channel and is not repeated for 5 minutes. Background retries stop after 20 failed attempts; pressing **Delete Ticket** again still retries. Unfinished soft closes are reconciled in the same sweep, and an interrupted reopen is rolled back to the closed state.

Existing tickets need no migration: the soft-close state and its bookkeeping columns are additive and empty for every existing ticket. In-flight screenshot copies from recruitment are only removed by **Delete Ticket**, never by Close.

### Migration and rollback

Migration `20261215000000_add_ticket_soft_close` is additive: one new enum value (`TicketStatus.SOFT_CLOSED`) and seven nullable `Ticket` columns, with no backfill and no changed rows. It was applied to a PostgreSQL database holding the full existing migration chain and its data was verified unchanged (see the PR validation notes).

**Older application versions do not recognize `SOFT_CLOSED`.** A release without this change that reads a ticket row in that state fails to read it (Prisma cannot deserialize an unknown enum value), which can break any query that touches that row, including the ticket recovery sweep. Rolling the application back is therefore safe **only if no ticket is `SOFT_CLOSED`**:

1. **Keep native ticketing enabled** while you resolve tickets. With `NATIVE_TICKETS_PRODUCTION_ENABLED=false` (or ticketing otherwise unavailable) **Reopen Ticket**, **Delete Ticket**, `!ct` deadlines and the recovery sweep are all refused, so soft-closed tickets cannot be resolved. Stop new work first instead: disable the ticket types (`/ticket type` enable/disable) and remove or hide the panels, and tell openers and staff not to press **Close**.
2. Resolve every soft-closed ticket: **Reopen Ticket** or **Delete Ticket** (or let its `!ct` deadline delete it). Terminal deletion requires the closed access to be verified, so a ticket whose permissions cannot be verified stays closed until that is fixed.
3. Verify with `SELECT count(*) FROM "Ticket" WHERE status = 'SOFT_CLOSED';` that the count is `0`, and check it again immediately before the rollback. Do not roll back until it is.
4. Only then disable ticketing if wanted, and roll the application back. The unused enum value and columns are harmless to older versions, and the migration must **not** be reverted (PostgreSQL cannot drop an enum value, and the columns hold no data older versions need).

If a rollback already happened with soft-closed tickets present, roll **forward** to a release containing this change instead of editing rows by hand. Rows in `OPEN`, `CLOSING`, `CLOSED` and `FAILED` are unaffected either way.

## What a transcript contains

Message text, embed text, author name and ID, and time, in a Discord-style dark layout that adapts to phone and desktop widths. A **Ticket summary** lists the ticket number, type, opener, closing user, opened time, claimer and claim time (when claimed) and the first and last message times. Only stored values are used, never live lookups, so the same history and records always produce the same file.

Safe Markdown is rendered: headings, bold, italics, underline, strikethrough, lists, quotes, inline code and code blocks. Embeds appear as cards with their sidebar colour (accepted only as a valid `#rrggbb` value), title, description, fields and footer. Nothing else becomes markup: all text is escaped, there is no script, link, image, font or external request, and the page's Content-Security-Policy blocks them anyway.

### Recruitment verification summary

A ticket with recruitment records gets a **Recruitment verification** table for each submitted account: player name and tag, submitted weight, and for weight and base separately the status, revision, reviewing rep, decision time and rejection reasons (and note). It is read from the persisted `TicketRecruitmentAccount` rows at archive time, after screenshot cleanup. A reviewer and time are shown only for a component whose status is `APPROVED` or `REJECTED` with both recorded; a pending, resubmitted or unsubmitted component never shows attribution, so nothing is inferred from chat or earlier embeds. Reviewers are shown by user ID only (no live name lookup, which would make the output vary). Recruitment writes require an open ticket, so the rows are stable while closing.

### Archive identity

The digest in the archive file name covers a transcript format version, the ticket summary values, the recruitment verification records and the message history, and is computed by the same function at capture and before deletion. An archive made in an older format, or before a recorded decision changed, therefore never matches, even if the channel history is empty or unchanged: it is archived again and only then is the channel deleted. An older file may remain in the transcript channel. Bump `TRANSCRIPT_FORMAT_VERSION` whenever the layout or what it summarizes changes.

### Download Transcript button

The archive message carries a **Download Transcript** button next to the downloadable HTML file (which is unchanged). It cannot show the page in a browser: Discord serves uploaded HTML for download only. Each press re-checks the member's access exactly as `/ticket search` does (roles recorded on the archive plus real access to its channel; administrators allowed), re-reads the archive message from Discord and replies privately with a link to the attachment as it is now. Anyone not allowed gets the same answer as for a missing transcript.

**About the link:** it is Discord's signed attachment URL. It is a bearer link: until Discord expires it, anyone who holds it can download the file without Discord permissions, so do not forward it. Dusk cannot revoke or shorten it, and removing someone's access afterwards only stops them getting a new link. Dusk stores no link; each press fetches the current one. The file contains no images, attachments or links.

Rendering in the browser would need Dusk to host and authenticate transcripts itself (a web endpoint, sessions or signed URLs, and extra hosting). That was not added without approval.

## Message Content intent

Without this privileged intent Discord returns other people's messages with no text, so Dusk refuses to open or close tickets until it is requested.

**Do these in order.** Requesting the intent before enabling it in the portal makes Discord reject the login, which takes the whole bot offline.

1. In the [Discord Developer Portal](https://discord.com/developers/applications), open the application, then **Bot** > **Privileged Gateway Intents**, turn on **Message Content Intent** and save. A bot in 100 or more servers also needs Discord's approval for it.
2. Set `DISCORD_MESSAGE_CONTENT_INTENT=true` in that runtime's environment file.
3. Restart the bot and confirm it logs in.

To undo, remove the variable and restart. Unset, the bot requests the same intents as before.

## Bot permissions

Server-wide: View Channel, Send Messages, Embed Links, Read Message History, Attach Files, Manage Channels, Manage Roles, Create Public Threads, Create Private Threads (these two so tickets can deny them) and Manage Threads (so private threads cannot be missed before deletion). Mention @everyone is also needed for types that ping `@here` or a non-mentionable role.

## When a closure is stuck

The ticket stays in `CLOSING` and its channel is kept. Search logs for `[ticket] event=close_failed ticket=<id>`.

| Cause | Fix |
| --- | --- |
| Transcript channel visible to other roles, or missing | Correct its permissions or run `/ticket setup`, then press **Delete Ticket** again |
| Transcript channel setting changed after the transcript was saved | Set it back with `/ticket setup`, then press **Delete Ticket** again |
| Messages still changing | Wait for the posting to stop, then press **Delete Ticket** again |
| Bot lost a permission in the ticket | Restore it, then press **Delete Ticket** again |
| Channel topic edited | Restore the topic shown in the error |
| Threads in the ticket | Leave the ticket and its threads in place and raise it with the owner |
| Ticket too large | Leave the channel in place and raise it with the owner |

Do not delete unarchived threads or messages to get a ticket closed, and do not export or copy a ticket by hand: an export can keep the screenshots that must not be retained. A ticket kept this way still holds its attachments until the owner decides how to handle it.

Deleting a ticket channel by hand before its transcript is saved marks the ticket `FAILED`, not `CLOSED`; no transcript exists.

## Test guild acceptance

Not yet performed. The owner approved accepting in production through the [pilot](ticket-production-pilot.md#3-acceptance) instead of a separate test bot. The list below is the fuller set, for a **separate test bot application** and a disposable database; do not run its restart or permission-removal steps against production.

Setup: enable the intent for the test application as above; run with `POLLING_ENV=dev`, `POLLING_MODE=active` and `DISCORD_MESSAGE_CONTENT_INTENT=true`. In the test guild create a transcript channel visible only to a staff role, a ticket category and a panel channel. Run `/ticket setup`, create and enable a type, and publish a panel. Use three test members: opener, staff and unrelated.

| # | Step | Expected |
| --- | --- | --- |
| 1 | Opener selects a type | Private channel with welcome message, **Claim** and **Close** |
| 2 | Unrelated member looks for the channel | Not visible |
| 3 | Unrelated member who is given view access presses **Close** | Refused; the ticket stays open |
| 4 | Staff presses **Claim** | Claimed; **Close** remains |
| 5 | Post text, an uploaded image, a pasted image link, a Discord CDN link and an embed with an image | All visible in the ticket |
| 6 | Press **Close**, then **Cancel** | Nothing changes |
| 7 | Give an unrelated role access to the transcript channel, then **Close** and **Delete Ticket** | Close works; Delete is refused and the ticket stays closed and reopenable. Remove the access |
| 8 | **Close**, then confirm **Delete Ticket** while staff keep typing | They are blocked from posting; one transcript uploaded; channel deleted |
| 9 | Open the transcript file (or press **Download Transcript** as staff, then as an unrelated member with access removed) | Text and authors present and in order; no images, file names or links; nothing loads from the network |
| 10 | Unrelated member looks for the transcript channel | Not visible |
| 11 | After Delete Ticket, the opener selects the same type again | A new ticket opens |
| 12 | Two staff confirm **Delete Ticket** at the same moment | Exactly one transcript |
| 13 | Delete a closed ticket with more than 100 messages and stop the bot mid-delete; restart | Finishes by itself with exactly one transcript |
| 14 | Remove the bot's Manage Channels in a ticket's category and channel, press **Delete Ticket**, then restore | Channel kept until restored, then removed; no second transcript |
| 15 | Try to create a thread in a ticket as the opener | Not allowed |
| 16 | As an administrator, create a private thread in a ticket, then **Close** and **Delete Ticket** | Close works; Delete is refused; channel and thread kept |
| 17 | Repeat step 14, and post as an administrator before restoring the permission | A second transcript includes the new message; then the channel is removed |
| 18 | Restart without `DISCORD_MESSAGE_CONTENT_INTENT` and select a ticket type | Refused; no channel created |
| 19 | Opener presses **Close** and confirms | Opener can no longer see the channel; closed-state message with **Reopen Ticket** and **Delete Ticket**; opening buttons disabled; nothing deleted, no transcript |
| 20 | Staff (not the opener) press **Close** | Same result; saved staff roles still see the channel |
| 21 | Give the opener a saved staff role, then close | Opener still hidden (explicit member deny); a Discord Administrator opener still sees it (unavoidable) |
| 22 | `/ticket add` a member and a role, then close | Their access is removed; staff/administrators/bot keep it |
| 23 | Opener selects the same type while closed | Told staff must reopen it; no new ticket, no channel link |
| 24 | Opener, an outsider and a former supplemental member press **Reopen Ticket** or **Delete Ticket** | Refused; nothing changes |
| 25 | Staff press **Reopen Ticket** | Opener sees the channel again and is pinged; ticket is open; the closed-state buttons are removed; **Claim** (or **Claimed**) and **Close** work; supplemental members are not back |
| 26 | Press the old closed-state buttons after a reopen, and after a second close | "No longer valid" or "already open"; nothing changes |
| 27 | Two staff press **Reopen Ticket**, or **Reopen** and **Delete Ticket**, at the same moment | One outcome; if deleted, the opener never regains access |
| 28 | Remove the bot's Manage Permissions, press **Close**, restore it, wait 5 minutes | Close is refused beforehand and the ticket stays open; if lost mid-close the reply says changes are not confirmed and the sweep finishes them |
| 29 | `!ct` in an open ticket, then in a soft-closed one; cancel; repeat | Schedules, keeps the first deadline, cancels from the notice; a deadline that passes archives and deletes (a soft close does not cancel it) |
| 30 | Schedule `!ct`, press **Close**, press **Reopen Ticket** | Same deadline throughout |
| 31 | Stop the bot right after pressing **Close**, and again during a reopen; restart (an interrupted reopen recovers after the two-minute lease expires) | The close finishes and posts one closed-state message; an interrupted reopen leaves the ticket closed with the opener hidden |
| 32 | Recruitment ticket with a screenshot: **Close**, then **Reopen Ticket**, then **Close** and **Delete Ticket** | Screenshot copy and applicant data untouched until Delete; Delete removes the copy before the transcript and channel |
| 33 | Press **Reopen Ticket** while the close is still unconfirmed | Refused as "still being closed"; the opener is not shown the channel |
| 34 | Schedule `!ct`, press **Close**, press **Reopen Ticket** and let the deadline pass while it runs | The reopen finishes first; the deadline then applies to the open ticket |
| 35 | Make Discord refuse the opening-message edit during a reopen | Reopen succeeds and says the controls are not restored yet; they are restored within 5 minutes |

Record results on [#2202](https://github.com/tonykslee/ClashCookies/issues/2202).


## Per-type transcript routing

`/ticket setup` stays the guild-wide default. A ticket type may override the transcript channel and the transcript roles independently (`/ticket type edit transcript-channel:… transcript-roles:…`); `none` clears an override and restores inheritance. An override is validated like the default (a text channel the bot can use, visible only to the effective roles) and is never replaced by the default when unusable: closing fails and the ticket stays closing until the override is fixed or cleared. The destination is resolved from the ticket's type at each step; once a transcript upload has started, the ticket stays on that recorded channel, and if the type's effective destination then diverges recovery refuses to finish (and keeps the ticket channel) until it is set back. The roles in effect are recorded on the ticket with the destination when the upload starts and fix who may find that archive later. Publishing a panel validates the effective destination of every enabled type on it. Screenshot cleanup and restart recovery are unchanged.

## Recruitment onboarding and screenshots

The recruitment **Link Account** modal asks only for a player tag. It creates an unverified self-service link only when the tag is unlinked; tag-only linking never overwrites another owner. When a tag is already linked elsewhere, the private reply directs the applicant to `/link verify`, which validates the in-game API token and can recover ownership. Token entry is optional and never part of ticket onboarding.

Ticket types with `/ticket type edit recruitment:true` ask applicants for a base screenshot per account. Dusk keeps no copy: it reads the uploaded image into memory, posts it once in the ticket channel as its own message labelled ``Dusk evidence · ticket #N · `TAG` · base rR`` (so it can delete it), and stores only that message's ids. When a newer screenshot replaces it, or the applicant drops the account, the old copy is deleted. An upload holds a short durable fence while it downloads and posts; closing waits for it (or for its two-minute lease) before sweeping, so a screenshot posted late cannot outlive the sweep. Recording is refused after the lease, and Discord send retries/rate limits could in theory exceed it; a copy posted that late is deleted by the handler or by the next cleanup round.

The opening welcome message carries the one live recruitment checklist as its own compact embed alongside its existing controls. Account selection, weight/base submissions, preference changes, staff decisions and successful recruitment welcomes refresh that same message in place; no status command or extra panel is posted. It distinguishes submitted evidence from approved evidence, shows each account's weight/base state and a prioritized next action, and summarizes recorded clan welcomes without assigning an account or claiming an actual move. All ten supported account rows and the summary fit within Discord's embed limits. If the configured intro leaves too little room in the message, ticket opening is refused with an instruction for an administrator to shorten the intro; custom content is preserved and the checklist is not silently dropped. **Done** still requires linked accounts and weight/base evidence for each account, plus a valid explicit BL choice (A, B, C or **No preference**); malformed stored values do not count. Unset is distinct from **No preference**. The family-friendly choice keeps its previous meaning and remains unchanged. A ticket already marked ready before this requirement keeps its ready state and previous decisions.

For recruitment tickets, a successful authorized `!welcome<CLAN>` records the actual Discord message id/time, canonical clan identity and staff actor in a minimal ticket-local event. The applicant checklist shows distinct recorded clan abbreviations only. Failed/refused or ambiguous sends are not recorded; a send that succeeds but cannot be recorded is not resent. A command deletion failure does not undo a welcome event already recorded. Older tickets are not backfilled, so an empty summary means no recorded welcome and may be unknown for an older ticket.

When a ticket is closed, every recorded copy is deleted, then the whole channel history is swept for any labelled copy that was posted but never recorded (for example across a crash), **before** the transcript is captured and again if the history changes. A copy that Discord reports as already gone counts as deleted; any other error does not, and a reference is only forgotten once its copy is confirmed gone. If a copy cannot be deleted, or the sweep cannot reach the start of a very long channel, the ticket stays closing, the channel is kept and the close is retried; it is never deleted over a screenshot that may remain. Once closing starts, uploads are refused. Replacing a screenshot, or dropping an account, deletes the old copy first and is refused if that fails. The transcript never contains images, attachments or links.

Limits: deleting a message removes it from Discord's interface, but Discord may retain copies in its caches for a period, and anyone in the ticket may have saved the image. **Do not enable `recruitment` on a type until closing has been verified in the target environment** (open a recruitment ticket, submit a test screenshot, close it, and confirm the channel and screenshot are gone and the transcript has no image or link).
