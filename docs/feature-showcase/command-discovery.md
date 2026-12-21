# Dusk quick starts: members and leaders

These copy-ready starts describe the current `dev` command behavior. Replace bracketed values with a tracked clan tag or Discord member from your server. Examples contain no real player or member data. Check `/help` for the commands available in your server; configured `/permission` rules can change the defaults described here.

## `/accounts` — check your linked Clash accounts

**Who:** Any server member by default. The view is private unless you choose `visibility:public`.

**Use:**

```text
/accounts
/accounts visibility:private
/accounts tag:<player-tag>
/accounts discord-id:<member>
```

Use no target option for your own linked accounts. Use either `tag` or `discord-id` to inspect the account owner; do not combine them. Discord provides a user picker for `discord-id`. A tag lookup resolves through the saved PlayerLink and reports the linked Discord account. Keep the response private when inspecting another person.

**What you get:** Linked accounts grouped by current clan, tracked FWA clans first, with clan-membership observation age, Town Hall badges, leader/co-leader markers, representative-clan badges and persisted clan/alliance tenure. Use **Competitive** to switch to persisted Home Village league and trophies. **Refresh** uses the account refresh path.

**Limits:** This command must run in a server. Missing timing or league evidence stays unavailable/`UNKNOWN`; stale observations are labeled stale. A large clan group can be shortened with an “and more accounts not shown” line; the view paginates by clan group. `Add Weight` appears only for members with the configured weight permission and has its own confirmation flow.

## `/remaining war` — check war phase timing

**Who:** Any server member by default. Replies are private.

**Use:**

```text
/remaining war all:true
/remaining war tag:<tracked-clan-tag>
```

`all:true` summarizes tracked clans currently in preparation or war. `tag` shows one tracked clan. If you omit both, Dusk uses the clan you last viewed with this command; the first use needs `all:true` or a tag.

**What you get:** For one clan, the current war phase and its end/remaining time. The all-clan view groups active-war timing into a dominant cluster using a 10-minute proximity window and lists outlier clans.

**Limits:** Only tracked clans with persisted active-war rows are included in the all-clan view. A clan tag must belong to a tracked clan. This is a timing summary from current saved war state, not a live war refresh.

## `/sync readiness` — view the FWA readiness dashboard

**Who:** FWA Leaders and Administrators by default.

**Use:**

```text
/sync readiness
/sync readiness refresh:true
/sync readiness visibility:public
```

The default response is private. `refresh:true` reloads tracked-clan member data before rendering. `visibility:public` posts a shared dashboard; use it only when the channel is appropriate for alliance readiness information.

**What you get:** A dashboard rendered from persisted ACTUAL readiness state. A public dashboard includes a refresh button that any server member can use.

**Limits:** A refresh can report clan-level failures; it does not guarantee every clan refreshed successfully. Missing or incomplete persisted evidence remains unavailable rather than being treated as zero. Public visibility shares the dashboard in the channel.

## Source and status

Syntax, options, output and permission defaults were checked against the command definitions and permission policy in the `dev` snapshot used for this page, plus [`docs/commands.md`](../commands.md). These are documentation quick starts, not screenshots or production-activation evidence. Synthetic examples here use only command invocations and placeholders; no private Discord or player data is included.
