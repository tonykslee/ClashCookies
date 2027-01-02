# Discord message limits and continuation investigation

**Status:** approved implementation and test plan; implementation is under review on `feature/discord-message-continuation` (PR #2943, not merged).
**Tracking:** parent issue [#2938](https://github.com/tonykslee/ClashCookies/issues/2938), slices [#2939](https://github.com/tonykslee/ClashCookies/issues/2939)–[#2942](https://github.com/tonykslee/ClashCookies/issues/2942).
**Base inspected:** `76791948` (fetched `origin/dev`).

## Finding

The numbers describe different limits:

- Ordinary message `content` has a 2,000-character limit.
- An embed description can contain up to 4,096 characters.
- A field value can contain up to 1,024 characters. Field names, title, footer,
  and author name have their own caps.
- Across every embed on one message, title, description, field names and values,
  footer text, and author name total at most 6,000 characters. One message can
  carry up to 10 embeds; an embed can have at most 25 fields.
- Discord documents the same embed object limits for channel messages and
  interaction replies. It does not document a lower embed/content cap for
  ephemeral visibility.

Discord measures these limits inclusively and trims leading/trailing whitespace
for embed fields. `/say` normalizes input with `.trim()` first, so exact ASCII
cases should avoid leading/trailing whitespace. Unicode and emoji should be
reported separately because JavaScript `.length`, Unicode code points, and
grapheme clusters do not always count the same way.

Sources: [Discord Message Resource: Embed Limits and Create Message](https://docs.discord.com/developers/resources/message),
[Receiving and Responding to Interactions](https://docs.discord.com/developers/interactions/receiving-and-responding).

## Current `/say` behavior

In `src/commands/Say.ts`:

- Plain text is checked against `DISCORD_MESSAGE_LIMIT = 2000` before send.
- `LONG_TEXT` modal input is also capped at 2,000.
- Embed modal body is capped at 4,000, although Discord permits a 4,096-character
  description. The 4,000 value is also the Discord modal text-input maximum.
- Embed title is capped at 256. Its body and title together cannot reach the
  6,000 total cap, and the modal cannot exercise 4,096 description boundary.
- `show-from:true` uses `interaction.reply(payload)`; this is a public
  interaction response, with native command attribution.
- `show-from:false` uses `channel.send(payload)` for the public post, followed
  by an ephemeral `interaction.reply` receipt. It does not send the payload as
  an ephemeral reply.
- The current command rejects oversized input before Discord sees it. Therefore
  an oversized `/say` input does not distinguish local/discord.js validation
  from Discord API rejection.

The 2,000 and 4,096 cutoffs are therefore not conflicting values. They apply to
different message parts. The product-level 4,000 modal cap is a third value and
currently leaves 96 description characters unused.

## Live test feasibility now

No `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `DISCORD_TEST_COMMAND_GUILD_IDS`, or
`GUILD_ID` was present in this workspace. Cloud runtime has no Discord secrets
or outbound Discord network access. No live request was attempted. A runnable,
opt-in probe now exists at `scripts/discord-message-limit-probe.ts`; it requires
`DISCORD_TEST_BOT_TOKEN`, `DISCORD_TEST_APPLICATION_ID`,
`DISCORD_TEST_GUILD_ID`, `DISCORD_TEST_CHANNEL_ID`,
`DISCORD_TEST_PROBE_USER_ID`, and the explicit opt-in value
`DISCORD_TEST_PROBE_OPT_IN=YES_I_APPROVE_TEST_CHANNEL_MESSAGES`. It rejects a
test guild matching configured `GUILD_ID`, registers only a guild-scoped test
command, and sends only to the configured test channel.

The existing `/say` command can exercise public plain text at 1,999/2,000, and
the public post plus ephemeral receipt path for `show-from:false`. It cannot
exercise a true ephemeral payload, 2,001 reaching Discord, embed descriptions
above 4,000, or 6,000 aggregate boundaries. To test those safely, provision an
already-authorized isolated bot application and a dedicated test guild/channel,
then run a test-only probe command there. The probe must be owner-only, compiled
only into that isolated app, and must not reuse production credentials or
register commands in production. If a separate app/server is not already
authorized, stop after adding the isolated setup; do not create/register one as
part of this investigation.

The probe should send a unique harmless ASCII payload and a final sentinel per
case. For channel posts, confirm the returned message ID and fetch/read back the
message from the test channel. For interaction responses, use an actual
interaction reply or `deferReply({ ephemeral })` then `editReply`, and inspect
the response or fetchable original response. `followUp` is a separate message
path and must not be confused with editing the deferred original. Record the
result code, response visibility, returned payload lengths, and whether the
sentinel is visible. Never log tokens, interaction tokens, authorization
headers, or full content. Label client-side validation separately from Discord
HTTP/API rejection and successful acceptance.

## Boundary matrix for isolated live probe

Use ASCII `x` for exact boundary cases. Build embed cases through the REST/API
message payload, since the current modal cannot reach every requested boundary.

| Surface | Cases |
| --- | --- |
| Message content | 1,999 / 2,000 / 2,001 |
| Embed description | 4,095 / 4,096 / 4,097 |
| Embed field value | 1,023 / 1,024 / 1,025 |
| Aggregate embed text | 5,999 / 6,000 / 6,001, with known title/footer/field metadata included in the arithmetic |
| Embed count | 10 / 11 embeds, each otherwise small |
| Continuation | At least 6,001 aggregate characters and 11 small embeds, packed across messages with the sentinel at the end |
| Unicode | Repeat a subset with accented characters, a supplementary-plane emoji, and a joined emoji sequence; log UTF-16 units, code points, and grapheme count separately |

Run content and embed cases through public interaction replies, ephemeral
interaction replies, and ordinary channel sends. The 10/11 embed count applies
to each individual message. Continuation is expected to use more than one
message. A rejected 2,001 content or 4,097 description is an expected negative
case; it must not be reported as a passing payload unless the purpose is
specifically to observe the API rejection. Check actual final payload/readback,
not only the HTTP status or discord.js return object.

## Continuation and pagination design

Provide one pure, lossless packer for already-rendered message content and
embeds. It should account for all documented per-field caps, 25 fields per
embed, 10 embeds per message, and the aggregate 6,000-character budget across
title/description/field name/value/footer/author. It should preserve whole
rendered rows or blocks, order, links, mentions, and allowed-mention policy.
Only split inside an item when that renderer explicitly declares a safe split
point. If a single atomic item cannot fit in one embed, return a typed overflow
result to that command so it can choose a safe representation; do not silently
truncate it.

For commands that Tony identified as continuation views, add continuation
embeds to the same Discord message while that message still has room under the
10-embed and 6,000-character aggregate limits. When the same-message budget is
exhausted, send the remaining chunks automatically as further messages with
the same visibility. They should not require a user to click a page button.
For commands identified as paginated, retain in-message controls and paginate
the view. For
`/dusk-admin` audit, keep one transaction and its evidence together on one page;
when one complete transaction exceeds a page budget, render a complete
transaction detail view or a clear unavailable/overflow result rather than
splitting it across pages.

The posted roster currently stores one `postedChannelId` and one
`postedMessageId`, refreshes that message in place, and builds one embed. Adding
one or more embeds to that existing message fits the current persistence model.
If a posted roster must spill into multiple channel messages, refresh/delete/
lifecycle flows need a durable owner for every continuation message ID and
deterministic reconciliation of added/removed pages. That is a schema/state
ownership choice, not a formatter-only patch. The minimum follow-up decision is
whether multi-message overflow for the persistent post is required; recommend
first using extra embeds in the existing message and only adding durable IDs if
real data exceeds the Discord per-message budget.

## Source checks outside `/say`

- `/link list` now keeps all whole rendered rows and uses the shared packer to
  place embeds in order, then sends followups with the same visibility. Controls
  remain on the primary response. Its 100-test command suite passes, including
  large player-tag and inactivity views.
- Roster signup detail already builds multiple embeds from whole blocks for
  command output. The persistent posted roster is different: it stores a
  singular Discord message ID and refreshes a single embed in place.
- CWL contains existing continuation code for member and rotation-create paths,
  but the exact show/import interaction paths should be scoped per renderer;
  an import review panel is interactive state and should not be treated as a
  plain multi-message transcript without preserving its controls.
- Raid dashboard overview is rendered as one description. Its output path needs
  packing/continuation coverage. Existing raid history has page controls.
- `/dusk` has display fields truncated to 1,024 and recent transaction text is
  explicitly truncated; review which display is the requested Dusk view before
  replacing these with continued output.
- `/fillers set`, `/inactive`, and `/raids history` have pagination/continuation
  paths. Their boundary checks should cover exact 4,096 embed budgets, metadata
  headroom, and atomic row/block preservation; this investigation did not
  establish a current silent loss defect in those paths.
- `/help` overview Next was a code-confirmed routing bug. In the collector,
  both overview and detail Next controls call `moveHelpDetailPage`; this changes
  `state.detailPage`, while overview rendering reads `state.page`. Thus overview
  Next left the displayed page unchanged. It now branches on `state.detailView`:
  advance/clamp `state.page` for overview and `state.detailPage` for detail. A
  collector routing test clicks Next and verifies the visible footer changes to
  page 2/2.

## Ordered implementation slices

1. **`/say` diagnostic only:** add an isolated test-only command/harness to the
   separate authorized test app. Establish actual public interaction, ephemeral
   interaction, and channel-send outcomes using the matrix above. Keep the
   current app and production deployment untouched. Record the exact API/client
   distinctions before changing cutoff constants.
2. **Pure packer contract:** define and test a pure packer at the renderer
   boundary. Preserve complete blocks, account for embed metadata and all
   limits, return explicit overflow for an unfit atomic item, and verify
   continuation payloads are lossless. This is the prerequisite shared slice.
3. **Requested automatic continuation:** apply the packer to link list, raid
   overview, CWL rotations show/import, and Dusk. Preserve visibility and
   controls; choose how interactive import state is represented. Add roster
   signup command continuation separately from the persistent posted roster.
4. **Persistent roster decision and slice:** if posted roster continuation is
   still required, add durable continuation-message ownership and lifecycle
   reconciliation; otherwise keep the existing one-message post and explicitly
   limit roster continuation to command output.
5. **Requested pagination:** apply budget-aware page construction to accounts,
   recruitment dashboard, FWA compliance/violations, and Dusk-admin audit.
   Keep transaction audit units atomic and test one transaction over the limit.
6. **`/help` Next repair:** fix overview versus detail page state routing at the
   collector seam; test the user-visible overview page changes and detail
   navigation remains correct.
7. **Existing pagination edge review:** verify `/fillers set`, `/inactive`, and
   `/raids history` under long Unicode/metadata cases and exact boundary
   fixtures. Add fixes only for demonstrated loss or invalid payloads.

Do not bundle command-family work into a blanket migration. Each slice should
have its own observable acceptance cases, constrained diff, and consumer-level
verification evidence.

## Implementation record

The draft PR keeps the work in one dependent feature branch because the command
families share the same packer and the roster schema change is limited to
continuation-message ownership.

| Slice | Delivered behavior and coverage |
| --- | --- |
| #2939 shared boundary contract | `src/helper/discordMessagePacker.ts` checks every embed component, 10-embed and 6,000-character aggregate limits, and packs ordered messages. Link list, Todo, CWL, Raids, and roster flows preserve visibility and suppress parsed mentions in followups. The isolated `/say` probe remains opt-in and was not run against Discord because no separate staging bot credentials are available in this workspace. |
| #2940 automatic continuation | Link list, Todo, CWL rotation show/import and roster signup render all rows into ordered continuation embeds/messages. Raid overview does the same and keeps the original ephemeral/public visibility. Dusk wallet keeps all five recent ledger entries instead of truncating their field, and its transaction history remains cursor-paginated. |
| #2941 persistent roster | A nullable-in-practice empty `postedContinuationMessageIds` array owns extra message IDs. Refresh retains the primary post, updates/reuses pages, creates newly required pages, removes stale pages on shrink, and delete removes continuations. An additive migration and focused service, reconciliation, posting, deletion, and schema/migration tests cover the lifecycle. |
| #2942 pagination and regression paths | Accounts split oversized clan groups across pages and preserve all account rows. Recruitment dashboard uses working Previous/Next page state. FWA compliance pages oversized rows without dropping their tail; FWA violation views retain their existing page controls. Dusk admin audit keeps a complete transaction/source detail together instead of slicing a combined transaction at 2,000 characters. Help Next routing is covered by the existing state-transition regression. `/fillers set`, `/inactive`, and `/raids history` retain their existing verified pagination paths. |

## Review correction checkpoint (2027-01-02)

- CWL component followups now derive visibility from the source message flags. Public source messages remain public; private source messages stay private even when the component interaction's `ephemeral` property is null; unknown visibility defaults private. CWL import previews retain continuation IDs and use the original interaction webhook to clear superseded pages. A failed retirement keeps the old ID for a later retry.
- Persistent roster reconciliation now distinguishes confirmed Discord `Unknown Message`/`Unknown Channel` responses from permission, server, network, and cache ambiguity. It makes no Discord or database changes after an ambiguous preflight. A confirmed missing middle page stops reconciliation before edits to preserve ordering; confirmed missing tail IDs can be trimmed and rebuilt safely.
- Roster continuation IDs are persisted as new pages are sent and as tail pages are deleted. A failed shrink can resume from the saved tail; a DB write failure triggers best-effort cleanup for newly sent tail pages. Refresh/repost operations serialize per roster in the singleton bot process. Refresh no longer overwrites the primary with a one-page loading preview before it knows all continuation pages can be reconciled.
- Follow-up review replaced roster nonce ownership with a compact footer marker: discord.js 14.25.1 documents that a message nonce is lost on REST refetch. Exact owned-message reads now use the pinned API's `{ message, force: true }` option. Refresh can recover a complete marked page set when the saved IDs lag, retries after an ambiguous `/roster post` database write adopt that set, and confirmed-missing primaries trigger cleanup of only bot-authored marked orphan continuations for that roster. Marker text is included in the aggregate/footer budgets and existing footer text is retained; no additional migration is needed.
- CWL signup now uses the canonical roster posting service, so its record failure cleanup and continuation ownership match other roster posts. The `CoCService` argument is passed to `buildRosterSignupPayload`, whose current implementation intentionally ignores it; the payload path adds no CoC API polling. Existing create flow still passes it to `createRoster` as before.
- Verified local evidence at the correction head: 7 focused Vitest files passed (343 tests), TypeScript check passed, `git diff --check` passed, and `scripts/verify-roster-continuation-migration.sh` executed the actual additive migration SQL in a disposable PostgreSQL 17.12 container and confirmed the representative pre-existing Roster row and its primary post fields survived with an empty, non-null continuation array. This SQL-only additive migration requires no migration compatibility baseline change.
- The Discord boundary probe has not been run against a live bot. It still requires a separately authorized staging bot and test guild; no production credential, bot, or channel was used.
Known limit: CWL import continuation messages are interaction followups. When
the view changes, the handler updates the primary response, sends the new
continuations, then clears prior continuation content through the original
interaction webhook. If a webhook edit temporarily fails, its message ID stays
in the in-memory session and another view update retries retirement. The
session expires with Discord's 15-minute interaction token window; no live
staging interaction has been run yet.

## Acceptance criteria for implementation

- All retained source characters/rows/links appear in output in source order;
  any packing failure is explicit and identifies the unfit atomic item.
- A continuation command sends all chunks automatically with original
  visibility and safe mention behavior.
- A paginated command provides working Previous/Next controls and preserves
  current filters/selection where applicable.
- Every emitted message respects the per-component caps, 10-embed cap, and
  6,000 aggregate embed text cap.
- A transaction remains intact on one audit page; a transaction too large for a
  page has a defined complete-detail/overflow outcome.
- Persistent roster refresh, shrink, delete, and post replacement leave no
  orphaned continuation messages if multi-message persistence is selected.
- Live Discord evidence identifies test app/guild/channel in a sanitized way,
  records the visibility and API result, and confirms the final sentinel.
