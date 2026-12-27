# Release announcement pipeline

## Release source and weekly private review

`/release-notes` is restricted to the configured `DUSK_PLATFORM_OWNER_ID`. Its permission target is owner-only and role grants are refused; ordinary members and administrators cannot use it. Help overview and public API command directory omit this root command. The public command-library handoff in `ops/legal-pages/README.md` also requires classifying it as hidden.

The ordinary release source is a read-only scan of successful `Automatic Production Deployment` workflow runs at `.github/workflows/auto-deploy-prod.yml` on `main`. A run is accepted only when its public Actions record says `push`, `main`, `completed`/`success`, gives a full commit SHA, and has a matching repository run URL and attempt. That exact run ID/attempt, SHA, completion timestamp, and attempt URL are stored as immutable activation provenance. Manual dispatch, the separate manual recovery workflow, failed runs, and releases without a matching successful automatic run are not inferred as ordinary activations. Exceptional manual recovery remains on the explicit owner-attested `/release-notes summary` fallback until there is a trusted receipt for it.

The intake cursor starts at first observation, so old Actions history is not backfilled. It runs read-only against GitHub's public API, without a token, and never delays or gates deployment. It maps the deployed SHA to PRs only when GitHub reports that exact SHA as the PR merge commit into `main`. Public draft copy is limited to authored `## Highlights`, `## User-facing changes`, or the existing promotion template's `## Included Changes` section. Raw prose, commit listings, validation evidence, and operational notes are not copied into the public draft. Duplicate curated fragments are removed. This deterministic path does not call an AI model. A separate owner-authorized coordinator bridge is not currently implemented; no public or broad-credential write endpoint is introduced. If no curated section exists, the activation is retained as verified provenance without public copy and an empty week is skipped.

The weekly schedule is fixed to Monday at 10:00 `America/Los_Angeles`. It remains default-off and requires `DUSK_RELEASE_ANNOUNCEMENTS_ENABLED=true` plus `DUSK_PLATFORM_OWNER_ID`. The existing weekly cadence and exact-copy owner review remain in force. `/release-notes draft` remains available for a manually curated launch note, and `test-preview` does not persist or publish anything.

The weekly scheduler runs only in the active production runtime and only when both of these settings are explicitly supplied:

- `DUSK_RELEASE_ANNOUNCEMENTS_ENABLED=true`
- `DUSK_PLATFORM_OWNER_ID=<owner Discord user ID>`

There is no monthly cadence or enabled-by-default path. Empty weeks do not create drafts. A deterministic occurrence key and one transaction link each selected activation summary to one weekly draft; repeat checks and concurrent workers reuse that draft. The scheduler does not overwrite owner edits, does not include a second copy of already-linked summaries, and observes `deferredUntil`. If a draft notification is ambiguous, its state becomes UNKNOWN and the scheduler does not retry; the owner can use `/release-notes open` in a new session to recover the draft. If verified activations have no curated copy, the current check returns a private internal `no-curated-copy` status and skips draft creation; an owner-facing alert is not yet implemented.

## Publication and delivery

Preview/Edit/Defer/Publish controls bind the owner and exact draft revision. Publishing writes one immutable public changelog record and one Discord delivery record transactionally. Only approved published copy is returned by the exact public GET endpoint `https://api.duskhq.xyz/api/v1/changelog`; it does not require a bearer key, and browser CORS is limited to `https://duskhq.xyz`. The route becomes externally reachable only after the separately reviewed ingress change is deployed.

Discord source sends and native crossposts have separate states. Each attempt uses a token and compare-and-swap completion; an old operation cannot overwrite state after owner reconciliation fences its token. UNKNOWN source sends are never blindly retried. The owner can `/release-notes recover release_id:<id>` to reopen controls after a DM closes, fence an interrupted CLAIMED attempt, inspect/adopt an exact bot-authored message, or explicitly confirm absence before retry. Crosspost recovery checks the already-persisted source ID and flags, never creates another source post, and its controls are token-bound. When the source is not marked crossposted, checking only offers a second explicit owner-authorized retry action.

## Verification and deployment boundary

The guarded `releaseAnnouncement.postgres.integration.test.ts` suite is registered with `RELEASE_NOTE_PG_TEST_URL` in `tests/helpers/unitDatabaseGuard.ts` and `scripts/verify-postgres-suites.sh`; the latter applies the checked-in migration to its isolated `release_note_test` database. The standalone harness additionally verifies the disposable server identity and removes its temporary database. Tests cover migration-backed immutability, idempotent weekly source batching, deferred draft preservation, duplicate publication/send fencing, stale attempt fencing, and single source/crosspost recovery.

Keep production feature/settings unset until the owner configures the weekly local schedule, private owner identity, official Announcement guild/channel, verified invite/follow links, and explicitly reviewed public API/site routing. No real DM or announcement, Caddy activation, flag change, or production deployment is part of this implementation.
