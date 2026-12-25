# Weight Lab reward bridge boundary

This intake slice has no Discord identity, player-link, Dusk ledger, or reward write. The bot-side worker must add those as a separately reviewed slice. Research consent never implies reward-link consent.

## Data the intake owns

- A successful contribution request returns an opaque `receiptId` and user-held `deleteToken` only after the anonymous research row commits. `receiptId` is not a player ID, player tag, Discord ID, or proof of ownership.
- A screenshot upload returns only `{ evidenceId, status: "pending-review" }`. The screenshot is re-encoded and held outside web roots. No object URL or staff read route is public.
- Staff review may change evidence to `ACCEPTED` only after confirming shown visible weight/context against the active receipt. Research self-report status remains separate from screenshot review status.
- Receipt deletion first withdraws pending/accepted evidence, removes the private image bytes, then tombstones/deletes the research row. A pending cleanup or failed unlink must prevent a successful delete response.

## Exact worker adapter contract (specified, not implemented here)

The reward worker must consume a narrow Dusk-owned adapter. It must not query the intake SQLite/evidence SQLite files, object directory, or bot database directly. The adapter is a required future endpoint/service boundary; this intake PR does not expose it.

```ts
type WeightLabReviewStatus =
  | 'ACCEPTED' | 'PENDING_REVIEW' | 'REJECTED' | 'WITHDRAWN' | 'EXPIRED' | 'NOT_FOUND';

type WeightLabEvidenceReview = {
  receiptId: string;               // opaque receipt from the same-origin receipt response
  evidenceId: string;              // opaque ID from the same-origin evidence response
  receiptActive: boolean;
  status: WeightLabReviewStatus;
  visibleWeight: number | null;    // staff-confirmed normalized integer only for ACCEPTED
  captureAt: string | null;        // sanitized contribution field, UTC ISO 8601
  captureMethod: 'friendlyChallenge' | 'battleDayWar' | null;
  acceptedAt: string | null;       // UTC ISO 8601, staff decision time
  evidenceFingerprint: string | null; // server-keyed digest for exact-image replay suppression
};

interface WeightLabEvidenceReviewPort {
  inspectForReward(input: {
    receiptId: string;
    evidenceId: string;
  }): Promise<WeightLabEvidenceReview>;
}
```

The port must authenticate the Dusk service caller, derive the receipt/evidence association from server state, and return only the typed fields above. It never accepts a Discord ID, player tag, caller-selected weight, screenshot, object path, or `deleteToken` from the reward worker. `ACCEPTED` is necessary but not sufficient: the worker compares the returned weight/capture time/context to the contribution it received, checks the 24-hour rule, and rejects all other status values or inactive receipts. `evidenceFingerprint` is service-internal anti-replay material and must never be sent to the browser or written to the anonymous research record.

The contract is a read snapshot, not a transaction or reward authorization. The bot-side worker still owns nonce validation, `PlayerLinkOwnershipService.resolveVerifiedOwner`, separate reward-link consent, and the atomic global identity/week/player reward claim. If it cannot ensure that a deletion/review change between lookup and credit is handled safely, it must fail closed and request an owner-reviewed atomic claim/attestation extension before calling the Dusk ledger.

## Required bot-side boundary

1. Obtain separate explicit reward-link consent. Resolve the Discord member from an authenticated one-time nonce; never trust a claimed Discord ID or player tag.
2. Resolve the selected player through `PlayerLinkOwnershipService.resolveVerifiedOwner`. The browser-supplied receipt ID cannot establish ownership.
3. Query review outcome through a narrow authenticated Dusk boundary. Do not connect the intake service to the bot database and do not expose screenshots or private evidence metadata to the browser.
4. Accept only staff-accepted evidence with a current active receipt, matching normalized visible weight, a reviewed allowed capture context, and a capture time no older than 24 hours at contribution. Treat pending, rejected, withdrawn, expired, ambiguous, or missing evidence as no reward.
5. Use an append-only evidence comparison chain. A first accepted baseline can qualify once; subsequent samples require a strictly later capture and a changed normalized visible weight. Never reward the same value again for that player, an exact evidence digest replay, an out-of-order sample, or a staff correction.
6. Before any reward write, claim `(global DuskIdentity, Monday-UTC week, verified player)` atomically; enforce one reward/player/week, no more than five distinct linked players/identity/week, and the existing economy cap. Then call the existing capped earning path with a stable idempotency key and `+1 Duskit` to the Rising Dawn pilot wallet.

The intake does not yet provide the authenticated review-outcome/identity adapter described above. The reward bridge must not activate or write rewards until that adapter, ownership/nonce flow, cap claim, and ledger call are implemented and reviewed together. All payout gates remain default-off.
