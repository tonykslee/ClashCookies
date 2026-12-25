# Weight Lab research contribution proposal

Status: owner-approved build specification (2026-12-24). PR #2726 is the reusable localhost-only import slice. Each contribution subsystem is a separate narrow PR, default-off, with no production data access or activation.

## User flow and outcome

1. A visitor selects or pastes one in-game village JSON export. The browser parses and validates it locally, showing exactly which fields it understood and which defense levels remain unsupported.
2. The visitor enters a fresh visible defensive weight, the measurement date, and capture method. The guide is [Tony’s measurement video](https://youtu.be/N6uL0IsI2rs). Direct visible weight is accepted as entered. If the visitor enters the war gold-storage value, the calculator multiplies it by five. Accepted capture contexts are a friendly challenge or battle-day war; prep-day and home-village storage must be called out as invalid contexts.
3. Before any contribution request, show a review of the precise sanitized record and require explicit research consent. Only after the server durably accepts it and returns a receipt can import-derived fields autofill the calculator. This is not a claim that the sample is accurate or evidence-backed.
4. Screenshot is optional. A no-screenshot submission is an accepted self-reported research contribution and still unlocks local autofill. Keep self-reported, screenshot-submitted/pending-review, and staff-accepted evidence cohorts separate. A submitted screenshot is not proof until review, and the record/screenshot must not be described as a paired verified measurement merely because they arrived together.
5. Manual entry remains free, private, and usable if contribution is declined or the endpoint is unavailable. No account is required to contribute. No raw JSON is collected, and no public account-level dataset or screenshot path is exposed.

## Sanitized contribution record

Native exports use root `buildings`, `tag`, and `timestamp`. Each row has numeric `data` (building ID), `lvl`, optional `cnt`, and optional `timer`; omitted `cnt` means one and omitted `timer` means idle. A positive timer means `lvl` is current and `lvl + 1` is pending. Preserve supported current counts while marking pending copies unavailable to actions; preserve out-of-catalog levels as explicitly unmodeled. Ignore non-home-village and unrelated categories. Validate the format as a whole before contribution and never treat an unknown relevant field as zero.

Send only an allowlisted, versioned object derived from the export:

- Town Hall and supported building IDs/levels/counts; merge outputs and remaining eligible inputs as separate counts; traps/walls and heroes, troops, research, spells, equipment, pets, and Guardians only after that category’s schema, exact IDs, caps, and missing-value semantics are verified.
- Measured weight as the user saw it, normalized visible weight, capture method, date/time (with stated precision/time zone), and whether the value was directly visible or derived as storage ×5.
- Export schema version/source, parser version, data snapshot version, and contribution schema version.
- Evidence status and a server-generated opaque receipt ID. Never send player tag/name, clan, credentials, raw JSON, coordinates/layout placements, unrelated fields, or user-entered identifiers.

Unknown or unsupported relevant levels are `unknown`, never zero or max. Reject a contradictory record atomically. Keep self-reported values distinct from reviewed evidence in all calibration and validation outputs. Require a clean reviewable summary before submission, and do not auto-include new fields as upstream exports evolve.

## Service and privacy boundaries

- The static `weights.duskhq.xyz` app has no write endpoint today. Use a separately deployed intake service and isolated SQLite datastore on a private container network/volume. It has no connection string, credential, or network route to the bot database. Only the ingress Caddy container can reach it. Bind one exact same-origin `POST /api/research/v1/contributions` route with a strict allowlist; keep it off until the reviewed route and service are explicitly activated.
- Browser sends the sanitized object only after consent. Exact origin, content-type, schema/version, maximum request body, field allowlist, numeric and cross-field validation, content-hash/idempotency, replay protection, and throttling are enforced server-side. Browser validation is UX only.
- The server returns a durable receipt only after the accepted record is committed. The receipt permits local autofill; an error or timeout leaves the calculator manual and does not show success. Retries with the same idempotency token return the same receipt.
- Keep the research table anonymous. For accepted sanitized samples, retain 12 months; rejected/abandoned requests leave no row. Show a random user-held deletion receipt and persist only a keyed hash. Deletion immediately removes the active sample and private evidence/link records. Daily backups expire within 30 days; after restore, run tombstone replay and an overdue-retention sweep before the service accepts writes. Do not report deletion complete until active data is removed; explain the bounded backup expiry.
- Avoid request-body, tag, identity, IP-address, and screenshot URL logging. IPs may be used only in ephemeral in-memory throttling buckets and must never reach durable logs or storage. Review Caddy/proxy/service telemetry end to end; keep only bounded aggregate status and duration. Apply no third-party analytics, CAPTCHA, asset hosting, or runtime calls.
- Quarantine suspicious, stale, malformed, duplicate, or implausible submissions for authorized staff review; do not silently discard material validation failures into the calibration cohort. The staff review surface is an owner/operator-only CLI on the isolated host, not a public route.

## Optional evidence and reward linkage

Screenshot is optional for research consent and autofill. A screenshot is required for the optional reward path. If supplied, do not accept it as automatic proof. Require a client crop/redaction step with a clear notice; accept only PNG/JPEG/WebP up to 5 MB; strip metadata and validate format/dimensions server-side; store under an unpredictable private object key outside all web roots. The owner/operator accepts or rejects evidence through the private review CLI. Rejected or withdrawn evidence is deleted immediately; accepted evidence is deleted no later than 90 days. Retain only the review outcome and minimal reward audit event afterward. No public object URLs or screenshot access paths.

Contribution consent and reward-link consent are separate. Only a visitor who explicitly opts into reward linkage can receive a reward. Keep the private identity-to-receipt relation in a separate, access-controlled store/table from anonymous samples. Resolve the Discord member with an authenticated one-time nonce issued through Discord; never accept a claimed Discord ID or player tag as proof. Verify the selected player account with `PlayerLinkOwnershipService.resolveVerifiedOwner`; the intake service must call a narrow authenticated Dusk API boundary rather than connect to the bot database. Do not write the player tag to the anonymous sample; use an opaque identity reference and a keyed player reference in the private linkage store.

### Owner-approved reward direction (2026-12-24)

- Award **+1 Duskit** only to an identity linked to the corresponding player account, with ownership proof. Do not treat a claimed player tag as proof.
- The first accepted, screenshot-backed verified defensive-weight baseline for each linked player can qualify. Thereafter, only a genuinely changed measured in-game defensive weight versus that player's preceding accepted evidence-backed sample qualifies; changing JSON or levels alone does not.
- Allow at most five distinct linked player accounts rewarded per global Dusk identity in a week, and at most one reward per linked player in that weekly period, subject to the existing economy cap. Align weeks to the economy's Monday 00:00 UTC week (`duskEarningWeekStart`).
- Never reward duplicate, unchanged, stale/out-of-order, replayed, or unreviewed evidence. Keep contribution consent and reward-link consent separate. Self-reported samples still count as research and unlock autofill after receipt; no screenshot is required for that path.
- Credit only the **Rising Dawn pilot guild’s wallet** through the existing Dusk ledger service. Use an explicit environment gate that defaults off, and never write the ledger directly from the intake service.
- Enforce one qualifying reward per linked player per Monday 00:00 UTC week, at most five distinct linked player accounts per global `DuskIdentity` across wallets/week, and the existing economy cap. Lock/claim that cross-wallet cap atomically before calling the normal capped earning path.
- No production reward or route activation is authorized. Test reward processing only with synthetic disposable data; the environment gate stays off.

### Approved anti-replay and correction rules

1. Require the capture time to be within 24 hours of submission and the visible value/context to pass independent staff review. Normalize the captured display to the same visible-weight integer used by the calculator; do not reward a JSON/level delta if that number is unchanged.
2. For each privately linked player, accept a first verified baseline once. Later evidence must have a strictly later captured time and a changed normalized visible value versus the preceding accepted evidence-backed sample. A decrease may qualify only when it is a new later observation and staff confirms the shown value/context; do not reward an administrative correction or a replay.
3. Never reward an exact previously accepted evidence digest, an unchanged value, or a visible value already accepted earlier for that linked player (even if values have since moved away and back). This suppresses value oscillation farming while still allowing the sample into research without a reward. Do not update the reward comparison chain on rejected/stale/out-of-order/duplicate evidence.
4. Make reviewer corrections append-only: mark the prior row superseded with a reason, retain an audit event, and do not create a reward event for the correction. The next actual sample compares against the latest reviewer-approved evidence-backed observation. Corrections must not backdate a reward into a prior week.
5. Use Monday 00:00 UTC as the rolling weekly period boundary. Lock/claim `(global identity, week, linked player)` atomically before credit; enforce five distinct players per identity-week and one qualifying event per player-week, then call the existing capped ledger write with a stable source event and `+1` amount. Retry after an uncertain ledger result with the same key only. Any cap/duplicate/identity unknown result is no reward.

Capture time is user-entered and checked against server submission time; image metadata is stripped and never trusted. Staff review checks the shown in-game value/context but cannot cryptographically prove screenshot age. Treat that as staff-reviewed self-report and reject ambiguous timing for rewards. The 24-hour rule is fixed.

The wallet scope is resolved to the Rising Dawn pilot guild. Since `DuskWallet` is per guild, enforce the five-distinct-player limit in a new global identity/week claim owner separate from wallet ledger entries, then apply the +1 through the existing RD earning program and cap. Do not route this through `DuskEntitlement` or the giveaway role.

## Delivery and release gates

All product decisions above are approved for implementation. Remaining gates are operational: review each narrow PR, validate disposable tests, and keep service, public route, identity linkage, and reward gates off until separately authorized activation. No production access or payout is part of these PRs.

## Proposed tickets after decisions

1. **Native import correction (#2725 / PR #2726)** — Parse root `buildings`, strict numeric IDs/levels/counts/timers, native defaults, pending upgrades and partial coverage; local-only until receipt. First reusable slice.
2. **Isolated contribution store and receipt** — Separate Python/SQLite service; consented normalized data, exact route, idempotent receipt/delete token, 12-month retention, 30-day backup expiry/tombstone restore, no IP/body logging; default-off.
3. **Review/evidence lifecycle** — Browser crop/redaction, 5 MB cap, metadata stripping, private object store, owner/operator CLI, statuses, immediate reject/withdrawal deletion and 90-day accepted deletion; no public paths.
4. **Dusk nonce and verified reward path** — Narrow authenticated API boundary, one-time Discord nonce, verified player ownership, private linkage, append-only evidence chain and an RD-only gated +1 Duskit through the ledger with the global cross-wallet cap.
5. **Consent/receipt UI and autofill** — Exact sanitized field preview, separate research/reward opt-ins, receipt-only autofill, manual fallback and server-unavailable behavior; no browser storage or third-party requests.
6. **Calibration cohort export/governance** — Private authorized export, self-reported vs staff-accepted evidence separation, dedupe/quality filters, reproducible versioned validation, no public player rows.

Every route, store and reward remains default-off and needs its own tests and review.

### Bot-side receipt contract (implementation slice)

The bot-side `WeightLabRewardService` is the only code allowed to bind a receipt to a Dusk identity or issue a Weight Lab ledger entry. A Discord `/weight-lab-link` response gives the visitor a random one-use nonce; the bot stores only its SHA-256 hash, the opaque Dusk identity, and a ten-minute expiry. At submission time, the isolated intake adapter calls `associateReceipt` with the exact `WeightLabReceiptAssociation` allowlist and immediately consumes the nonce. Later, after staff accepts evidence, it calls `acceptStaffAcceptedReceipt` with the exact `WeightLabStaffAcceptedReceipt` allowlist; no Discord ID is accepted in either request. Each inbound call is authenticated with HMAC-SHA256 over `signedAt + LF + JSON.stringify(allowlistedFields)` in the corresponding TypeScript field order. After consent, nonce, and ownership checks, the bot requires a private authenticated admission port to atomically confirm the receipt is active and the exact evidence remains staff accepted under the intake lifecycle lock. The port receives only opaque receipt/evidence IDs, the stable bot-generated ledger idempotency key, and the fingerprint. Its claim ID is retained with the ledger observation. No adapter or admission port means fail closed. The adapter must never expose the signing secret to browsers.

The bot resolves the player tag from the signed private request through `resolveVerifiedOwner` from capture through acceptance time and requires the returned identity to match the one-use Discord nonce. It rechecks current token-proven ownership in the ledger transaction. It stores no player tag: receipt linkage uses an HMAC-keyed player reference and a separately keyed evidence digest. The first accepted baseline may earn +1, and subsequent changed observations can earn +1 at most once per linked player per Monday UTC week. Same values, prior values, duplicate evidence, stale timestamps, explicit reviewer corrections and cap denials remain nonrewarded. The per-identity five-player lock, receipt association, observation and Dusk ledger entry commit in the same serializable database transaction; the ordinary routine earning cap is also checked by `recordCappedEarning` in that transaction. Correction audit and supersession remain owned by the separate evidence lifecycle service.

This slice has no public or network route. The current bot code defines the authenticated lifecycle admission port but does not wire a network client; receipt processing stays unreachable and disabled until the separate intake integration supplies it. Required gates are `DUSK_WEIGHT_LAB_REWARD_ENABLED=true`, `DUSK_WEIGHT_LAB_REWARD_GUILD_ID=GUILD_ID`, the existing RD earning program, active production runtime, and both independent secrets. All gates default to disabled or absent. This implementation does not activate the route, change production settings, or create real reward records.
