# Release announcement pipeline — first implementation slice

## Current boundary

This slice adds durable owner-managed draft records, immutable public release records, and a one-channel Discord delivery state machine. It is disabled unless `DUSK_RELEASE_ANNOUNCEMENTS_ENABLED=true`. Publication also requires `DUSK_RELEASE_ANNOUNCEMENT_CHANNEL_ID` to name the same configured destination; the destination must resolve to a Discord Announcement channel. The delivery gateway suppresses all mention parsing and calls Discord's native `crosspost()` once after the message is created.

The draft's activation ID, full production SHA and verification timestamp are explicit inputs. The service checks their shape and relies on the configured platform owner to supply them only after independently verifying a successful production activation. The repository currently has no safe public adapter from receiver-owned activation evidence to the bot. A Git merge, `main` promotion, or candidate artifact is not proof of production activation. Do not feed those identities into this workflow as if they were verified.

Draft edits and deferrals use owner identity plus expected revision in a compare-and-swap update. Publication uses the same fence and creates the public record and delivery row in one database transaction. This database record is the future website changelog source; draft rows are excluded by construction. Discord delivery is a separate state. A delivery is claimed before the Discord call. Failures known to occur before `send()` return to PENDING; once `send()` is attempted, an error becomes UNKNOWN and is never automatically resent. A confirmed message is SENT even if crosspost confirmation failed; that failure remains recorded for owner reconciliation.

## Configuration and operating gaps

- Leave announcement config unset until the review flow and real verified release source are implemented and reviewed.
- `DUSK_PLATFORM_OWNER_ID` must be set; all service mutations reject any other user. The intended Discord controls still need to re-check owner identity and draft revision on every Preview, Edit, Publish and Defer interaction.
- The current code does not implement the weekly scheduler, accumulated-change selection, public changelog HTTP/page route, draft UI, preview flow, or website homepage. Those are the next implementation slice; no automated draft or Discord message is emitted by this slice alone.
- The first Duskits launch update must remain a manually curated draft. Do not backfill eight months of commit history into public copy.
- The configured announcement channel link and Discord invite URL remain operator-supplied. No application ID or URL should be guessed.

## Next slice

Implement the owner-only private interaction flow (preview/edit/defer/publish) with revision-bound component IDs, then expose only published `PublicReleaseNote` rows through a public changelog route and static `/changelog` view. Add an authoritative read-only production activation evidence adapter before weekly aggregation; keep default-off configuration and require owner review before sending. Finish responsive homepage links with empty/unconfigured URLs hidden. Acceptance must cover actual approved source identity, disabled features excluded, empty drafts suppressed, safe pre-send retry, unknown-send reconciliation, no duplicate native post/crosspost, and public-only changelog rendering.
