# Release announcement pipeline — owner-reviewed foundation

## Current behavior

The durable draft, publication, and one-channel Discord delivery path is disabled unless `DUSK_RELEASE_ANNOUNCEMENTS_ENABLED=true`. Publication requires `DUSK_PLATFORM_OWNER_ID`, a configured guild and channel, and Discord's channel type check to confirm the destination is an Announcement channel. Outbound messages suppress all mention parsing and use one bounded embed before one native `crosspost()` attempt.

The owner can use `/release-notes` to open a private DM draft, use Preview/Edit/Defer/Publish controls, and run `/release-notes test-preview` without persisting or publishing. Button and modal operations require the configured owner and the exact draft revision. The first Duskits launch note is expected to be manually curated; this code does not import historic commits into public copy.

The owner supplies an activation ID, full production SHA, verification timestamp, and evidence reference. The service validates their format but cannot inspect receiver-owned activation receipts. This is an owner attestation, not automatic evidence verification; a merge, main promotion, or candidate artifact alone is not proof of activation. A trustworthy read-only adapter remains to be designed.

Publication writes the immutable public record and delivery row in one database transaction. The public API resource selects only published records; the static homepage and `/changelog` archive render only that response. Public API and static-site routing are not activated in the existing Caddy configuration, so production reachability still needs an explicitly reviewed route/configuration change. The operator-provided Discord invite and Announcement channel URLs remain empty by default, and their buttons remain hidden.

Discord delivery claims the row before sending. Errors known to occur before a send return to PENDING. Once a send is attempted, an ambiguous result becomes UNKNOWN and is never blindly retried. A confirmed source message ID is persisted before crossposting; the crosspost state is separate. Owner reconciliation can adopt an exact bot-authored source or confirm its absence before an explicit retry. Crosspost recovery inspects that same source and uses a compare-and-swap claim to prevent duplicate concurrent crossposts.

## Remaining work and operating boundary

- Weekly cadence, timezone configuration, accumulated changes since the last published note, empty-draft suppression, and scheduler recovery are not implemented.
- There is no automatic receiver activation evidence adapter; owner attestation is the current source.
- Default-off settings must remain off until the owner has reviewed runtime configuration, API and website routing, and a real test of the private review flow.
- The standalone disposable PostgreSQL harness verifies migration-backed immutability, transaction fencing, duplicate publish/send prevention, and crosspost state. Unit tests use fake Discord objects; no real DM or announcement was sent.

## Website and command route handoff

The homepage keeps unavailable/unsafe URLs hidden. The separate `/commands` matcher is supplied as a gated fragment in `ops/legal-pages/commands-route.caddy.fragment`; the command library's assets stay isolated in PR #2625. Merge both PRs, provision those assets at `/srv/dusk-commands`, then separately review and activate the exact route. Only after the route is live should an operator set `commandsRouteEnabled=true`. The nav link remains hidden otherwise. This handoff does not change API docs or ingress authentication.

## Verification

Run the focused unit/API tests with `npx vitest run tests/releaseAnnouncementService.test.ts tests/duskApi.server.test.ts`. The PostgreSQL proof is opt-in; use `scripts/verify-release-announcements-postgres.sh` only with an explicitly task-owned disposable PostgreSQL container and its server URL/container identity. The script refuses an unlabelled or non-disposable target and removes its temporary database on exit.
