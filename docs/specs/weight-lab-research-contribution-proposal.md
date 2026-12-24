# Weight Lab research contribution proposal

Status: owner-approved direction, implementation details awaiting Dot/Tony decisions. No contribution endpoint, storage, identity link, evidence upload, or reward path is implemented by this document. The localhost-only village import prototype is a separate reusable first slice.

## User flow and outcome

1. A visitor selects or pastes one in-game village JSON export. The browser parses and validates it locally, showing exactly which fields it understood and which defense levels remain unsupported.
2. The visitor enters a fresh visible defensive weight, the measurement date, and capture method. The guide is [Tony’s measurement video](https://youtu.be/N6uL0IsI2rs). Direct visible weight is accepted as entered. If the visitor enters the war gold-storage value, the calculator multiplies it by five. Accepted capture contexts are a friendly challenge or battle-day war; prep-day and home-village storage must be called out as invalid contexts.
3. Before any contribution request, show a review of the precise sanitized record and require explicit research consent. Only after the server durably accepts it and returns a receipt can import-derived fields autofill the calculator. This is not a claim that the sample is accurate or evidence-backed.
4. Screenshot is optional. A no-screenshot submission is an accepted self-reported research contribution and still unlocks local autofill. Keep self-reported, screenshot-submitted/pending-review, and staff-accepted evidence cohorts separate. A submitted screenshot is not proof until review, and the record/screenshot must not be described as a paired verified measurement merely because they arrived together.
5. Manual entry remains free, private, and usable if contribution is declined or the endpoint is unavailable. No account is required to contribute. No raw JSON is collected, and no public account-level dataset or screenshot path is exposed.

## Sanitized contribution record

Send only an allowlisted, versioned object derived from the export:

- Town Hall and supported building IDs/levels/counts; merge outputs and remaining eligible inputs as separate counts; traps/walls and heroes, troops, research, spells, equipment, pets, and Guardians only after that category’s schema, exact IDs, caps, and missing-value semantics are verified.
- Measured weight as the user saw it, normalized visible weight, capture method, date/time (with stated precision/time zone), and whether the value was directly visible or derived as storage ×5.
- Export schema version/source, parser version, data snapshot version, and contribution schema version.
- Evidence status and a server-generated opaque receipt ID. Never send player tag/name, clan, credentials, raw JSON, coordinates/layout placements, unrelated fields, or user-entered identifiers.

Unknown or unsupported relevant levels are `unknown`, never zero or max. Reject a contradictory record atomically. Keep self-reported values distinct from reviewed evidence in all calibration and validation outputs. Require a clean reviewable summary before submission, and do not auto-include new fields as upstream exports evolve.

## Service and privacy boundaries

- The static `weights.duskhq.xyz` app has no write endpoint today. Add a separately reviewed exact POST route to an isolated intake service with its own least-privileged datastore, credential and backup/retention policy. Do not expose the bot’s shared database or add intake tables to its general runtime database without an explicit architecture review.
- Browser sends the sanitized object only after consent. Exact origin, content-type, schema/version, maximum request body, field allowlist, numeric and cross-field validation, content-hash/idempotency, replay protection, and throttling are enforced server-side. Browser validation is UX only.
- The server returns a durable receipt only after the accepted record is committed. The receipt permits local autofill; an error or timeout leaves the calculator manual and does not show success. Retries with the same idempotency token return the same receipt.
- Keep the research table anonymous. If deletion is supported by a user-held receipt token, store only a keyed hash of that token in the contribution store. Retention for the anonymous sample and deletion semantics require a decision below.
- Avoid request-body, tag, identity, IP-address, and screenshot URL logging. Review Caddy/proxy/service telemetry end to end; bounded aggregate status codes and durations only. Apply no third-party analytics, CAPTCHA, asset hosting, or runtime calls.
- Verify deletion from primary records, evidence objects, indexes, and backups. Define backup expiry and restore behavior before accepting real data. Quarantine suspicious, stale, malformed, duplicate, or implausible submissions for staff review; do not silently discard material validation failures into the calibration cohort.

## Optional evidence and reward linkage

Screenshot is optional for research consent and autofill. A screenshot is required for the optional reward path. If supplied, do not accept it as automatic proof. Proposed evidence workflow: browser crop/redaction with visible warning, bounded PNG/JPEG/WebP input, metadata stripping, private random object key, staff-only review UI, distinct reviewer decision/time, and deletion on rejection/withdrawal or after an approved short retention period. Do not use public object URLs. Agree who may review, what qualifies as evidence, and appeal/deletion handling first.

Contribution consent and reward-link consent are separate. Only a visitor who explicitly opts into reward linkage can receive a reward. Keep the private identity-to-receipt relation in a separate, access-controlled table from anonymous samples. Resolve the Discord member to the existing opaque `DuskIdentity` only from an authenticated server-side identity proof; never accept a claimed Discord ID or player tag as proof. The existing `PlayerLinkOwnershipService.resolveVerifiedOwner` is the relevant proof authority for game-account ownership, but this website has no authenticated session today. A one-time Discord-issued claim nonce is the recommended isolated link unless Dot confirms an existing authenticated Dusk web session can be reused.

### Owner-approved reward direction (2026-12-24)

- Award **+1 Duskit** only to an identity linked to the corresponding player account, with ownership proof. Do not treat a claimed player tag as proof.
- The first accepted, screenshot-backed verified defensive-weight baseline for each linked player can qualify. Thereafter, only a genuinely changed measured in-game defensive weight versus that player's preceding accepted evidence-backed sample qualifies; changing JSON or levels alone does not.
- Allow at most five distinct linked player accounts rewarded per global Dusk identity in a week, and at most one reward per linked player in that weekly period, subject to the existing economy cap. Align weeks to the economy's Monday 00:00 UTC week (`duskEarningWeekStart`).
- Never reward duplicate, unchanged, stale/out-of-order, replayed, or unreviewed evidence. Keep contribution consent and reward-link consent separate. Self-reported samples still count as research and unlock autofill after receipt; no screenshot is required for that path.
- Do not mint in production. Reward credit remains disabled pending retention, endpoint/storage/permissions, identity link, and reward policy review.

### Recommended anti-replay and correction rules for approval

1. Require the screenshot capture to be within 24 hours of submission (owner to confirm) and its visible value/context to pass independent staff review. Normalize the captured display to the same visible-weight integer used by the calculator; do not reward a JSON/level delta if that number is unchanged.
2. For each privately linked player, accept a first verified baseline once. Later evidence must have a strictly later captured time and a changed normalized visible value versus the preceding accepted evidence-backed sample. A decrease may qualify only when it is a new later observation and staff confirms the shown value/context; do not reward an administrative correction or a replay.
3. Never reward an exact previously accepted evidence digest, an unchanged value, or a visible value already accepted earlier for that linked player (even if values have since moved away and back). This suppresses value oscillation farming while still allowing the sample into research without a reward. Do not update the reward comparison chain on rejected/stale/out-of-order/duplicate evidence.
4. Make reviewer corrections append-only: mark the prior row superseded with a reason, retain an audit event, and do not create a reward event for the correction. The next actual sample compares against the latest reviewer-approved evidence-backed observation. Corrections must not backdate a reward into a prior week.
5. Use Monday 00:00 UTC as the rolling weekly period boundary. Lock/claim `(global identity, week, linked player)` atomically before credit; enforce five distinct players per identity-week and one qualifying event per player-week, then call the existing capped ledger write with a stable source event and `+1` amount. Retry after an uncertain ledger result with the same key only. Any cap/duplicate/identity unknown result is no reward.

Open question: what exact freshness tolerance is feasible when the screenshot does not show a trustworthy capture timestamp? The 24-hour proposal may require the capture time to be entered and staff-checked; metadata alone is not trusted. Reward semantics require a named ledger wallet/guild because the current `DuskWallet` is per guild even though `DuskIdentity` is global.

Current data model mismatch: this request is **+1 Duskit currency**, not a +1 giveaway entry. `DuskIdentity` is global, but `DuskWallet` and ledger writes require a `guildId`; the service's weekly caps also run inside a configured guild program. Decide which wallet/guild receives the +1, and how to enforce the five-distinct-player cap across the global identity if there are multiple earning guild programs. Do not route this through `DuskEntitlement` or the giveaway role.

## Decisions needed before backend work

| Decision | Recommended starting point | Owner decision needed |
| --- | --- | --- |
| Anonymous research retention | Keep accepted sanitized records 12 months; reject/abandonment not persisted; issue user-held deletion receipt | Confirm duration and deletion path, including backups |
| Screenshot retention/review | Optional for research, required for reward, 5 MB max, crop/redact, private storage, staff-only review, delete rejected images immediately and accepted evidence within 90 days | Confirm reviewers, evidence bar, retention, withdrawal and appeal process |
| Measurement precision | Store method, UTC capture date/time, raw visible value, normalized ×5 value, and a clearly labeled self-report status | Confirm whether date-only is enough and accepted friendly/battle-day methods |
| User identity link | One-time nonce from authenticated Discord interaction, separately stored from samples | Confirm that mechanism vs signed-in Dusk web session; confirm global identity and player ownership proof |
| Reward wallet and global cap | +1 Duskit after verified first baseline or qualifying later weight change; one per player/week, five distinct players/global identity/week, existing cap | Choose guild/wallet scope and an atomic cross-guild cap owner |
| Stale/oscillating evidence | Recommend capture ≤24h old, strict chronology, no prior digest or prior accepted value, genuine new lower values may qualify | Confirm freshness tolerance and whether return-to-prior values should always be nonrewardable |
| Endpoint/storage | Isolated service and datastore, no shared bot DB; exact POST route and server-side per-request/rate limits | Approve hosting, owner, secrets, backups, and abuse controls after a detailed threat review |

## Proposed tickets after decisions

1. **Weight Lab import and review UX** — Keep import behind local development flag until the receipt service exists; build consent/review states, exact payload preview, receipt-only autofill, manual fallback, accessible form and no-outbound-request tests.
2. **Research intake and durable receipt** — New isolated service/store; strict allowlist/versioned validators, normalized hash/idempotency, replay/rate limits, receipt/delete-token lifecycle, privacy-safe logs, retention and restore runbook; default-off route.
3. **Optional evidence submission and staff review** — Private bounded image handling, crop/redaction UX, EXIF stripping, private storage, access review, evidence state transitions and deletion; no rewards until staff acceptance.
4. **Verified reward linkage and +1 Duskit accounting** — Separate nonce/identity link, player ownership proof, append-only evidence chain, approved freshness/decrease/correction rules, canonical/evidence dedupe, atomic five-player/global identity week cap plus one per linked player/week, and idempotent `DuskLedgerService` +1 credit to the selected wallet; default-off, disposable tests only, no production activation.
5. **Calibration admission and governance** — Versioned cohort exports with self-reported vs reviewed evidence labels, minimum sample/quality checks, contamination and duplicate handling, reproducible model evaluation, owner review, and no public per-account rows.

Create implementation issues only after the decision table is resolved and the isolated service/storage owner is approved.
