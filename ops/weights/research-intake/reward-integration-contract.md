# Weight Lab reward bridge boundary

This intake slice has no Discord identity, player-link, Dusk ledger, or reward write. The bot-side worker must add those as a separately reviewed slice. Research consent never implies reward-link consent.

## Data the intake owns

- A successful contribution request returns an opaque `receiptId` and user-held `deleteToken` only after the anonymous research row commits. `receiptId` is not a player ID, player tag, Discord ID, or proof of ownership.
- A screenshot upload returns only `{ evidenceId, status: "pending-review" }`. The screenshot is re-encoded and held outside web roots. No object URL or staff read route is public.
- Staff review may change evidence to `ACCEPTED` only after confirming shown visible weight/context against the active receipt. Research self-report status remains separate from screenshot review status.
- Receipt deletion first withdraws pending/accepted evidence, removes the private image bytes, then tombstones/deletes the research row. A pending cleanup or failed unlink must prevent a successful delete response.

## Private evidence admission adapter

The intake now exposes an internal-only, default-off admission route for the Dusk reward worker. The bot must not query the intake SQLite/evidence SQLite files or object directory. The intake must not connect to a bot database. The route is not part of the public Caddy proxy allowlist.

```ts
type EvidenceClaimRequest = {
  receiptId: string;               // opaque same-origin receipt identifier
  evidenceId: string;              // opaque same-origin evidence identifier
  idempotencyKey: string;          // fresh Dusk-generated URL-safe key, at least 32 chars
};

type EvidenceClaim = {
  protocol: 'dusk-weight-lab-evidence-claim-v1';
  claimId: string;                 // stable opaque key for the bot's atomic one-time ledger claim
  receiptId: string;
  evidenceId: string;
  visibleWeight: number;           // staff-confirmed normalized integer
  captureAt: string;               // UTC ISO 8601, no more than 24 hours old at submission
  submittedAt: string;             // UTC ISO 8601 durable contribution commit time
  captureMethod: 'friendlyChallenge' | 'battleDayWar';
  acceptedAt: string;              // staff decision time, UTC ISO 8601
  evidenceFingerprint: string;     // server-keyed digest for exact-evidence replay suppression
  claimAttestation: string;        // HMAC-SHA256 over every response field except claimAttestation
};

POST http://weight-research-intake:8767/_internal/dusk/weight-lab/evidence-claims/v1
Content-Type: application/json
X-Dusk-Client: weight-reward-worker
X-Dusk-Timestamp: <10-digit Unix seconds>
X-Dusk-Nonce: <22–128 URL-safe random characters>
X-Dusk-Signature: <lowercase hex HMAC-SHA256>
```

The adapter checks `captureAt` freshness when the contribution is durably submitted: capture time must be no more than 24 hours before that submission and no more than five minutes after it. `submittedAt` is the contribution row's server-generated `created_at`, not staff-review or claim-admission time. A later staff review can therefore admit fresh-at-submission evidence while the receipt and evidence remain active. The admission response includes `submittedAt` and attests the complete unsigned response using UTF-8 canonical JSON: recursively sorted object keys, compact separators `,` and `:`, no ASCII escaping, and the exact UTF-8 bytes. Required signed fields are `acceptedAt`, `captureAt`, `captureMethod`, `claimId`, `evidenceFingerprint`, `evidenceId`, `protocol`, `receiptId`, `submittedAt`, and `visibleWeight`.

Admission outcomes are: `200` admitted or exact same-key retry; `202 {"status":"pending-review"}` is pending and retryable after staff acceptance; `403` rejected or mismatched evidence; `409` an authenticated nonce replay or conflicting idempotency binding; `410` withdrawn, deleted, expired, or unavailable source; `400` malformed request; `401` invalid HMAC authentication; `503` unavailable/full nonce or claim ledger; and `500` service failure. The bot must preserve the same receipt/evidence/idempotency key for pending and service retries while generating a fresh HMAC timestamp and nonce on every attempt. Treat `400`/`401`/`403`/`409`/`410` as terminal for that request/evidence condition. Retry `202` after review, and retry `503`/`500`/transport failures as service failures. Never expose these private endpoint results through public Caddy.

The signed canonical request text is `v1`, client name, method, exact path, timestamp, nonce, and lowercase SHA-256 of the exact body bytes, separated by newlines. The signature is lowercase hex HMAC-SHA256 under `WEIGHT_EVIDENCE_ADMISSION_SECRET`. Timestamps more than 60 seconds from server time fail. After successful HMAC validation and before parsing or admitting the request, the service atomically consumes the nonce in the private SQLite ledger. It stores only a keyed nonce hash until the final second in which that timestamp could be valid (`signed timestamp + 61 seconds`), then prunes expired hashes. Any reused nonce returns `409`, even if the body and idempotency key match. The bot must generate a fresh timestamp, nonce, and signature for every attempt while preserving the same receipt/evidence/idempotency key on a retry. The nonce cache is capped at 100,000 live entries; full or unavailable storage returns `503` without admitting a claim. The endpoint requires `WEIGHT_EVIDENCE_ADMISSION_ENABLED=1`, a separate secret of at least 32 bytes, strict `application/json`, an empty query string, and a body no larger than 4 KiB. Auth is checked with constant-time comparison. No `Origin`, browser session, user token, Discord ID, player tag, screenshot, object path, or `deleteToken` is accepted.

Call order: the worker first validates the Discord one-time nonce and verified player ownership, obtains separate reward-link consent, and creates one durable bot-side idempotency key. It then calls the direct app-network URL above. The worker verifies the response attestation and atomically consumes `claimId` in its own ledger before it invokes the existing capped reward path. On a transport timeout, it retries the exact receipt/evidence/key with a fresh timestamp, nonce, and signature. A different key for already-claimed evidence is `409`; pending remains retryable and rejected, withdrawn, expired, or mismatched evidence cannot be claimed. Exact same-key retries while source data remains active return the same claim and attestation. The worker's bot ledger must key its atomic one-time transition on `claimId` and enforce its own idempotent reward write.

The private claim ledger is a separate database on the control volume. It stores only keyed hashes for the idempotency key, receipt ID, evidence ID, and short-lived admission nonce; an opaque `claimId`; state; and the accepted timestamp plus evidence/receipt expiry while a claim is admitted. Nonce hashes expire within the permitted timestamp window (at most 121 seconds after receipt when accounting for allowed future clock skew). It stores no measurement, player identity, raw export, image, image bytes, or bot data. Deletion takes the shared lifecycle lock, marks admitted claims for that receipt `PURGED` and clears their accepted timestamp, withdraws evidence and removes image bytes, then tombstones/deletes the research row. Purged hashes and opaque claim IDs remain only to block claim replay. Thus a claim admitted before deletion can finish once if the bot already received its response; an exact retry after deletion returns `410` without reconstructing the response. This deliberately fails closed when the response was lost and source data has since been deleted. New claims cannot race through deletion. Receipt expiry similarly clears response reconstruction metadata.

The service joins the private research network for Caddy's public intake routes and the app network so the Dusk worker can call the service name directly. The internal route is never proxied: public Caddy has only the static asset and `/api/research/v1/contributions` allowlists, with all other paths handled locally. HMAC auth is required even on the app network. `WEIGHT_EVIDENCE_ADMISSION_ENABLED` and `WEIGHT_EVIDENCE_ADMISSION_SECRET` default off/empty; the bot must receive the matching secret only in a separately reviewed internal configuration. No production endpoint or reward may be enabled until bot and intake changes are reviewed together.

The bot-side worker still owns one-time Discord nonce validation, `PlayerLinkOwnershipService.resolveVerifiedOwner`, separate reward-link consent, and the atomic global identity/week/player reward claim. The opaque receipt/evidence identifiers are references only and never prove player or Discord ownership. The intake claim is an admission record, not a reward write. No production payout is authorized by the adapter.

## Required bot-side boundary

1. Obtain separate explicit reward-link consent. Resolve the Discord member from an authenticated one-time nonce; never trust a claimed Discord ID or player tag.
2. Resolve the selected player through `PlayerLinkOwnershipService.resolveVerifiedOwner`. The browser-supplied receipt ID cannot establish ownership.
3. Query review outcome through a narrow authenticated Dusk boundary. Do not connect the intake service to the bot database and do not expose screenshots or private evidence metadata to the browser.
4. Accept only staff-accepted evidence with a current active receipt, matching normalized visible weight, a reviewed allowed capture context, and a capture time no older than 24 hours at contribution. Treat pending, rejected, withdrawn, expired, ambiguous, or missing evidence as no reward.
5. Use an append-only evidence comparison chain. A first accepted baseline can qualify once; subsequent samples require a strictly later capture and a changed normalized visible weight. Never reward the same value again for that player, an exact evidence digest replay, an out-of-order sample, or a staff correction.
6. Before any reward write, claim `(global DuskIdentity, Monday-UTC week, verified player)` atomically; enforce one reward/player/week, no more than five distinct linked players/identity/week, and the existing economy cap. Then call the existing capped earning path with a stable idempotency key and `+1 Duskit` to the Rising Dawn pilot wallet.

This intake adapter provides only evidence admission. The reward bridge must not activate or write rewards until the bot's ownership/nonce flow, reward-link consent, cap claim, and idempotent ledger call are implemented and reviewed together with this contract. All payout gates remain default-off.
