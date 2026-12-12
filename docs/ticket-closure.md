# Ticket closing, transcripts and attachment privacy

Applies to native tickets ([#2202](https://github.com/tonykslee/ClashCookies/issues/2202)) and the retention requirement in [#2203](https://github.com/tonykslee/ClashCookies/issues/2203).

Tickets run in an active-mode local development runtime, and in active-mode production only when `NATIVE_TICKETS_PRODUCTION_ENABLED=true`. For production setup, acceptance and switching off, follow the [production pilot](ticket-production-pilot.md).

## What closing does

1. The opener, the ticket's saved staff roles or an administrator presses **Close** and confirms. Permission is checked on both clicks.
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

An interrupted closure is resumed at startup and every 5 minutes. An upload that Discord did not confirm is looked for in the transcript channel and is not repeated for 5 minutes. Background retries stop after 20 failed attempts; pressing **Close** again still retries.

## What a transcript contains

Message text, embed text, author name and ID, and time, in a Discord-style dark layout that adapts to phone and desktop widths. A **Ticket summary** lists the ticket number, type, opener, closing user, opened time, claimer and claim time (when claimed) and the first and last message times. Only stored values are used, so the same history always produces the same file.

Safe Markdown is rendered: headings, bold, italics, underline, strikethrough, lists, quotes, inline code and code blocks. Embeds appear as cards with their sidebar colour (accepted only as a valid `#rrggbb` value), title, description, fields and footer. Nothing else becomes markup: all text is escaped, there is no script, link, image, font or external request, and the page's Content-Security-Policy blocks them anyway.

### Recruitment verification summary

A ticket with recruitment records gets a **Recruitment verification** table for each submitted account: player name and tag, submitted weight, and for weight and base separately the status, revision, reviewing rep, decision time and rejection reasons (and note). It is read from the persisted `TicketRecruitmentAccount` rows at archive time, after screenshot cleanup. A reviewer and time are shown only for a component whose status is `APPROVED` or `REJECTED` with both recorded; a pending, resubmitted or unsubmitted component never shows attribution, so nothing is inferred from chat or earlier embeds. Recruitment writes require an open ticket, so the rows are stable while closing. The summary is not part of the history digest: the digest still covers message history only.

Changing the transcript layout changes the digest of a given history. A ticket already archived in the old layout but not yet deleted is archived again in the new one (an older file may remain in the transcript channel).

### Open Transcript button

The archive message carries an **Open Transcript** button next to the downloadable HTML file (which is unchanged). Each press re-checks the member's access exactly as `/ticket search` does (roles recorded on the archive plus real access to its channel; administrators allowed), re-reads the archive message from Discord and replies privately with a link to the attachment as it is now. Discord's attachment links are signed and expire, so none is stored. Anyone not allowed gets the same answer as for a missing transcript.

**Limitation:** the link points at Discord's CDN, which serves the file for download and does not render uploaded HTML in the browser. Staff download the `.html` (unzip a `.gz`) and open it locally. Rendering in the browser directly would need Dusk to host and authenticate transcripts itself (a web endpoint, sessions or signed URLs, and extra hosting), a new system that was not added without approval.

It never contains attachments, attachment names, images, stickers, or **any link**. Every link is replaced with `[link removed]`, because many screenshot hosts give no sign in the URL that it points to an image. Dusk does not download ticket attachments, and stores no message text or links in the database or logs.

Limits: up to 5,000 messages. A file over 8 MiB is uploaded gzip-compressed. A ticket that is still too large is kept and not deleted.

### What Dusk cannot control

Discord has no way to delete a channel only if it is unchanged. Something posted or edited, or a thread created, in the moment between the last check and the deletion is lost. Locking stops ordinary members from posting, but not administrators or webhooks, and members can still edit their own messages.

Deleting the channel removes its messages and attachments from Discord's interface. Discord may keep copies on its own servers or caches for a period, and anyone who could see the ticket may have saved a screenshot or export beforehand.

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
| Transcript channel visible to other roles, or missing | Correct its permissions or run `/ticket setup`, then press **Close** again |
| Transcript channel setting changed after the transcript was saved | Set it back with `/ticket setup`, then press **Close** again |
| Messages still changing | Wait for the posting to stop, then press **Close** again |
| Bot lost a permission in the ticket | Restore it, then press **Close** again |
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
| 3 | Unrelated member who is given view access presses **Close** | Refused |
| 4 | Staff presses **Claim** | Claimed; **Close** remains |
| 5 | Post text, an uploaded image, a pasted image link, a Discord CDN link and an embed with an image | All visible in the ticket |
| 6 | Press **Close**, then **Cancel** | Nothing changes |
| 7 | Give an unrelated role access to the transcript channel, then confirm **Close** | Refused; ticket still usable. Remove the access |
| 8 | Confirm **Close** while another member keeps typing | They are blocked from posting; one transcript uploaded; channel deleted |
| 9 | Open the transcript file (or press **Open Transcript** as staff, then as an unrelated member with access removed) | Text and authors present and in order; no images, file names or links; nothing loads from the network |
| 10 | Unrelated member looks for the transcript channel | Not visible |
| 11 | Opener selects the same type again | A new ticket opens |
| 12 | Opener and staff confirm **Close** at the same moment | Exactly one transcript |
| 13 | Close a ticket with more than 100 messages and stop the bot mid-close; restart | Closes by itself with exactly one transcript |
| 14 | Remove the bot's Manage Channels in a ticket's category and channel, close, then restore | Channel kept until restored, then removed; no second transcript |
| 15 | Try to create a thread in a ticket as the opener | Not allowed |
| 16 | As an administrator, create a private thread in a ticket, then close it | Refused; channel and thread kept |
| 17 | Repeat step 14, and post as an administrator before restoring the permission | A second transcript includes the new message; then the channel is removed |
| 18 | Restart without `DISCORD_MESSAGE_CONTENT_INTENT` and select a ticket type | Refused; no channel created |

Record results on [#2202](https://github.com/tonykslee/ClashCookies/issues/2202).


## Per-type transcript routing

`/ticket setup` stays the guild-wide default. A ticket type may override the transcript channel and the transcript roles independently (`/ticket type edit transcript-channel:… transcript-roles:…`); `none` clears an override and restores inheritance. An override is validated like the default (a text channel the bot can use, visible only to the effective roles) and is never replaced by the default when unusable: closing fails and the ticket stays closing until the override is fixed or cleared. The destination is resolved from the ticket's type at each step; once a transcript upload has started, the ticket stays on that recorded channel, and if the type's effective destination then diverges recovery refuses to finish (and keeps the ticket channel) until it is set back. The roles in effect are recorded on the ticket with the destination when the upload starts and fix who may find that archive later. Publishing a panel validates the effective destination of every enabled type on it. Screenshot cleanup and restart recovery are unchanged.

## Recruitment onboarding and screenshots

Ticket types with `/ticket type edit recruitment:true` ask applicants for a base screenshot per account. Dusk keeps no copy: it reads the uploaded image into memory, posts it once in the ticket channel as its own message labelled `Dusk evidence · ticket #N · TAG · base rR` (so it can delete it), and stores only that message's ids. When a newer screenshot replaces it, or the applicant drops the account, the old copy is deleted. An upload holds a short durable fence while it downloads and posts; closing waits for it (or for its two-minute lease) before sweeping, so a screenshot posted late cannot outlive the sweep. Recording is refused after the lease, and Discord send retries/rate limits could in theory exceed it; a copy posted that late is deleted by the handler or by the next cleanup round.

When a ticket is closed, every recorded copy is deleted, then the whole channel history is swept for any labelled copy that was posted but never recorded (for example across a crash), **before** the transcript is captured and again if the history changes. A copy that Discord reports as already gone counts as deleted; any other error does not, and a reference is only forgotten once its copy is confirmed gone. If a copy cannot be deleted, or the sweep cannot reach the start of a very long channel, the ticket stays closing, the channel is kept and the close is retried; it is never deleted over a screenshot that may remain. Once closing starts, uploads are refused. Replacing a screenshot, or dropping an account, deletes the old copy first and is refused if that fails. The transcript never contains images, attachments or links.

Limits: deleting a message removes it from Discord's interface, but Discord may retain copies in its caches for a period, and anyone in the ticket may have saved the image. **Do not enable `recruitment` on a type until closing has been verified in the target environment** (open a recruitment ticket, submit a test screenshot, close it, and confirm the channel and screenshot are gone and the transcript has no image or link).
