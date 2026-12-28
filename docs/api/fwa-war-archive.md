# Historical FWA war archive
Private, read-only, server-to-server audit API. These routes are **not exposed by the current public HTTPS ingress**. An operator must separately approve a credential, the guild sources, and any private transport or ingress activation. Do not use the key in a public sheet, browser, Swagger, client-side site, or request URL. Aggregate/public statistics are a separate surface.

| GET route | Purpose |
| --- | --- |
| `/api/v1/fwa/wars?clanTag=&limit=&cursor=` | Completed canonical FWA war identity, battle start/end, and finalized scoreboard data after validation. |
| `/api/v1/fwa/wars/{warId}/roster` | One exact completed war's historical own-clan roster with evidence status. |

## Coverage and ownership
- Rows come from persisted `ClanWarHistory`, never an external fetch or current members. Only finished FWA history with exact canonical own/opponent tags and a valid, non-future end time is eligible. War date is the actual historical battle/archive time, not a planned sync time. The archive `warId` is a stable local history identifier, not a game war ID.
- A war needs an authorized guild's exact archived participation or archive compliance owner. Current tracked-clan membership by itself never authorizes a war. Opponent comparisons do not merge both clans' perspectives. Multiple guilds authorizing one canonical history row do not duplicate it. Distinct canonical identities are not collapsed. An unknown or out-of-scope war ID returns the same 404 response.
- Omit `clanTag` for all authorized sources or supply the own-clan Clash tag (`#` optional; encode it as `%23` if included). Data is indexed by descending end time and descending archive ID. The default page limit is 25 and maximum is 50, not a history cutoff. Follow `nextCursor` until it is null with the same filter; callers choose their own audit window. This is a live archive traversal: later archival changes may require a fresh traversal, not a frozen export.
- Score fields are nullable, with confirmed zero preserved. The displayed result is derived from the scores, not an expected-outcome label. The roster endpoint alone gives a proven size. Never use missing data as evidence that a war never happened.
- A complete roster needs exact canonical lookup identity and proof plus the full matching participation tag set from a single authorized guild. We do not union guilds. If independently complete authorized copies disagree, no roster is disclosed. Each known historical map position and Town Hall is returned only as recorded; duplicate or out-of-range positions become null. Names are reduced to bounded safe game display text.
- Roster statuses: `complete` (players and size present), `unavailable` (no authorized roster rows or usable lookup), `incomplete` (could not prove a full roster), `ambiguous` (lookup identity or complete authorized copies disagree). The last three return null for both players and size. No Discord identifiers, player links, raw archive payloads, or planned sync data are returned.

## Operator settings
These routes also accept approved [developer applications](developer-access.md) with the `fwa-archive:read:guild` scope; each reads only the servers whose Administrators allowed it, through the same ownership and proof rules.

Set both `DUSK_API_FWA_ARCHIVE_READ_KEY` (43 URL-safe characters; a separate secret from all other API keys) and `DUSK_API_FWA_ARCHIVE_GUILD_IDS` (1–16 unique explicit guild IDs) only after approval. Neither request filters nor cursors select a guild. Missing or invalid settings fail closed. These routes share a dedicated bearer quota and use the existing connection, concurrency, and deadline bounds. Responses use `Cache-Control: no-store`. The audit client is responsible for its own authorized storage and retention. It must not copy data to a shared destination by default.
