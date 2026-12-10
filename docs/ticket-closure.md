# Ticket closing, transcripts and attachment privacy

Applies to native tickets ([#2202](https://github.com/tonykslee/ClashCookies/issues/2202)) and the retention requirement in [#2203](https://github.com/tonykslee/ClashCookies/issues/2203).

Tickets (opening, claiming and closing) run only in an active-mode local development runtime. Enabling them anywhere else needs the acceptance procedure below to pass and separate owner approval of a code change.

## What closing does

1. The opener, the ticket's saved staff roles or an administrator presses **Close** and confirms. Permission is checked on both clicks.
2. The bot checks that the transcript channel is still visible only to transcript staff, that the channel is tagged as this ticket's, that it has no threads, and that the bot can read, lock and delete it. If any check fails, the ticket stays open.
3. Everyone except the bot loses permission to post. Administrators bypass channel permissions, so Discord cannot stop them.
4. The bot reads the history, builds the transcript and uploads it to the transcript channel.
5. Only after the upload is saved in the database does the bot delete the ticket channel.

An interrupted closure is resumed at startup and every 5 minutes. An upload that Discord did not confirm is looked for in the transcript channel and is not repeated for 5 minutes. Background retries stop after 20 failed attempts; pressing **Close** again still retries.

## What a transcript contains

Message text, embed text, author name and ID, and time.

It never contains attachments, attachment names, images, stickers, or **any link**. Every link is replaced with `[link removed]`, because many screenshot hosts give no sign in the URL that it points to an image. Dusk does not download ticket attachments, and stores no message text or links in the database or logs.

Limits: up to 5,000 messages. A file over 8 MiB is uploaded gzip-compressed. A ticket that is still too large is kept and not deleted.

### What Dusk cannot control

Deleting the channel removes its messages and attachments from Discord's interface. Discord may keep copies on its own servers or caches for a period, and anyone who could see the ticket may have saved a screenshot or export beforehand.

## Message Content intent

Without this privileged intent Discord returns other people's messages with no text, so Dusk refuses to close tickets until it is requested.

**Do these in order.** Requesting the intent before enabling it in the portal makes Discord reject the login, which takes the whole bot offline.

1. In the [Discord Developer Portal](https://discord.com/developers/applications), open the application, then **Bot** > **Privileged Gateway Intents**, turn on **Message Content Intent** and save. A bot in 100 or more servers also needs Discord's approval for it.
2. Set `DISCORD_MESSAGE_CONTENT_INTENT=true` in that runtime's environment file.
3. Restart the bot and confirm it logs in.

To undo, remove the variable and restart. Unset, the bot requests the same intents as before.

## Bot permissions

Server-wide: View Channel, Send Messages, Embed Links, Read Message History, Attach Files, Manage Channels, Manage Roles, Create Public Threads and Create Private Threads (the last two so tickets can deny them). Mention @everyone is also needed for types that ping `@here` or a non-mentionable role.

## When a closure is stuck

The ticket stays in `CLOSING` and its channel is kept. Search logs for `[ticket] event=close_failed ticket=<id>`.

| Cause | Fix |
| --- | --- |
| Transcript channel visible to other roles, or missing | Correct its permissions or run `/ticket setup`, then press **Close** again |
| Bot lost a permission in the ticket | Restore it, then press **Close** again |
| Channel topic edited | Restore the topic shown in the error |
| Threads in the ticket | Delete them |
| Ticket too large | Save what you need by hand, then delete the channel |

Deleting a ticket channel by hand before its transcript is saved marks the ticket `FAILED`, not `CLOSED`; no transcript exists.

## Test guild acceptance

Not yet performed. Use a **separate test bot application** and a disposable database, never the production token or database.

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
| 9 | Open the transcript file | Text and authors present and in order; no images, file names or links; nothing loads from the network |
| 10 | Unrelated member looks for the transcript channel | Not visible |
| 11 | Opener selects the same type again | A new ticket opens |
| 12 | Opener and staff confirm **Close** at the same moment | Exactly one transcript |
| 13 | Close a ticket with more than 100 messages and stop the bot mid-close; restart | Closes by itself with exactly one transcript |
| 14 | Remove the bot's Manage Channels in a ticket's category and channel, close, then restore | Channel kept until restored, then removed; no second transcript |
| 15 | Try to create a thread in a ticket as the opener | Not allowed |

Record results on [#2202](https://github.com/tonykslee/ClashCookies/issues/2202).
