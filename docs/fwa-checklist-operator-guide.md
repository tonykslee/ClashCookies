# FWA checklist operator guide

This guide describes the checklist behavior in `dev` at `5cd2a8275268db17e37b6aad8065af8ff9998145`. It documents merged code; it does not establish production activation.

## Mail and Bases posts

Use `/fwa match-checklist type:Mail` or `type:Bases` for a manual checklist. Public posts are tracked and reaction-driven, with a Refresh control. Private posts are snapshots. Scheduled posts go to the channel configured with `/bot-logs type:checklist`; Mail is scheduled for sync +1 minute and Bases for sync +2 minutes.

Mail checklist content does not show a sync number. Each clan's individual war-mail embed includes `Sync#<number>` in its existing footer only when the exact current war and sync identity are verified; the segment is omitted when that identity is missing or conflicting. Bases content has no sync label.

Neither Mail nor Bases checklist posts are automatically pinned, whether posted manually or by the scheduled flow. Existing pins are left as they are. This pin change is limited to checklist posts: other message types keep their own behavior, including the separate `/fwa base-swap` pin path.

## Preparation countdown

After the scheduled Bases checklist, the bot posts one separate, unpinned `Approximate preparation time remaining` message. It selects the earliest valid prep-end timestamp among current-sync FWA rows whose clan, war ID, opponent, and war-start identity match. Discord renders both a relative and a full timestamp, so the displayed relative time advances without repeated edits.

If no safe matching timestamp is available, the message says `Preparation end time unavailable`. If the selected prep end has passed, it says `Preparation end time expired`; it does not show a negative countdown. The countdown contains no visible sync link. Its tracked post is reconciled by guild and sync to avoid duplicate countdowns on retries. New sends use a nonce derived from the durable publication claim so an untracked accepted send can be recovered by exact claim identity; legacy linked posts remain recoverable. If Discord history cannot verify the nonce or legacy link, recovery fails closed and retains the claim rather than adopting a title/time match or sending a duplicate.

## Changes that need follow-up

The merged checklist changes are limited to removing automatic checklist pins and adding the scheduled prep countdown. The per-clan war-mail footer may show the verified current-war sync number; the Mail checklist itself does not. Historical pins are not bulk-removed.

Automatically adding a clickable link to a newly published base-swap post in the existing Bases checklist is still proposed in [PR #2502](https://github.com/tonykslee/ClashCookies/pull/2502), which is open and not part of this `dev` snapshot. Treat that behavior as unshipped; it needs the follow-up review and merge before operators can rely on it. Any request to unpin historical messages or change checklist completion/reaction semantics also needs its own explicit follow-up.

The umbrella [issue #2144](https://github.com/tonykslee/ClashCookies/issues/2144) remains open while the base-swap checklist-link slice is outstanding.
