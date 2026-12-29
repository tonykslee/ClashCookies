> **Release contract:** An owner-approved `dev` → `main` merge authorizes ordinary reviewed code and additive migration releases when `AUTO_DEPLOY_ENABLED=true`. Automatic migration activation requires the exact verified artifact, independently observed migration binding, and a fresh protected backup receipt bound to the same database identity. Destructive or data-rewriting migration evidence, unsafe recovery, or changed trust/custody still requires an exceptional owner decision. This PR does not enable the workflow or change production receiver state.

# Deployment and Install Links

## Deployment Model

> **Moving production to a new host:** use only the one-time [host transition runbook](runbooks/production-host-transition.md). Copied custody is not valid on another machine without its signed binding.

> **Historical deployment-state observation (operator-reported 2026-11-14):** At that checkpoint, staging containers, database volumes and checkout had been decommissioned to reclaim disk space, and production app/database containers were reported active and healthy. This is dated evidence, not a current host check; present production and staging state are unverified. Do not assume staging exists, automatically recreate it, or claim staging-gate coverage without an explicit reviewed release decision/waiver. See [backup/droplet preflight](diagnostics/backup-operator-preflight-2026-11-14.md).

The mirror schema gate is intentionally strict for FB-002 P2: the production source must already be migrated with `HeatMapRefBucketTarget` before a staging mirror can read or copy the parent/child projection. A pre-migration source fails the gate before target writes. The 2026-11-14 report recorded staging as decommissioned; do not provision or access infrastructure for this documentation correction.

Production and staging *when provisioned* use droplet-hosted containers with health-gated promotion.

## Automatic production deployment (#2373)

`Automatic Production Deployment` (`.github/workflows/auto-deploy-prod.yml`)
runs on a push to `main`, only when the repository variable
`AUTO_DEPLOY_ENABLED` is exactly `true` for this workflow to run. The implementation contract in this PR leaves that variable unchanged; the owner reported it off for this task. When enabled, an approved `dev` → `main` merge authorizes ordinary reviewed code and additive migrations, including the standing waiver of the decommissioned staging gate. It runs `deploy_prod.py --automatic` on the Linux runner. Code-only releases retain the existing timer/object freshness gate. A migration release verifies the exact candidate and migration plan, binds the candidate to the receiver-observed database, starts the existing fixed backup service once, verifies a fresh protected receipt for that same database, and binds the receipt to the signed activation request. Missing, stale, duplicate, mismatched, or ambiguous evidence blocks activation. Destructive/data-rewriting migrations and unsafe or incomplete recovery stay exceptional and fail closed.

The `Migration Release Flag` workflow marks migration-bearing promotions `migration-release-review` to draw attention to the migration inventory. Migration presence alone does not mean manual release is required. The label is informational: it does not authorize activation or establish safety. The launcher compares the exact artifact with the running incumbent and blocks unsupported or destructive evidence.

- the run's `GITHUB_SHA` equals its checkout and current `main`; a superseded
  run refuses instead of releasing newer code;
- the signing key is the receiver's routine key (policy version 2);
- exact-`main` CI, artifact attestation, receiver parity and incumbent checks,
  successful `dev` push runs for the promoted revision, and check-level
  disposition of earlier failed `dev` runs in the unreleased commits. A
  same-SHA retry counts only at its latest unambiguous completed attempt and
  only when its complete, unambiguous job listing shows every failed check
  passed. Duplicate job or step identities, incomplete pagination, and unknown
  conclusions are unresolved. A descendant counts only when a completed push
  run of the same required workflow on the promoted lineage proves the failed
  checks passed on one exact attempt. For `ci.yml` `checks` / `Test`, the gate
  verifies the source and target workflow, npm, and Vitest selections against
  the reviewed #2429 routing change, then requires both the retained general
  `Test` step and the dedicated `Real Docker lifecycle` /
  `Run production wrapper lifecycle tests` step to pass on that same attempt.
  Same-named jobs or steps with changed or narrower test selection, summaries,
  skipped/profile-light checks, renamed or unmapped checks, unrelated events,
  and ambiguous run identities do not prove coverage. Descendant
  `runtime-artifact.yml` mappings without a reviewed source-to-target selection
  remain unresolved; same-SHA complete retries remain eligible. Unresolved
  failures stay blocking in automatic releases with their missing evidence
  named;
- the routine authorization key can activate only the exact approved main candidate. Migration activation additionally requires the exact signed backup proof and receiver-observed migration/database binding; recovery, rollback custody and host transition remain out of scope;
- `receiver.database_headroom_bytes` and `receiver.host_headroom_bytes` set, so
  preparation enforces disk headroom;
- the installed wrapper's own host resource admission;
- `clashcookies-backup.timer` enabled and active, its last run successful within
  26 hours, and one verified off-host daily object captured during that run.
  This is backup freshness evidence, not a restore test.

The automatic Linux `deploy_prod.py` runner owns one short-lived OpenSSH master
across its receiver preflight, artifact transfer, preparation, workflow-dispatch
wait, and final SSH verification. The private per-run control socket is created
with strict pinned host verification, the exact configured identity, agent
disabled, bounded startup, and deterministic cleanup. Child SSH, SCP, and
framed-stream delivery sessions use that socket with a failing proxy fallback,
so a missing or lost master cannot open a replacement TCP connection. A lost
mutation acknowledgment is surfaced for reconciliation and is not replayed.
The separate `deploy-prod.yml` activation workflow remains unchanged and keeps
its own existing SSH action and trust boundary; no socket crosses GitHub jobs.
The owner-operated Windows launcher retains its existing SSH behavior. The
main-only read-only hosted diagnostic uses the same Linux runner transport and
remains guarded by `AUTO_DEPLOY_ENABLED == 'false'`.

The receiver limits the routine key to forward delivery and activation for the exact approved main candidate. For a migration, it requires signed exact inventory/schema digests and fresh backup receipt evidence matching the receiver-observed database identity. It cannot authorize recovery, rollback custody, or host transition. A failed activation can still leave the bot down until manual recovery (#2270).

### Receiver release marker

The automatic code-only path performs the read-only backup timer/service
inspection and exact-run B2 freshness check before claiming the receiver
marker. A migration path performs those ordinary gates and then records the
fresh fixed-service receipt in the signed binding and receiver-owned request. After claiming it, the path re-reads the same receiver snapshot before
the first receiver mutation. A migration release binds and prepares the exact
candidate first, then starts only the fixed backup unit through the narrow
sudoers command described in [`ops/backup/README.md`](../ops/backup/README.md).
The launcher does not hold the deployment lock during that call: the backup
unit acquires its existing shared FB-027 lock, which serializes it against the
deployment wrapper's exclusive lock. The caller does not retry the unit start;
it requires a new systemd invocation ID, a successful completed service, one
fresh protected B2 object with the expected database identity, and the same
receiver run snapshot after object verification. Other release gates retain
their existing ownership order.

After taking the marker, both paths recheck `main`, the incumbent and the
receiver policy. Before its first receiver change a release also writes
`.release-history/<sha>`. That record is never cleared: a SHA that changed the
receiver cannot be released again by either path, on any machine. A pre-mutation
cleanup command runs once after checking the owner-bound marker and absence of
that SHA's history record. If its SSH response is uncertain, the runner issues
one bounded read-only marker/history inspection and reports confirmed absence,
retained state, or unknown state. It never repeats the mutating cleanup; retained
or unknown state requires owner reconciliation.

The release runner applies one bounded SSH retry policy only to verified
read-only incumbent inspection, receiver policy inspection, backup status,
admission-only, and pre-mutation marker reconciliation probes. It retries an
explicit pre-authentication TCP connection refusal or connect timeout at most
twice, after 1s and 2s, with a 10s connect cap and a 35s retry deadline. Ambiguous
SSH exit 255, execution timeout, host-key or authentication rejection,
malformed/denied evidence, and every mutation remain non-retryable. These retries
do not replace or relax any freshness, identity, parity, ownership, or
post-mutation reconciliation gate. The manual main-only SSH diagnostic runs
these same probe helpers and emits per-attempt phase, elapsed time, and
sanitized result; it marks recovered transient failures separately from
exhaustion.

A release that stops with an error prints one
`[deploy-prod] failure reason_code=... incumbent=... receiver_mutation=...` line
(also an annotation in GitHub Actions) before the `blocked:` message.
`incumbent=stopped` means the receiver journal durably recorded the stop and no
verified restore. `healthy` means the incumbent passed the read-only identity,
singleton and health inspection at that moment. Anything else is `unknown`,
including an unreadable receiver, a restore in progress, a dispatched activation
that may still run, or a marker held by another release. `unknown` is not
evidence that production is up. The line carries fixed codes only and the
operation ID; the same result is retained as `failure-report.json` in the
operation workspace. A declined confirmation or an interrupted run prints no line.

Manual and automatic releases both create `.release-in-flight` under
`receiver.activation_request_root` before the first receiver change and remove
it only after verified success or a stop that changed nothing. While it exists,
no release starts. After reconciling an unresolved release with
[runbook section 9](runbooks/production-immutable-first-release.md), clear it:

```cmd
scripts\deploy-prod.cmd --clear-in-flight <operation-id> --resolution-evidence <absolute-file>
```

### Owner setup, in order

1. Install the receiver modules and wrapper from the approved `main` revision
   (the normal parity requirement).
2. Generate an Ed25519 routine key; put its public key in receiver custody and
   change the receiver authorization policy to version 2 by adding
   `routine_public_key_path`, `routine_key_id` and `routine_key_fingerprint`
   (SHA-256 of the DER public key). Set both headroom values in the
   receiver configuration.
3. After separately reviewing this PR, install the receiver modules from its approved main promotion through the existing controlled receiver maintenance path. Verify receiver parity and rehearse the signed migration/backup binding on disposable infrastructure. This implementation does not change production receiver files, keys, config, or policy.
4. Create the `production-deploy` environment, restricted to the `main` branch,
   with secrets `SSH_HOST`, `SSH_USER`, `SSH_PORT`, `SSH_PRIVATE_KEY`,
   `SSH_HOST_FINGERPRINT`, `SSH_KNOWN_HOSTS`, `DEPLOY_ROUTINE_PRIVATE_KEY`,
   `DEPLOY_ROUTINE_KEY_ID` and `DEPLOY_RECEIVER_CONFIG` (the `receiver` object
   of `deploy-main.json` as JSON). Then delete the repository-wide `SSH_*`
   secrets. The backup monitor's list-only B2 secrets stay repository-wide
   because its schedule runs from `dev`.
5. Confirm that `clashcookies-backup.service` on the production host backs up
   the production database and that a restore from it has been verified. The
   automatic gate checks freshness only.
6. Only after receiver parity, backup recovery, and disposable migration rehearsal are verified, separately enable `AUTO_DEPLOY_ENABLED=true`. This PR leaves the value unchanged/off.

## Owner-operated Windows entry point (#2235)

After an independently approved `dev` → `main` promotion, the owner runs this
one native Windows CMD entry point from `C:\Projects\ClashCookies>`; it waits
for the main workflows itself:

```cmd
scripts\deploy-prod.cmd
```

The launcher reads the existing owner-local
`%USERPROFILE%\.clashcookies\deploy-main.json` configuration without changing
it. The configuration must already contain the trusted SSH identity and
known-hosts files, signing-key custody, revision allowlist, receiver-owned
paths, and workflow/parity values. Release-specific candidate, run, attempt,
operation, binding, authorization, request, dispatch, and verification values
are derived into a new owner-local workspace for that operation; historical
release values are not reused.

The owner-operated order is deliberately explicit because the canonical
candidate verifier requires exact, canonical allowlist bytes:

1. The launcher waits for the exact-main workflows, then displays proposed
   candidate metadata—not independently verified evidence—including the exact
   main SHA, producer/signer workflow revisions, local allowlist path, and both
   run IDs and attempts.
2. The producer and signer revisions must be that exact promoted main SHA; the
   owner's promotion review covers the workflow files at that revision.
3. The launcher rejects malformed, stale, conflicting, or noncanonical local
   bytes before any receiver change. After the release confirmation, a missing
   exact revision is appended to both local and
   receiver allowlists only through the existing protected custody boundaries.
   The append is exact, preserves every historical entry, is re-read and
   revalidated, and stops if either custody boundary cannot support the safe
   update. No moving ref, latest revision, wildcard, or unrelated release is
   accepted.
4. Run independent candidate verification and continue only if it succeeds.
   The receiver uses the same downstream canonical policy, custody, trust,
   replay, and revision validators; a December 4-style parseable but
   noncanonical receiver allowlist is rejected before expectation publication
   or delivery.

Repository visibility and workflow name are taken from the verified GitHub run
metadata; they are not supplied as configuration defaults.

The changed parity pins also require one separately authorized, one-time
receiver maintenance step before the first real use: install the reviewed
`deploy-prod.sh`, immutable wrapper adapter, and workflow-dispatch helper at
the receiver-owned paths, then independently verify all three SHA-256 values
against the workflow pins and retain that parity evidence. This installation
is outside the launcher and is not performed by this change.

The trusted SSH receiver also requires a separately approved, one-time
configuration/module alignment. Set the receiver-owned private selectors to
stable legacy custody paths outside the operation-specific root, and set
`CC_RECEIVER_EXPECTATION_ROOT` to the existing
`immutable-activation-requests/.candidate-expectations` directory:

```text
CC_RECEIVER_EXPECTED_IDENTITY=~/.config/clashcookies/custody/receiver-expected-identity.json
CC_RECEIVER_OFFLINE_EXPECTATION=~/.config/clashcookies/custody/receiver-offline-expectation.json
CC_RECEIVER_EXPECTATION_ROOT=~/.config/clashcookies/immutable-activation-requests/.candidate-expectations
```

The exact stable paths are installation-specific, but the fixed selectors
must not point into an operation directory beneath the expectation root. This
allows the launcher to select exact operation-specific expectation pairs
without editing receiver configuration per release. Legacy fixed expectation
paths remain supported for compatibility; unsafe, mixed, noncanonical, or
authorization-mismatched pairs are rejected before publication. This update is
not performed by the launcher change.

### Authorization and the single interim confirmation

Invoking the launcher authorizes the routine steps of exactly the verified
current `main` release: read-only receiver inspection, the exact
producer/signer revision append, delivery and preparation, both separate signed
authorities, request publication, the main-only dispatch, and final
verification. The manifest records this as `invocationAuthorization`. It
certifies no fact and authorizes no waiver, recovery, new trust material, or
receiver installation. The automatic main-promotion authorization includes
the fixed migration backup operation only when the exact candidate requires a
migration and all backup evidence gates pass.

Until #2151 supplies machine-checkable backup readiness, owner-operated manual
releases ask one `y/N` confirmation before any receiver mutation: the owner has checked actual
evidence of a sufficiently recent, recoverable production database backup; the
staging gate is satisfied or waived for this release; the production host has
enough free memory and disk (the launcher does not measure memory; see #2259);
and a failed activation may leave production unavailable until manual recovery
(#2270). When `dev` push validation of the promoted revision is not complete,
the owner also confirms that every change merged through an independently
reviewed, green PR with verified tested-tree equivalence, and each earlier
superseded failure is listed by run ID for explicit disposition. When the
verified artifact's Prisma inputs differ from the incumbent's, the same
confirmation names the migration. The answer is recorded as `OWNER_CONFIRMED`
with `independentlyVerified: false`, never as a mechanical `PASS`. Declining or
interrupting at this point changes nothing on the receiver or in the allowlists
and the same command may be run again.

If the receiver's authoritative binding requires a migration that the manual
confirmation did not cover, the launcher asks again after preparation.
Declining then leaves a delivered and prepared operation that needs manual
reconciliation, and the same SHA is not retried. The next action is
[runbook section 9](runbooks/production-immutable-first-release.md) for the
named operation, then
`scripts\deploy-prod.cmd --resolve-operation <operation-id> --resolution-evidence <absolute-file>`
to record the completed reconciliation; a later release needs a new promoted
SHA. The same applies to any other unresolved receiver mutation.

The approved main merge is the ordinary release authorization, including reviewed migrations and the standing staging waiver. Exact CI, artifact, lineage, receiver, backup, concurrency, health, and recovery gates remain mandatory. No second migration confirmation is shown in the automatic path.

### Waiting, preflight, and refusals

- Exact-main Standard CI and the candidate workflow are polled every 30 seconds
  for at most 60 minutes. A failed or ambiguous run, a timeout, or three
  consecutive unanswered GitHub reads stops before any receiver change.
- While that wait and candidate verification run, the launcher reads the
  receiver over SSH: incumbent health and drift, pending migration names, and,
  for an automatic release, the host admission-only policy. These reads change nothing and refuse
  nothing. A problem is printed to stderr as `early warning (...)`, and the
  gate that owns it reads again and decides. An automatic release reuses a
  successful early incumbent read no older than 120 seconds, and in every case
  reads it again under the release marker,
  stopping if it changed. A manual release always reads it again before the
  confirmation. The `earlyPreflight` timing overlaps the CI wait.
- `origin/main` must stay the selected SHA, the two selected exact-`main` runs
  must still be the single successful run and attempt, and `main` must be a
  merge commit whose promoted parent is a `dev` revision.
- Unreleased validation: the range runs from the source revision of the running
  release to the selected SHA (at most 500 commits). A failed `dev` push
  Standard CI or runtime artifact run in it blocks unless its failed checks
  are covered by the latest successful same-SHA attempt or by a completed
  same-workflow `dev` push on a descendant in the promoted lineage. Coverage is
  matched by run ID, attempt, workflow path, event, SHA, recognized job and
  executed failed step. The reviewed #2429 `ci.yml` source-to-target selection
  is verified from the exact workflow, package and Vitest files; its retained
  general suite and relocated Docker suite must both pass on that same attempt.
  The current tested-tree reuse condition on `Test` is accepted only when the
  source and target `ci.yml` are identical; a reused run that skipped `Test`
  covers nothing.
  Exact job names keep matrix legs distinct, and required profile steps must
  actually run. Runtime-artifact descendant selection has no reviewed mapping
  yet and remains blocking; complete same-SHA retries are still accepted.
  Unsupported mappings, skipped checks, unrelated events,
  and ambiguous evidence remain blocking. The manual path may still disposition
  an unresolved failure through its existing owner confirmation. An
  in-progress re-run blocks. Pending or unobserved `dev` runs are reported and
  do not block, and are never counted as passed. Pull request runs are not
  inspected; they remain part of the merge and promotion review.

This check-coverage rule runs in `scripts/deploy_prod.py` on the GitHub Actions
release runner. It changes no receiver module, wrapper, adapter, dispatch
helper, or parity pin, so it requires no separate receiver installation or
parity update. Existing receiver parity checks remain mandatory and unchanged;
any later change to parity-pinned receiver files still requires its separate
receiver update and verification.
- Both checks run before the confirmation, again before the first mutation, and
  again before activation is signed. A failure at the last point needs
  reconciliation.
- Receiver tooling: for the wrapper, dispatch, preparation, and delivery entry
  points, each module in its import closure is resolved as that entry point
  would resolve it and must be byte-identical to `scripts/` at the approved
  `main` SHA; the wrapper, adapter, and dispatch parity pins must also match.
  Drift is `BLOCKED` and names the modules. Aligning them is separately
  authorized receiver maintenance; the launcher never installs or updates
  receiver files.
- Incumbent: exactly one running application runtime, which is the container and
  image durably recorded for the active release and passes the canonical
  lifecycle health check (release, preparation, operation, provenance, build,
  container identity, database, Discord, and freshness), with retained
  publication and runtime material for rollback. A legacy or unreadable
  incumbent is `UNKNOWN` or `BLOCKED` and follows the runbook instead.
  A `clashcookies`-named image alone does not make a container an application
  runtime: the repository-owned `ops/observability` Grafana service is excluded
  only when its compose project, service and config-file labels, exact container
  name, local image repository, entrypoint and restart policy all match and it
  has no ClashCookies runtime labels, application command or application port.
  Duplicate, stopped, restarting, unlabeled legacy, same-name, same-port and
  image-name-only occupants still block, and the failure names each by sanitized
  name, short ID, state and evidence kind, never environment, labels or commands.
- Migration schema: when the candidate adds a migration listed in
  `scripts/migration_schema_preflight.py`, one `READ ONLY` transaction inside the
  running incumbent container checks that the live schema meets that migration's
  own preconditions. An incompatible schema is refused, with the reason, while
  the incumbent keeps serving. It runs before the confirmation, again under
  ownership, and again before activation is signed, where it must also have read
  the database the receiver bound. Migrations without a check are listed as
  `withoutSchemaCheck`; a newer migration that can `RAISE EXCEPTION` must have
  one (`tests/test_fresh_bootstrap.py`). It does not predict lock waits, disk
  exhaustion, or changes made after the last check.
- Policy, selectors, allowlist, custody, and trust use the canonical downstream
  validators. `vm_readiness` remains unchanged; its untrusted evidence path
  cannot establish `PASS`.
- Preparation headroom admission, database identity and migration admission,
  and binding, replay, and pointer checks are enforced later by the receiver.
  Backup recoverability and the staging gate are not verified by the launcher.

Any `BLOCKED` or `UNKNOWN` result refuses. The launcher never invents backup
evidence, grants trust, falls back to direct SSH activation, or reconstructs
delivery or preparation state after receiver mutation. If activation is
dispatched but not proven successful, it warns that production may be
unavailable and points to
[runbook section 9](runbooks/production-immutable-first-release.md); automatic
rollback is not implemented (#2270).

Launcher SSH and SCP calls never read the console: a command with no payload gets
an empty, closed stdin. A command that exceeds its limit is reported as timed out
with the failed step. A timeout does not show whether the receiver applied the
command, so after receiver mutation began it needs the same reconciliation as any
other failure.

Stage durations (CI wait, verification, preflight, delivery, preparation,
dispatch, activation, final verification) are printed and written to
`timings.json` in the operation directory. Time spent at a prompt is excluded.
Timing failures never change the deployment result.

The supported workflows are limited to four cases: (1) an ordinary fresh
release; (2) a safe pre-mutation retry when the retained manifest establishes
that receiver mutation did not begin; (3) bounded observation of an existing
request-bound workflow after dispatch uncertainty, followed only by canonical
terminal verification; or (4) exceptional manual reconciliation after any
other receiver mutation. Missing or ambiguous workflow discovery never causes
redispatch, and missing local dispatch receipts do not justify reconstruction.

Evidence is retained below the configured owner-local custody workspace under
an operation-specific directory. `scripts\deploy-prod.cmd --status` reports
only sanitized local operation phases. A confirmed refusal before receiver
mutation is retryable. After receiver mutation, only an exact existing
request-bound workflow plus canonical terminal evidence can finish local
bookkeeping; all other interruptions require the existing manual
deployment/reconciliation procedure. The launcher does not resume delivery or
preparation, redispatch, reset replay protection, roll back, or remove retained
material. A fresh
invocation also refuses the same candidate SHA after any receiver-mutating
operation, even if the original manifest was manually reconciled. A different
future SHA may proceed only after the unresolved operation is manually
reconciled and all ordinary admission checks pass.

After that manual procedure is complete, the owner may record local bookkeeping
with `scripts\deploy-prod.cmd --resolve-operation <operation-id>
--resolution-evidence <local-evidence-file>`. The command acquires the local
launcher lock, requires the exact unresolved operation and existing evidence,
and requires explicit owner acknowledgment that the receiver was inspected and
uncertainty is resolved. It records the evidence path/digest/time and marks the
manifest `manual-reconciled`; it does not authenticate the evidence, contact
the receiver, grant authorization, or permit a same-SHA retry.

Dispatch correlation binds the unique operation ID into the workflow run name,
retains the exact run ID and attempt before monitoring, and retains a
failure/timeout receipt without redispatch. The installed receiver dispatch
script retains its own parity check, while the workflow independently hashes
the wrapper, adapter, and dispatch files before execution.

This is convenience orchestration only. It has an end-to-end synthetic
regression using real canonical imports and isolated Ed25519 keys, but does
not claim a verified real production deployment. Backup and recovery
automation remains the separate #2151 workstream.

Runtime expectations:

- Production runs with `POLLING_MODE=active`.
- `DISCORD_MESSAGE_CONTENT_INTENT` is unset by default. Set it to `true` only **after** enabling Message Content Intent in the Developer Portal, or Discord rejects the login. See [ticket closing](ticket-closure.md#message-content-intent).
- `NATIVE_TICKETS_PRODUCTION_ENABLED` is unset by default, which keeps native tickets off in production. See the [ticket pilot](ticket-production-pilot.md) before setting it.
- Staging runs with `POLLING_MODE=mirror`, `POLLING_ENV=staging`, and a production mirror source URL.
- The app exposes `/livez` and `/healthz`.
- `/healthz` is the readiness gate for deploy promotion.
- Docker container running status is not used as readiness.

## Deploy Modes

### Non-migration deploy

Non-migration deploys are near-zero downtime, not true zero downtime. The
version-controlled procedure is `ops/deploy/deploy-prod.sh`; the live
`~/deploy-prod.sh` wrapper remains a separately approved VM artifact.

Flow:

1. Capture `OLD_SHA` from the current checkout.
2. Fetch the target branch tip into `NEW_SHA`.
3. Diff `OLD_SHA..NEW_SHA` for `prisma/migrations/**` and `prisma/schema.prisma`.
4. If no Prisma files changed, create a temporary worktree and build the target in a build-only container.
5. The candidate build receives no production env file, database URL, production network, Discord credentials, active polling mode or startup helper; it cannot log in, register commands, run migrations or start schedulers.
6. Stop the old app only after the candidate build succeeds and the singleton guard still observes exactly one active runtime.
7. Before stopping the old app, copy its exact `dist` and dependency artifacts into owner-labeled rollback volumes. Start the canonical app on the normal port with the candidate's immutable dependency and `dist` volumes, using the normal production env and active polling mode.
8. Verify the canonical app returns HTTP 200 from `/healthz` before reporting success.
9. If canonical start or health fails, retain bounded diagnostics, remove only the deployment-owned failed container, reset to `OLD_SHA`, and restore the old app through the same readiness gate. Rollback uses a deployment-owned prebuilt launcher, so it does not depend on whether the old checkout understands `CLASHCOOKIES_PREBUILT`; it verifies the mounted artifacts, skips compilation, and runs the old checkout's `npm run start:runtime` so Prisma startup behavior is preserved.

The default promotion and rollback readiness budget is 1,500 seconds (25
minutes), calibrated above the observed 12–13 minute cold start. Every probe
has a five-second `curl --max-time` bound. The budget and per-request bound
are overrideable for an operator rehearsal through environment variables, and
the procedure logs both values. The build-only candidate compiles with the
worktree's real `/app/dist` path and copies the verified result into a
separate artifact volume; this avoids deleting a Docker mountpoint while
preserving clean-build behavior. The generated dependency and `dist` volumes
are reused by promotion, so the canonical container does not rebuild the
identical target source. Rollback uses the exact artifact snapshot captured
from the previously running container and verifies its release SHA before
starting it.

Deployment-owned artifact volumes carry explicit labels for release and role.
After a successful promotion or rollback, only detached, verified volumes
owned by this deployment are eligible for cleanup. The live release and the
known-good rollback release are retained. Diagnostic state and bounded logs
are kept in a `0700` directory with `0600` files; preexisting paths are
validated for ownership, type and symlink safety.

No pre-promotion application container is started. This is intentional:
`/healthz` remains the full Discord-plus-database readiness gate for the
canonical production runtime, while the build-only validation cannot be
mistaken for application readiness.

### Candidate lifecycle safety (FB-027 / issue #2177)

The version-controlled procedure now treats each invocation as a distinct
deployment attempt. Candidate-build and artifact-processing containers receive
attempt-scoped names and labels, do not use `--rm`, and are waited on as
daemon-managed containers. A timeout, nonzero exit, `TERM`, `INT`, `HUP`, or
cleanup path runs bounded `stop`, verifies the container is no longer running,
uses bounded `kill` if needed, removes the exact owned container, and verifies
that Docker no longer reports it. Docker CLI timeout status alone is never
treated as proof of termination; exit status 137 is reported as an exit status
unless the wrapper itself observed its deadline.

The version-controlled wrapper first acquires a kernel-backed exclusive
`flock` lock, which is released by the kernel on process death. It then checks
the older directory lock used by the live wrapper; that transition guard is
never recovered concurrently with another version-controlled attempt. The
already-installed `~/deploy-prod.sh` is not retroactively made race-free until
the reviewed wrapper is installed. Startup reconciliation enumerates Docker
resources with bounded queries and distinguishes a successful empty result
from query failure. Complete owner, environment, deployment kind, role,
revision, and attempt identity are required before removal; legacy names,
partial labels, failed inspection, and ambiguous attachments are refused.

Candidate and artifact creation write a durable attempt intent before Docker
is invoked. Bounded create, wait, inspect, log, stop/kill, remove, and
post-removal enumeration operations reconcile a container that was created
before Docker returned its ID. Cleanup failures retain ownership evidence and
block the next attempt. The lock and intent journal can support recovery after
an untrappable interruption such as SIGKILL or power loss on the next start;
they do not claim that SIGKILL itself can be handled.

Before candidate preparation, the procedure records an attempt identity,
requires one active production runtime, checks production `/healthz`, and
performs host admission. The conservative default policy reserves 1,536 MiB
for the production application, database, and essential host services; admits
the candidate only with at least that reservation plus its 1,024 MiB memory
limit; disallows candidate swap by setting the memory-swap limit equal to the
memory limit; limits the candidate to 1 CPU and 512 processes; and refuses
hosts over 25% swap use, over 75% load per online CPU, or below 1,024 free
process IDs. These are admission policy thresholds, not evidence that the
current droplet can safely compile. If the current host cannot demonstrate
the configured headroom, deployment preparation is refused without stopping
production. PID admission uses `pid_max` and the applicable cgroup PID limit,
not `/proc/loadavg`; cgroup and Docker restriction measurements must be
valid, consistent, and enforceable. Increasing timeouts or swap is not a
recovery strategy.

During candidate and artifact preparation, repeated failed health probes are
treated as confirmed production degradation after three consecutive failures;
the owned preparation container is aborted and production remains untouched.
Diagnostics record the attempt, owned container IDs, admission observations,
phase, timeout versus container exit classification, health-abort reason, and
cleanup verification. Logs are bounded and written under the existing private
diagnostics directory; credentials, env-file contents, and production
environment contents are not collected.

These protections are implemented in the repository procedure only. The live
`~/deploy-prod.sh` wrapper still requires the separately approved operator
update described above, so the transition limitation remains until that
installation occurs. Off-host compilation and restart-safe deployment are
not implemented by this change; production host resizing, wrapper installation,
promotion, and deployment remain out of scope.

### Prisma migration deploy

If the `OLD_SHA..NEW_SHA` diff includes `prisma/migrations/**` or `prisma/schema.prisma`, deploy uses the intentional downtime path.

Flow:

1. Capture `OLD_SHA` and `NEW_SHA`.
2. Detect Prisma changes from the diff.
3. Stop the old app first.
4. Start the new app through the normal startup path so `prisma migrate deploy` runs.
5. Verify the canonical app returns HTTP 200 from `/healthz`.
6. If the startup or health check fails, the deploy exits nonzero after cleanup.

## Environment Matrix

| Environment | Runtime mode | Canonical health | Temporary replacement health |
| --- | --- | --- | --- |
| Staging | `POLLING_MODE=mirror`, `POLLING_ENV=staging` | `127.0.0.1:8086/healthz` | `127.0.0.1:18086/healthz` |
| Production | `POLLING_MODE=active`, `POLLING_ENV=prod` | `127.0.0.1:8085/healthz` | `127.0.0.1:18085/healthz` |

Staging mirror mode must not run the upstream pollers directly. Production continues to own active polling and schedulers.
Mirror sync also carries the finalized war-plan history tables (`WarPlanComplianceEvaluation` and `WarPlanViolation`) so staging reads stay consistent without performing local evaluation.

## Operational Notes

- Build happens inside the replacement container before `/healthz` is available.
- A cold deploy can take a long time, so deploy scripts allow a long replacement health timeout.
- The replacement container may be running while it is still building, but that does not count as ready.
- Promotion is gated on app-level `/healthz`, not Docker status.
- The final handoff still includes a brief restart window when the old app is stopped and the canonical app is started.
- Historical SyncCycle replay is a one-time compiled repair utility. Dry-run is the default and only exact persisted `ScheduledSyncPost` boundaries can be written; prep-derived times are never promoted, and no membership snapshots or Home rows are synthesized. After the normal build, inspect with `docker exec clashcookies-app node dist/scripts/backfillMembershipHistorySyncCycles.js --guild <guild-id> --syncs <range>` and apply explicitly with `docker exec clashcookies-app node dist/scripts/backfillMembershipHistorySyncCycles.js --guild <guild-id> --syncs <range> --apply`.
- Historical participation repair is a separate one-time compiled utility. Review with `docker exec clashcookies-app node dist/scripts/backfillMembershipHistoryParticipation.js --guild <guild-id> --syncs 521-553`; apply only the reviewed scope with the same command plus `--apply`. It appends reconstructable `ClanWarParticipation` rows only, never creates SyncCycles or derived/Home state, and re-reads counts after bounded writes.

## Health Endpoints

From the droplet host, use:

- Staging:
  - `curl http://127.0.0.1:8086/livez`
  - `curl http://127.0.0.1:8086/healthz`
- Production:
  - `curl http://127.0.0.1:8085/livez`
  - `curl http://127.0.0.1:8085/healthz`

`/livez` is process liveness only. `/healthz` should succeed only when the app is ready.

## Deployment Notes

### FB-028 release evidence checkpoint (2026-12-20)

The exact `main` head `18b1697513dd35c3ddbf5011c211dc449a332d53` has successful
GitHub Actions evidence for the current off-host release path:

- [Standard CI run 50649047066](https://github.com/tonykslee/ClashCookies/actions/runs/50649047066): `checks` and `Real Docker lifecycle` succeeded, including lint, tests, PostgreSQL scenarios, build, and production-wrapper lifecycle tests.
- [Runtime Artifact Round Trip run 50649047101](https://github.com/tonykslee/ClashCookies/actions/runs/50649047101): build, GitHub-native attestation, exact artifact retrieval and validation, genuine Linux/OpenSSH receiver integration, public lifecycle integration, coordinator groups A–D, aggregate gate, and candidate handoff succeeded. The extracted runtime exercise explicitly ran without dependency installation, compilation, or Prisma regeneration.
- [Automatic Production Deployment run 50649047069](https://github.com/tonykslee/ClashCookies/actions/runs/50649047069): the `release` job succeeded for the same main SHA.
- [Deploy Production activation run 50661069875](https://github.com/tonykslee/ClashCookies/actions/runs/50661069875): the main-only `workflow_dispatch` job succeeded for that same SHA, including exact-main dispatch checks, SSH fingerprint validation, and the SSH deployment step.

These runs establish successful hosted workflow and integration gates for that exact SHA. They do not independently establish the droplet's present health, singleton state, database/Discord readiness, current backup recoverability, or resource headroom after deployment. They also do not authorize another promotion or deployment. The receiver and lifecycle test evidence covers matching prebuilt runtime startup, restart, and rollback behavior in the tested paths; it is not a substitute for fresh live-host evidence. Historical readiness and production-NO-GO statements below describe their dated checkpoints and must not override this newer workflow evidence.

### FB-028A off-host runtime artifact evidence

The separate `Runtime Artifact Round Trip` GitHub Actions workflow builds a clean runtime archive from the exact checked-out commit in the pinned `node:20-bookworm@sha256:8f693eaa7e0a8e71560c9a82b55fd54c2ae920a2ba5d2cde28bac7d1c01c9ba5` image for `linux/amd64`. The build uses Node 20, Yarn Classic 1.22.22, `yarn install --frozen-lockfile`, and the canonical `npm run build`; it retains the complete dependency tree, generated Prisma client/native engine, Prisma CLI, compiled `dist`, schema, and migrations. The legacy manifest records the full Git SHA, workflow run and attempt, package/lockfile/Prisma inputs, toolchain, platform, native-library compatibility, build duration, archive size, extracted footprint, and the SHA-256 sidecar. It remains explicitly unauthenticated development evidence.

The workflow then downloads the archive into a separate least-privilege signer job and creates a GitHub-native Sigstore artifact attestation with the immutable `actions/attest` action. The signer job has no production credentials and executes no artifact contents. A fresh validation job retrieves both the archive and attestation bundle and invokes the official `gh attestation verify` verifier against the private archive snapshot before archive parsing or publication. Certificate claims, rather than self-reported predicate fields, establish the exact repository name/ID, source ref and SHA, signer workflow and signer revision, GitHub-hosted runner, OIDC issuer, and subject digest. Authenticated GitHub Actions run metadata independently checks the run ID, attempt, event, source SHA, and workflow path; predicate run fields are correlation evidence only. The versioned authenticated envelope is separate from the legacy manifest and contains the artifact class, archive digest/size, source, signer, run, platform, and pinned image contract.

Validation downloads the published bytes in a fresh job, rejects malformed or mismatched metadata, unsafe paths, escaping symlinks, missing runtime files, wrong revisions, and incompatible platforms, then extracts safely. The producer explicitly emits GNU tar format. The accepted physical format is intentionally narrow: regular files, directories, symlinks, and bounded GNU long-name/link extension headers (`L`, `K`); PAX local/global headers (`x`, `g`), hardlinks, sparse/special types, Solaris `X`, legacy NUL-type directories, and unsupported metadata variants are rejected. Before Python `tarfile` sees the archive, a bounded gzip/tar preflight accounts for physical header checksums and supported types, zero extension padding, extension recursion, GNU long-name/link payloads, sparse representations, padded sizes, non-regular payload semantics, legacy NUL-type directory framing, and the complete tar/gzip termination. Rejecting PAX before parser dispatch removes global-dictionary amplification and prevents PAX framing or size overrides from exposing hidden headers. The preflight rejects oversized declared metadata before its body is allocated or parsed. The extracted runtime is checked in the same pinned Linux family without dependency installation, compilation, or Prisma regeneration. A disposable PostgreSQL container supplies a bounded Prisma CLI/schema check and a `SELECT 1` native-engine query probe. This does not prove the full migration chain, live VM compatibility, application readiness, or production deployment safety.

Artifacts, attestation bundles and candidate evidence are retained for 14 days and are explicitly marked non-production evidence. The workflow exercises valid cryptographic verification, modified-subject rejection, source-expectation rejection, authenticated digest binding to the hardened validator, safe extraction, the pinned Linux runtime probe, and the disposable PostgreSQL Prisma/native-engine probe. A valid development envelope is explicitly rejected by the isolated production eligibility policy. Forks or restricted runners that cannot mint attestations must fail as unavailable evidence; they must not be reported as passing and must not receive unsafe permission expansion. `scripts/runtime-boot-smoke.sh` starts the compiled application from the extracted artifact in a container with no network and placeholder credentials, and requires `/livez` 200, `/healthz` 503 with Discord not ready, and a retried login. It proves startup module loading and the health server only, not Discord readiness, database initialization, migrations or schedulers. This producer/validation workflow does not connect to Discord, use production credentials or services, install the live wrapper, or itself perform production activation. Production candidate evidence is non-authoritative; the separate exact-main deployment path and receiver authorization described below control delivery and activation. No fallback to local compilation is provided.

### Development follow-up and validation boundary

PR runs for the same workflow cancel only when superseded by a newer commit on that PR; each `dev` or `main` push has its own non-canceling concurrency key. In this workflow a PR into `dev` is profiled by its own changes against the `dev` commit it merges into (`scripts/runtime_artifact_profile.py`), not by everything `dev` holds beyond `main`: a PR that changes only documentation, ordinary application code or the listed static website files skips the lifecycle, SSH and coordinator groups, and anything else, including deletions, renames or an unprovable range, keeps the cumulative profile. The full set still runs on the `dev` push and on the `dev` → `main` promotion PR, whose required aggregate check must pass before anything reaches `main`. A scenario broken by a light PR therefore shows after its merge into `dev`, not before. Standard CI keeps its cumulative classification. `dev` and `main` pushes remain independent evidence. A `dev` push builds and attests its own non-production runtime artifact and runs the lifecycle, SSH and coordinator groups whenever the cumulative difference from `main` contains a high-risk or unknown change; when it holds only ordinary application and documentation changes, those groups are skipped. No PR artifact or runtime evidence is reused. After a reviewed green PR merge and independently verified tested-tree equivalence, the owner may begin the next feature immediately. A same-repository `dev` → `main` promotion pull request whose merge tree equals the `dev` head tree skips application CI. Promotion does not wait for `dev` push runs when the release's feature PRs meet the review, green-validation and tested-tree conditions in the [workflow details](ai-development-details.md); pending runs are not passed runs. Any unresolved dev, main, candidate, or deployment validation failure remains a release blocker until the check itself is proven or the existing manual path disposition is recorded. Main validation remains fresh except for the identical-tree `Lint`, `Test` and `Build` reuse described below, and event-dependent checks are never treated as interchangeable. The classifier rules are in the [workflow details](ai-development-details.md).

### FB-028B-3a production-candidate producer boundary

The same workflow also runs on an exact `push` to `refs/heads/main`. Only that fixed event, the approved repository and stable repository/owner IDs, the immutable workflow revision, the pinned `linux/amd64` image, and the exact checked-out `GITHUB_SHA` produce the versioned `production-candidate-runtime-evidence-v1` profile. PRs, `dev` pushes, local builds, and unsupported contexts remain development evidence or are rejected. The candidate remains `nonProductionEvidence=true`, `deployableRelease=false`, unauthenticated in its legacy manifest, and credential-free with respect to production; apart from the networkless boot smoke it never starts the runtime, and it never accesses a production database, invokes SSH, or changes production eligibility.

Candidate validation receives the expected class independently of the delivered manifests. It binds both manifests, the authenticated archive subject digest, source/ref/event, repository IDs, signer workflow and immutable revision, runner, run invocation, exact run attempt, and the pinned image. A development attestation cannot be relabeled as a candidate because the independently supplied main-push expectation and official verifier source claims must both match. The shared descriptor-backed archive preflight, checksum, extraction, file, migration, and native-engine validation boundary remains the only archive parser.

After byte-verified exact selection, the workflow emits a bounded candidate evidence record containing the main-push SHA, producer/signer revisions, run and attempt, exact artifact-service ZIP ID/name/digest/size, inner archive digest/size, platform/image, authenticated provenance, and validation measurements. A final handoff job publishes `runtime-artifact-production-candidate-handoff-{run_id}-{run_attempt}` only after every mandatory validation group succeeds. Both records are explicitly non-authoritative, are not trusted-root inputs or bearer credentials, and do not issue or consume authorization. Subsequent authorization and delivery must independently verify successful completion of the exact producer and validation run. Main-push candidate runs skip the existing development-only SSH receiver and retention integration path.

The candidate producer does not deploy. The existing `deploy-prod.yml` is now an explicit main-only `workflow_dispatch` orchestration boundary. Before invocation, an independently authorized consumer must select and verify this exact candidate and the exact successful main Standard CI run, deliver and prepare it through the existing receiver, and create the receiver-owned request binding the main SHA, exact producer run/attempt, Standard CI run/attempt, artifact and preparation digests, retained verification context, signed delivery/activation records, operation/retry identity and incumbent generation. The dispatch preflight verifies the installed wrapper, immutable adapter and preflight helper against exact reviewed hashes before execution. No public workflow input can carry a path, command, credential, private key, signed file or authorization. No genuine production delivery, promotion, activation or deployment is claimed by local validation; Docker/Linux/GitHub-native evidence remains an exact-head CI requirement.

Main pushes, including docs-only main pushes, continue to run the Standard CI jobs and the full production-candidate contract. A promotion whose tree is identical to the tested `dev` head may skip only `Lint`, `Test` and `Build`, under the [tested-tree evidence contract](diagnostics/ci-tested-tree-evidence-reuse.md#main-push-reuse-2026-12-24); everything else falls back to full CI. No development PR artifact is relabeled as a production candidate: the main artifact build, attestation and validation still run, and promotion/deployment serialization is unchanged. Release admission in `runtime_artifact_provenance.py` accepts the reuse shape, so the **receiver modules must be reinstalled once** from the approved `main` revision that carries this change before the next release; the parity check refuses a release until then.

### FB-028B-3b independently authorized candidate delivery boundary

Owner-local candidate intake is an independently bounded procedure. It queries the exact `actions/runs/{run_id}/attempts/{run_attempt}` metadata route for both the candidate workflow and the main Standard CI workflow, retrieves every page from the exact-attempt jobs routes, rejects incomplete/duplicate/unbounded pagination, and requires the current completed successful main-push profile with the actual build, attestation, artifact-validation, public-lifecycle, SSH-delivery, coordinator A–D, aggregate, and candidate-handoff jobs plus their successful mandatory steps and explicit development-only skips. Only then does it select the exact artifact-service ZIP and derive the exact inner archive identity. The resulting verification context is canonical, size-bounded, SHA-bound to that identity, explicitly non-authoritative, and retained as evidence; candidate selection evidence is never treated as approval. Historical retained contexts remain verifiable under their legacy profile.

Owner approval uses a separate external Ed25519 signing procedure. The owner reviews the canonical record prepared from the exact candidate identity and independent verification-context digest, signs it outside CI, and supplies the detached signature, immutable key ID/fingerprint, and explicit producer/signer revision allowlist. Candidate authorization uses the distinct `owner-approved-production-candidate-delivery-v1` context, has exactly the bounded forward-release validity window, and is rejected if its context, revisions, key, identity, or lifecycle do not match. No private signing key, production credential, or production default is read by the repository workflow.

The candidate SSH receiver fails closed unless the owner explicitly configures the external authorization public key, key ID/fingerprint, revision allowlist, durable replay journal, offline trusted root, and offline expectation. It requires the original ZIP, attestation bundle, canonical authorization envelope, canonical independent verification context, and canonical retained verification evidence; it verifies all of them offline before admission. Under the existing receiver-lock then shared-retention-lock order, it reserves replay state durably before atomic no-replacement publication and retention registration. Retries are identity- and evidence-matched; conflicts fail closed. Delivery never consumes authorization or activates production.

Retention owns the original ZIP, attestation, canonical authorization, independent verification context, offline expectation, verification receipt, and trusted-root snapshot. Historical offline verification rechecks the signed authorization at its issuance time and the retained context without opening the replay journal, reserving, consuming, contacting GitHub, or relying on fresh authority. Candidate delivery remains non-authoritative and production remains `NO-GO`; no deploy, activation, promotion, or production default is changed.

### Trusted SSH artifact-delivery boundary (FB-028B-2b-2)

The repository now contains a delivery-only boundary in `scripts/trusted_ssh_artifact_delivery.py`. It transfers the original exact artifact-service ZIP and bounded attestation/authorization evidence through standard OpenSSH with `-F none`, `StrictHostKeyChecking=yes`, an explicitly supplied owner-controlled `known_hosts`, global-known-hosts and proxy/multiplexing/forwarding disabled by default, an explicit disposable identity, `BatchMode=yes`, and no shell command interpolation. Only automatic Linux orchestration supplies its private control socket through a short-lived local SSH shim for framed streaming; receiver modules and ordinary delivery behavior remain unchanged. Sender pipe drains, writer cleanup, subprocess reaping, receiver frame reads, validation, and publication share bounded deadlines. The receiver accepts a length- and digest-framed stream into a private owner-checked Linux workspace outside the mutable checkout, rejects trailing bytes, and returns a structured acknowledgment bound to the requested identity and retained publication bytes. It rejects symlinked transport inputs, unsafe extracted links, path traversal, special files, substitutions, oversized or truncated inputs, incomplete ZIP evidence, and unsafe publication roots; it never executes received contents.

The receiving verifier checks the same private ZIP snapshot for the expected outer ZIP and inner archive digest/size, extracts only the named archive plus its checksum and manifest into a destination that did not previously exist, and reuses the hardened validator before atomic no-replacement publication. Receiving, publication, and trust inputs are independently configured and non-overlapping; existing ancestors, descriptor identity, temporary bytes, sidecars, and receiving elapsed time are bounded and checked. Published ZIP and attestation bytes are reverified before a new or identical-retry acknowledgment; conflicting, substituted, incomplete, or stale content is rejected. The synthetic authorization test seam reuses the existing signed-record verifier and `AuthorizationReplayJournal.reserve()` only; delivery never consumes authorization and never enables production eligibility.

Offline GitHub attestation verification is explicit and separate from online API correlation. The pinned `gh` v2.89.0 verifier receives the original bundle plus an independently acquired `trusted_root.jsonl` through `--custom-trusted-root`; the root is required to be external to the mutable checkout, privately snapshotted, owner-controlled and bounded. Offline execution removes GitHub tokens and uses an empty private `GH_CONFIG_DIR`. Root custody, acquisition, refresh, rotation, expiry and revocation remain operational responsibilities: a root must be acquired from the official `gh attestation trusted-root` path or an independently reviewed out-of-band mirror, hash-recorded, access-controlled, refreshed deliberately, and never accepted from the transferred payload. Offline certificate verification does not prove current repository-name ownership; authenticated GitHub API correlation at intake remains required for that claim. If those independent materials are unavailable, delivery fails closed.

FB-028B-2b-2b is development-evidence and test-only authorization machinery. FB-028B-2b-3 added the repository foundation for durable retention, bounded explicit GC, shared storage admission, interrupted-operation protection, custody documentation, and a sanitized repository-local readiness collector. That earlier foundation did not alter `deploy-prod.yml`, `deploy-staging.yml`, the production wrapper, runtime activation, VM state, production credentials, or production eligibility, which remains unconditionally disabled.

### FB-028B-2b-3 durable retention and readiness foundation

`scripts/durable_artifact_retention.py` is the single owner of the durable retention state contract. Its canonical JSON state is tied to the exact SHA-256 identity-directory name and retains the original artifact-service ZIP, attestation evidence, and authorization evidence where present. It distinguishes active and previous-known-good pointers, pending/reserved/in-flight/recovery-protected roles, and explicitly retired releases. The first legacy runtime rollback baseline is represented as `legacy-runtime-baseline` with `authenticated=false`; it is always protected and is never relabeled as a release.

Delivery, retention, bounded GC, and future activation share the kernel-backed `.artifact-retention.lock` in the publication root. Metadata writes use exclusive temporary files, file fsync, atomic replace, and directory fsync on Linux. Missing state requires explicit initialization on an empty root; missing, malformed, conflicting, substituted, or unknown metadata is retained as ambiguous and blocks deletion. GC is an explicit command with a dry-run inventory by default and a maximum of 16 deletions per execution; each deletion has a durable planned/deleting transaction and is revalidated through descriptor-bound ownership under the lock. It never prunes Docker, database storage, trust material, authorization replay journals, active/previous/pending/reserved/recovery-protected releases, or crash-abandoned temporary directories. Destructive GC is unsupported on non-POSIX hosts.

Delivery and preparation admission now derive bounded byte/inode requirements from the authenticated artifact-service ZIP, exact validated extraction allocation, observed legacy source allocation, changed image layers, retained evidence and configured host/database headroom. Existing retained allocations are identified once and are not added again as incremental preservation. Admission is repeated before frame copy, extraction and publication under the shared lock; insufficient space, oversized artifacts and interrupted operations fail closed without touching the running application or rollback material. The replay journal remains an independent durable authorization boundary: retained evidence does not consume or recreate authorization, and expired or replayed authorization remains rejected by `runtime_artifact_provenance.py`.

`scripts/vm_readiness.py` is a bounded, sanitized collector for later owner-authorized use in repository-local or disposable Linux environments. It reports only `PASS`, `BLOCKED`, or `UNKNOWN`, requires explicit database/host and applicable-cgroup reserve policies, rejects arbitrary private `status=PASS` JSON, never emits credentials, private keys, raw environment values, URLs, process arguments, or unrestricted Docker output, and does not install, pull, start, chmod, or invoke privileged operations. Live VM facts, installed wrapper parity, current health/scheduler state, trust-root custody, native ABI, and resource headroom remain unverified until a separately authorized probe. The collector and retention foundation do not enable production activation.

### FB-028B-3d-1 durable activation transaction foundation

`scripts/durable_activation_transaction.py` adds the non-operational activation contract while `scripts/durable_artifact_retention.py` remains the sole owner of retention metadata and pointer publication. Retention state v2 has an explicit validated upgrade path from v1, a pointer-generation fence, and one bounded `activation_operations` table. An unresolved operation records the exact candidate/runtime identity, archive-bound preparation metadata digest, activation authorization record digest, authorization/retry identities, destination, incumbent, previous-known-good release, actual rollback target, and forward/recovery pointer generations. Forward, delivery, and rollback replay consumption proofs are persisted. Every non-pointer release referenced by an unresolved or historical transaction is protected; terminal operation history fails closed at capacity and GC cannot collect a transaction-protected or ambiguous publication.

The durable phases distinguish intent from observed outcome: validated intent, authorization-consumption pending/consumed, incumbent stop intent/observation, candidate start intent/observation, candidate health verification, failed-candidate compensation authorization pending, successful activation, rollback intent/observation, successful rollback, and recovery required. Failed-candidate compensation is fenced to the actual incumbent; post-activation recovery is separately authorized; failed stop/start/health observations cannot advance as success. Observed outcomes are separate versioned evidence bound to the exact phase subject and runtime identity and, in this slice, require the isolated test-harness source. No Docker command, container replacement, health boolean, migration, wrapper, production default, or production eligibility path is wired to this contract.

Activation authority uses the existing Ed25519 verifier and replay journal with the distinct `owner-approved-production-activation-v1` context and `activation-forward`/`activation-recovery` scopes. The signed verification-context digest covers the exact operation, runtime, destination, pointer-generation, preparation, rollback-target, recovery-kind, and retry binding. Delivery authority remains `owner-approved-production-candidate-delivery-v1`; a delivery envelope cannot establish activation permission. Admission independently verifies the prepared archive-bound candidate, retained delivery reservation, resource headroom derived from retained/prepared material, independent trust custody, and canonical lock. Consumption is journal-first at the boundary and retention publication is reconciled from exact reserved/consumed evidence after interruption, including consumed entries whose authority has since expired; delivery replay consumption is separately reconciled before pointer publication. Forward expiry cannot authorize a new recovery operation, and consumed authority is never reset or substituted.

The FB-028B validation boundary now uses a bounded, private disk-backed snapshot. The source is opened as a non-symlink regular file with nonblocking/no-follow flags where supported, fstat-verified, copied with bounded reads, fsynced, permissioned read-only, and held through an owned descriptor. Checksums, preflight, `tarfile` validation, content hashing, and extraction read that snapshot rather than reopening the external pathname. Every regular entry is hashed during validation; extraction compares the validated entry contract and each content digest, rechecks the snapshot digest before publication, defers symlink creation, and atomically publishes only a complete temporary tree. Every destination ancestor must already be an existing non-symlink directory; on Linux the destination parent must be owned by the effective UID and not group/world-writable. That parent is opened and identity-checked before the private extraction workspace is created, and its descriptor is retained through extraction, cleanup, and publication. The workspace is created through that descriptor, its directory entry is checked against the retained workspace descriptor before publication, and cleanup locates the retained inode if the name was substituted. On Linux publication is descriptor-anchored and requires `renameat2(RENAME_NOREPLACE)`; if that primitive is unavailable, validation fails closed. Existing or ambiguous destinations, unsafe sidecars, source symlinks, non-regular inputs, malformed metadata, and failed extraction/validation fail closed without publishing output.

The snapshot and destination-parent descriptor are process-owned boundaries, not cryptographic protection from a same-UID or root actor with permission to inspect or mutate the validation workspace or trusted ancestor. chmod, stat, and inode checks are defense-in-depth rather than proof against that actor; the Linux production assumption is that all ancestors remain trusted existing directories and the retained destination parent is not replaced or made writable by another actor. The supported runtime is Python 3 with the maintained standard-library `tarfile` implementation on Linux/amd64 CI and Windows development hosts; Linux filesystem permissions and regular-file descriptor semantics are the production-relevant assumption. Validation reports elapsed time, archive/header limits, archive and extracted sizes, an estimated temporary disk requirement, and peak memory only when the host can measure it reliably. These are bounded validation measurements, not droplet compatibility evidence.

Candidate evidence remains non-authoritative. The isolated production policy requires an externally supplied approved release SHA, `tonykslee/ClashCookies` (stable repository ID `668452496`, owner ID `18295450`), exact `refs/heads/main` source identity and `push` event, an explicitly allowed signer workflow and immutable signer revision, exact run ID and attempt, the artifact-service ZIP ID/name/digest/byte count, the inner runtime archive name/digest/byte count, the production-candidate contract class, and the supported `linux/amd64` pinned image contract. It rejects dev pushes, PR test-merge revisions, forks, local builds, moving refs, stale or ambiguous contexts, expired artifacts, attempt substitution, ZIP/archive identity confusion, and development classifications. Production delivery identity comes only from the owner-local intake and receiver-owned activation request; neither the workflow nor the legacy wrapper selects latest-by-name or compiles a fallback.

The exact-selection contract uses `GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}` for the attempt, then the bounded CLI path for `GET /repos/{owner}/{repo}/actions/runs/{run_id}/artifacts?per_page=100`. GitHub's artifact response supplies an artifact-service ZIP digest and size but does not expose an attempt field, so selection must match the exact artifact ID, exact attempt-qualified name `runtime-artifact-{run_id}-{run_attempt}`, API digest/size, non-expired retention, coherent attempt chronology, run source SHA/branch/repository/owner, artifact head SHA/branch/repository, PR head/base/test-merge correlation where applicable, and authenticated inner archive digest/size. A run-scoped latest-by-name query, branch-tip lookup, duplicate match, missing page, rerun substitution, future-created artifact, or partial rerun without those bindings is a refusal. The artifact-service ZIP and inner `tar.gz` are separate identities; byte verification is reported only after the exact ZIP has been consumed from a private descriptor-backed snapshot that is also parsed.

Protected GitHub environments can provide human approval for a job, but upstream environment approval evidence does not durably bind an exact artifact-service ZIP and inner archive for offline delivery. The authorization-only feature branch adds a versioned canonical authorization record and detached Ed25519 verification through the installed OpenSSL tooling. The record binds the exact immutable release identity, explicit owner-supplied producer/signer revision allowlists, 24-hour forward validity, stable retry identity, and separate recovery context. The trusted public key and durable replay journal are required as external inputs outside the mutable checkout; the verifier requires an independently expected key ID and Ed25519 SPKI fingerprint, verifies from a bounded private key snapshot, and parses only those verified canonical bytes. Replay state is reverified and bound to the canonical signed-record digest, key fingerprint, full identity, operation, scope, recovery context, issuance, and expiry. The journal maintains verified directory identity, uses a bounded five-second serialized lock acquisition, private owner-checked Linux directories, atomic no-replace reservations, unique transition files, re-fsyncs identical existing reservations before acknowledging retries, and fails closed on file/directory fsync errors. Windows development validation uses an explicit non-production mode and does not claim Linux durability guarantees. Tests use disposable keys and isolated temporary stores.

No production key, trust root, allowlist, replay store, or production authorization consumer is provisioned by this repository task. Typed constructors, JSON diagnostics, fixtures, and public dispatch inputs remain non-authoritative. Forward authorization cannot be reused for rollback: rollback requires a separately signed recovery authorization. The final dispatch invokes the existing wrapper only after receiver-owned request validation; live wrapper parity, VM state, and production authorization custody remain unverified.

The exact-main Actions checkpoint above supersedes this section's earlier statement that production consumption, promotion, and deployment had not occurred. Remaining acceptance is release-specific: independently verify current host health/singleton and database/Discord readiness, confirm current backup/recovery and resource evidence, and review the exact release and migration/rollback facts before any future promotion. Workflow success does not close issue #2178 or authorize another deployment.

Production consumption must carry the exact main-push event SHA, run ID, attempt, artifact identity, signer revision, preparation metadata, delivery/activation authority, operation/retry identity, and incumbent generation; it must select that exact run/attempt and artifact digest rather than resolve a newer branch tip or use latest-by-name lookup. Production use still requires the owner-approved activation consumer, a reviewed offline-root lifecycle, actual external key custody, the first legacy-runtime rollback capture, current VM image/native ABI/filesystem/inode/disk/memory/swap/cgroup facts, live health and singleton checks, and preserved FB-027 lock, attempt ownership, deadlines, and cleanup. Historical VM observations and GitHub-hosted measurements are not current production compatibility evidence.

- **Backup release gate — historical evidence:** A real encrypted off-host backup and separate disposable PostgreSQL 17 restore were operator-verified at the November 15 checkpoint. Later owner-reported evidence recorded the timer enabled/active, a successful scheduled backup on December 18, and a passing independent freshness-monitor run ([PR #2468](https://github.com/tonykslee/ClashCookies/pull/2468), [run 50286616717](https://github.com/tonykslee/ClashCookies/actions/runs/50286616717)). This is dated evidence, not a current timer/service check or restore of that scheduled object. Current timer state and later cycles are unverified; recovery custody, staging waiver, and any migration-bearing release still require their own current evidence and review.

- Commands are registered as guild commands using `GUILD_ID` on startup.
- If commands are missing, verify environment (`DISCORD_TOKEN`, `GUILD_ID`) and restart.
- Observability is documented separately in `docs/observability.md` and stays localhost-only by default on the droplet.
- Droplet deploys use the Yarn path (`yarn.lock`) for deterministic installs.
- The current container path uses `ops/deploy/container-start.sh`, which runs the dependency guard and then starts the app.
- Local/manual `yarn start` rebuilds from `src` before launching the compiled `dist` app, and the build step cleans `dist` first so stale artifacts do not survive between local builds. The immutable production path starts the exact prepared runtime; ordinary restart does not compile or regenerate Prisma.

FB-028B-3c preparation is separate from this activation path. The immutable
preparation entry point creates read-only candidate and legacy runtime material
outside the checkout. The final workflow cutover leaves active/previous
pointers, migrations, and production runtime untouched until the separately
authorized `Deploy Production` dispatch consumes a receiver-owned immutable
activation request.

## Install Links

Prod guild install:
https://discord.com/oauth2/authorize?client_id=1131335782016237749&permissions=2252195353848912&integration_type=0&scope=bot+applications.commands

Prod user install:
https://discord.com/oauth2/authorize?client_id=1131335782016237749&integration_type=1&scope=applications.commands

Staging guild install:
https://discord.com/oauth2/authorize?client_id=1474193888146358393&permissions=2252195353848912&integration_type=0&scope=bot+applications.commands

Staging user install:
https://discord.com/oauth2/authorize?client_id=1474193888146358393&integration_type=1&scope=applications.commands

A personal (user) install adds commands to an account, not a bot to a server, so it requests no permissions.

Dusk never asks for Administrator. `tests/installLinks.test.ts` keeps these links (and the public site's invite) to exactly this set, `2252195353848912`:

| Permission | Why Dusk needs it |
| --- | --- |
| View Channels | Read and post in the channels it is configured for |
| Send Messages | Feeds, reminders, dashboards, announcements |
| Send Messages in Threads | The same delivery when the target is a thread |
| Embed Links | Almost every Dusk message is an embed |
| Attach Files | Uploaded images, exports and ticket transcripts |
| Read Message History | Edit and reconcile its own posts, read reactions, archive tickets |
| Add Reactions | Sync-time clan badges, checklist and base-swap acknowledgments |
| Use External Emojis | Clan badges and custom emoji from other servers |
| Mention @everyone, @here, and All Roles | Pings for roles that are not mentionable |
| Pin Messages | Pin dashboards and sync posts |
| Manage Messages | Delete the typed `!welcome` command; pinning where Pin Messages is not yet separate |
| Manage Roles | Auto-roles, clan rep and roster roles, Duskits shop and Market roles, ticket channel access |
| Manage Nicknames | Auto-role nickname updates |
| Manage Channels | Create, rename and delete ticket channels |
| Manage Threads | Confirm a closing ticket has no private threads; base contest entry threads |
| Create Public Threads, Create Private Threads | Deny them in ticket channels and lock them on close (a bot can only set permissions it holds) |

Notes for server owners:

- Dusk's role must be above every role it assigns, and above members whose nickname it changes.
- Dusk has no access to a private channel unless its role or a channel override grants it. Commands that post there report or skip the failure.
- A server that requires 2FA for moderation also requires the application owner to have 2FA for the Manage permissions above.
- Changing a link does not change an existing install. A server that granted Administrator keeps it until someone edits the bot's role.
- The Discord Developer Portal's default install settings (Installation page) are separate from these links and are changed there by the application owner: guild install with scopes `bot` and `applications.commands` and the permissions above, user install with `applications.commands` only, and no Administrator.

### FB-028B-3d-2 immutable runtime lifecycle (not operationally enabled)

The repository now has a separate `scripts/immutable_runtime_lifecycle.py`
boundary for a future owner-authorized consumer. It uses exact retained and
prepared identity, the pinned local `linux/amd64` image, read-only prepared
runtime contents, direct compiled startup, bounded Docker operations, exact
container/process/mount identity, and fresh identity-bound health. It does not
alter the existing production/staging startup defaults or invoke the wrapper.
Automatic restart is disabled; explicit committed-runtime restart is allowed
only after revalidating the same immutable inputs. Production status remains
`NO-GO` pending wrapper integration, live VM evidence, trust/authorization
custody, migration policy, and controlled owner-approved release.

The singleton classifier recognizes Grafana when its Compose identity is
either the existing single observability base file or the exact ordered OVH
pair `/opt/clashcookies-observability-52dc2f08/ops/observability/docker-compose.yml,/opt/dusk-logs-ingress/docker-compose.grafana.yml`.
This is an exact exception for the verified base plus Grafana ingress overlay;
unknown, extra, or reordered Compose files remain application evidence and
block the singleton check. All other runtime identity signals and duplicate
Dusk runtime checks remain active.

This sender-local custody correction does not modify receiver code. The
`trusted_ssh_artifact_delivery.py` entry point remains receiver parity-pinned;
its installed bytes and import closure must match the exact approved `main`
revision. After the reviewed change is merged to `dev` and its containing
revision is promoted to `main`, any receiver installation or reconciliation
still requires separate owner authorization through the existing
receiver-maintenance/host-transition procedure. Invoking the release launcher
does not authorize or perform it.

After promotion, first compare the installed receiver entry point and its
import closure with the exact promoted `main` SHA. If all installed bytes
already match, no reinstall is needed. If any file is missing or differs,
separately authorize maintenance and install only the needed files from that
reviewed SHA at `~/.local/lib/clashcookies/` on the receiver hosts covered by
the host-transition runbook. Verify the complete entry-point import closure at
those receiver-owned paths:
`durable_artifact_retention.py`, `runtime_artifact_provenance.py`,
`trusted_ssh_artifact_delivery.py`, and `validate-runtime-artifact.py`. For
each file, compare the installed SHA-256 with
`git show <promoted-main-sha>:scripts/<file> | sha256sum`; replace a file only
from that reviewed SHA. Preserve the signed record's nine module digests and
independently verify the installed `deploy-prod.sh`, immutable wrapper adapter,
and workflow-dispatch helper SHA-256 values against the parity pins in that
same promoted `main` revision. Retain the commit SHA, installed-file hashes,
pin comparison, and operator authorization as maintenance evidence. Before a
later separately authorized release can mutate the receiver, its existing
read-only drift/parity preflight must report `PASS` against that exact `main`
SHA. Follow [production host transition](runbooks/production-host-transition.md)
for the maintenance boundary; no production receiver is changed by this
repository task.

### Routine authorization timestamps

The launcher creates `issued_at` in UTC after the independent verification
context's `verificationCompletedAt`, signs the canonical authorization record
with the configured routine key, and gives the forward authority a 24-hour
validity window. The receiver checks `issued_at <= receiver UTC now < expires_at`;
therefore a receiver clock behind the launcher's issuance time could produce a
stale/not-yet-valid refusal. This is a plausible clock-skew hypothesis only:
the retained incident log has no receiver reason code or clock observation,
so it does not establish skew as the cause. The local Ed25519 verification
receipt timestamp is generated during signature verification and is not a
replacement for the independent verifier's context timestamp. Do not make a
production delivery attempt solely to test this hypothesis.

## Dusk REST API HTTPS ingress

The read-only [Dusk REST API](api/README.md) is exposed, once the owner approves activation, through a separate Caddy Compose project (`ops/ingress/`) on the production Docker network. It publishes only ports 80 and 443, never the API listener, health port or database, and does not change the immutable runtime's container contract, published port, env-file handling or deployment safeguards. API keys and `DUSK_API_*` settings live in the existing private runtime configuration file, which is applied by an activation (a committed-runtime restart refuses an edited file). The same ingress serves the interactive API documentation at `/docs` (Swagger UI from pinned, vendored files and the repository's single `docs/api/openapi.json`; no CDN, no extra service). Enabling it needs the runtime file edited before the launcher is invoked (the launcher has no pause for edits) and a new release SHA. Exact operator steps, checksum verification, private environment recovery, rollback and credential handoff: [HTTPS ingress runbook](runbooks/dusk-api-https-ingress.md).
