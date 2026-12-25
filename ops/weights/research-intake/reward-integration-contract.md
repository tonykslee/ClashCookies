# Weight Lab reward bridge boundary

This intake slice has no Discord identity, player-link, Dusk ledger, or reward write. The bot-side worker must add those as a separately reviewed slice. Research consent never implies reward-link consent.

## Data the intake owns

- A successful contribution request returns an opaque `receiptId` and user-held `deleteToken` only after the anonymous research row commits. `receiptId` is not a player ID, player tag, Discord ID, or proof of ownership.
- A screenshot upload returns only `{ evidenceId, status: "pending-review" }`. The screenshot is re-encoded and held outside web roots. No object URL or staff read route is public.
- Staff review may change evidence to `ACCEPTED` only after confirming shown visible weight/context against the active receipt. Research self-report status remains separate from screenshot review status.
- Receipt deletion first withdraws pending/accepted evidence, removes the private image bytes, then tombstones/deletes the research row. A pending cleanup or failed unlink must prevent a successful delete response.

## Required bot-side boundary

1. Obtain separate explicit reward-link consent. Resolve the Discord member from an authenticated one-time nonce; never trust a claimed Discord ID or player tag.
2. Resolve the selected player through `PlayerLinkOwnershipService.resolveVerifiedOwner`. The browser-supplied receipt ID cannot establish ownership.
3. Query review outcome through a narrow authenticated Dusk boundary. Do not connect the intake service to the bot database and do not expose screenshots or private evidence metadata to the browser.
4. Accept only staff-accepted evidence with a current active receipt, matching normalized visible weight, a reviewed allowed capture context, and a capture time no older than 24 hours at contribution. Treat pending, rejected, withdrawn, expired, ambiguous, or missing evidence as no reward.
5. Use an append-only evidence comparison chain. A first accepted baseline can qualify once; subsequent samples require a strictly later capture and a changed normalized visible weight. Never reward the same value again for that player, an exact evidence digest replay, an out-of-order sample, or a staff correction.
6. Before any reward write, claim `(global DuskIdentity, Monday-UTC week, verified player)` atomically; enforce one reward/player/week, no more than five distinct linked players/identity/week, and the existing economy cap. Then call the existing capped earning path with a stable idempotency key and `+1 Duskit` to the Rising Dawn pilot wallet.

The intake does not yet provide the authenticated review-outcome/identity adapter described above. The reward bridge must not activate or write rewards until that adapter, ownership/nonce flow, cap claim, and ledger call are implemented and reviewed together. All payout gates remain default-off.
