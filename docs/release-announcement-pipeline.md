# Release announcement pipeline

## Release source and weekly private review

`/release-notes` is restricted to the configured `DUSK_PLATFORM_OWNER_ID`. Its permission target is owner-only and role grants are refused; ordinary members and administrators cannot use it. Help overview and public API command directory omit this root command. The public command-library handoff in `ops/legal-pages/README.md` also requires classifying it as hidden.

The operator supplies each activation summary with `/release-notes summary`: exact activation ID, full production SHA, verified time, an evidence reference, and user-facing summary. This is clearly owner-attested; Dusk does not import GitHub commits or receiver-owned records. Activation identities already covered by a draft or published note cannot be added again. `/release-notes draft` remains available for a manually curated launch note, and `test-preview` does not persist or publish anything.

The weekly scheduler runs only in the active production runtime and only when all of these settings are explicitly supplied:

- `DUSK_RELEASE_ANNOUNCEMENTS_ENABLED=true`
- `DUSK_PLATFORM_OWNER_ID=<owner Discord user ID>`
- `DUSK_RELEASE_NOTES_WEEKLY_DAY=1..7` (Monday through Sunday)
- `DUSK_RELEASE_NOTES_WEEKLY_TIME=HH:MM` (24-hour local time)
- `DUSK_RELEASE_NOTES_TIMEZONE=<IANA timezone>`

There is no assumed day, time, timezone, monthly cadence, or enabled-by-default path. Empty weeks do not create drafts. A deterministic occurrence key and one transaction link each selected activation summary to one weekly draft; repeat checks and concurrent workers reuse that draft. The scheduler does not overwrite owner edits, does not include a second copy of already-linked summaries, and observes `deferredUntil`. If a draft notification is ambiguous, its state becomes UNKNOWN and the scheduler does not retry; the owner can use `/release-notes open` in a new session to recover the draft.

## Publication and delivery

Preview/Edit/Defer/Publish controls bind the owner and exact draft revision. Publishing writes one immutable public changelog record and one Discord delivery record transactionally. Only approved published copy is returned by the exact public GET endpoint `https://api.duskhq.xyz/api/v1/changelog`; it does not require a bearer key, and browser CORS is limited to `https://duskhq.xyz`. The route becomes externally reachable only after the separately reviewed ingress change is deployed.

Discord source sends and native crossposts have separate states. Each attempt uses a token and compare-and-swap completion; an old operation cannot overwrite state after owner reconciliation fences its token. UNKNOWN source sends are never blindly retried. The owner can `/release-notes recover release_id:<id>` to reopen controls after a DM closes, fence an interrupted CLAIMED attempt, inspect/adopt an exact bot-authored message, or explicitly confirm absence before retry. Crosspost recovery checks the already-persisted source ID and flags, never creates another source post, and its controls are token-bound. When the source is not marked crossposted, checking only offers a second explicit owner-authorized retry action.

## Verification and deployment boundary

The guarded `releaseAnnouncement.postgres.integration.test.ts` suite is registered with `RELEASE_NOTE_PG_TEST_URL` in `tests/helpers/unitDatabaseGuard.ts` and `scripts/verify-postgres-suites.sh`; the latter applies the checked-in migration to its isolated `release_note_test` database. The standalone harness additionally verifies the disposable server identity and removes its temporary database. Tests cover migration-backed immutability, idempotent weekly source batching, deferred draft preservation, duplicate publication/send fencing, stale attempt fencing, and single source/crosspost recovery.

Keep production feature/settings unset until the owner configures the weekly local schedule, private owner identity, official Announcement guild/channel, verified invite/follow links, and explicitly reviewed public API/site routing. No real DM or announcement, Caddy activation, flag change, or production deployment is part of this implementation.
