# First-release immutable production runbook

Status: repository-tested cutover procedure; production remains `NO-GO` until
the live prerequisites below are independently verified and the owner approves
the release. This runbook does not authorize production access, promotion,
backup execution, migration, deployment, restart, or rollback.

## Boundaries and evidence

The supported first-release path has two separately authorized phases:

1. An owner-approved `dev` → `main` promotion starts `Runtime Artifact Round Trip`.
   A successful exact `push` to `refs/heads/main` produces a non-authoritative
   candidate handoff artifact named
   `runtime-artifact-production-candidate-handoff-{run_id}-{run_attempt}`. It
   does not invoke SSH or change production.
2. After independent verification, signed delivery authorization, trusted SSH
   delivery, immutable preparation, and separate activation authorization, an
   owner starts `Deploy Production` with `workflow_dispatch` on `main`, passing
   only the receiver-owned request ID and approved main SHA. The dispatch
   invokes the existing `~/deploy-prod.sh` with explicit immutable mode.

The handoff is evidence only. `scripts/runtime_artifact_provenance.py` remains
the owner-local verifier for the exact run/attempt, artifact-service ZIP,
attestation and inner archive. `scripts/trusted_ssh_artifact_delivery.py`,
`scripts/immutable_runtime_preparation.py`,
`scripts/production_wrapper_immutable_runtime.py`,
`scripts/durable_activation_transaction.py`, and the existing retention and
lifecycle modules remain the authorities for delivery, preparation, activation,
replay, readiness, rollback, and recovery.

The candidate verifier also requires the exact successful main Standard CI
attempt (`.github/workflows/ci.yml`) and records its `checks` and `Real Docker
lifecycle` jobs in the retained verification context. The candidate artifact
run and the Standard CI run are separate exact run/attempt identities; neither
may be replaced by a latest-by-name lookup.

For routine owner operation on Windows, `scripts\deploy-prod.cmd` is the
repository convenience entry point. It is an orchestration layer over the
procedure below, not a new authority: it derives a fresh exact candidate and
operation, uses the canonical provenance and transaction functions, and retains
sanitized operation evidence outside the checkout. Invoking it authorizes the
routine steps for that exact release; it asks one release confirmation before
receiver mutation (backup evidence, staging gate or waiver, and any expected
migration) and asks again only for a migration that confirmation did not cover.
The delivery and activation signatures remain distinct authorities. See
[the owner-operated entry point](../deployment.md#owner-operated-windows-entry-point-2235)
for the waiting, preflight, and refusal contract.
It verifies receiver-side revision-allowlist readiness, publishes fresh
release-bound expectation files with private no-replace custody, consumes the
actual preparation interface and digest, binds the unique operation ID into
workflow dispatch correlation, and has no direct-SSH activation fallback. A
successful synthetic test or workflow exit is not a real production
verification; the owner must still satisfy the live prerequisites and review
the final authoritative lifecycle evidence below.

The launcher supports four operational workflows: an ordinary fresh release; a
safe pre-mutation retry when retained local evidence establishes that receiver
mutation did not begin; bounded observation of an exact existing request-bound
workflow after dispatch uncertainty followed by canonical terminal verification;
or exceptional manual reconciliation for every other receiver-mutating
interruption. A fresh invocation never resumes delivery or preparation, and
never redispatches when workflow discovery is empty or ambiguous.

## 1. Pre-release operational verification

For a routine launcher release, health, singleton, incumbent rollback material,
installed receiver tooling, trust and policy custody, and database migration
admission are checked mechanically. The owner still verifies backup
recoverability, the staging gate, and host memory and disk headroom for the
release confirmation (preparation enforces only configured storage admission;
nothing measures memory). The list
below applies in full to the manual procedure and to any exceptional operation.

The owner verifies, outside this repository workflow, the current production
database identity and migration baseline, a fresh recoverable backup/restore
path, host headroom and singleton state, application health, the incumbent
runtime and Raid compatibility, and the production SSH/known-host boundary.
The live wrapper, installed adapter, trust root, Ed25519 public key, revision
allowlist, replay journals, retention roots, runtime environment, and request
root must be independently inspected. Historical diagnostics and successful CI
are not current live evidence.

Any missing, contradictory, stale, expired, or ambiguous prerequisite is a
refusal. Production stays untouched.

Completed Prisma history is authenticated by unique migration-name membership
and permitted checksums rather than filename order. Partial history remains an
exact prefix, except when the same authorized operation resumes its own
interrupted migration (section 9). Unfinished rows remain a refusal. The
observed FB-028 Raid transition is admitted only when the incumbent and
candidate inventories differ at that named migration and exact checksum pair,
the schemas are identical, and the separately inspected Raid table/index
catalog matches one of the two reviewed runtime layouts. When the database
already contains the candidate checksum and valid catalog evidence, the
transition is a compatibility no-op: no migration or database repair is
executed. The binding and later restart/rollback revalidation retain the exact
inventory, schema, database identity, runtime-integrity, and compatibility
evidence digests.

## 2. Wrapper and adapter parity

Compare the reviewed repository files with the separately installed artifacts:

```bash
sha256sum ops/deploy/deploy-prod.sh scripts/production_wrapper_immutable_runtime.py
sha256sum scripts/production_workflow_dispatch.py
sha256sum ~/deploy-prod.sh ~/.local/lib/clashcookies/production_wrapper_immutable_runtime.py
sha256sum ~/.local/lib/clashcookies/production_workflow_dispatch.py
```

The installed `~/deploy-prod.sh` must preserve the inherited FB-027 lock and
the explicit `CC_IMMUTABLE_RUNTIME_MODE` boundary. The installed adapter and
dispatch preflight must be absolute, non-symlink regular files at the
receiver-owned paths used by the workflow. The workflow contains the reviewed
SHA-256 parity material for all three files and refuses before wrapper
execution on any mismatch. Do not install or modify these files as part of this repository
task.

The launcher additionally requires every receiver-executed module to be
byte-identical to `scripts/` at the approved `main` SHA, resolved the way each
entry point loads it (`RECEIVER_ENTRY_MODULES` in `scripts/deploy_prod.py`). A
module need not be installed beside an entry point that does not import it. A
release that changes one of them therefore needs separately authorized receiver maintenance
before the launcher will proceed.

## 3. Main promotion and candidate generation

After the normal release review, the owner explicitly promotes the reviewed
commit to `main`. The artifact workflow must complete the pinned off-host build,
GitHub attestation, exact byte/provenance validation, and every mandatory
validation group. Inspect the handoff artifact and retain its:

- candidate identity digest, source SHA, `run_id`, and `run_attempt`;
- artifact-service ZIP ID/name/digest/size and inner archive name/digest/size;
- producer and signer workflow revisions; and
- aggregate validation-gate results.

If the build, attestation, any mandatory validation, or final handoff fails or
is incomplete, there is no activation candidate. There is no legacy SSH
deployment trigger and no on-host compilation fallback.

## 4. Independent verification and signed delivery authorization

On the owner-controlled machine, use the exact handoff values to create an
attempt-qualified selection request. Run the existing completed-candidate
intake, which queries the exact Actions attempt and all bounded job pages:

```bash
python scripts/runtime_artifact_provenance.py --verify-completed-candidate \
  --selection-request <selection-request.json> \
  --candidate-service-zip-output <artifact-service.zip> \
  --candidate-attestation-bundle-output <attestation-bundle.json> \
  --candidate-verification-context-output <verification-context.json> \
  --candidate-identity-output <candidate-identity.json> \
  --authorization-allowlist <owner-revision-allowlist.json>
```

The selection request must include `standard_ci_run_id` and
`standard_ci_run_attempt` for the successful `main` push from
`.github/workflows/ci.yml`. The verifier fetches both exact attempts and
rejects a missing, failed, substituted, future-dated, or incorrectly sourced
Standard CI run. The retained context is not eligible for signing until the
current `production-candidate-main-push-v1` workflow profile, all mandatory
jobs, explicit development-only skipped steps, final aggregate gate, and
candidate handoff are present.

Review the canonical identity and verification context. Prepare and sign the
separate Ed25519 delivery authorization with the existing
`--prepare-authorization` and `--assemble-authorization` command paths in
`runtime_artifact_provenance.py`. Keep the private key local; never put it,
the signed envelope, or a credential in workflow inputs or logs.

### Owner-operated revision allowlist procedure

The launcher first displays proposed candidate metadata—not independently
verified evidence—including the exact main SHA, producer/signer workflow
revisions, local allowlist path, and both CI/artifact run IDs and attempts. The
launcher then follows this bounded order:

1. The displayed revisions are the exact promoted `main` SHA, whose workflow
   files were covered by the promotion review.
2. The launcher requires canonical bytes accepted by the downstream
   `immutable_runtime_preparation.py` and trusted-delivery validators. A
   missing exact producer/signer revision is shown as an append-only update;
   after the release confirmation, the launcher applies only that
   exact update under the existing local and receiver custody boundaries,
   preserving historical entries and revalidating the bytes. It stops if
   either protected boundary cannot safely update. Do not use `main`,
   `latest`, a wildcard, or a revision from another release.
3. Run independent candidate verification with the exact reviewed values and
   continue only after it succeeds. A parseable but noncanonical allowlist,
   stale policy, custody conflict, or revision mismatch is a specific
   preflight blocker before receiver expectation publication or delivery.

Repository visibility and workflow name come from the independently verified
GitHub run metadata, so they must not be filled from a static configuration
default.

The changed parity pins require one separately authorized, one-time receiver
maintenance step before real use: install the reviewed `deploy-prod.sh`,
immutable wrapper adapter, and workflow-dispatch helper at the receiver-owned
paths, verify each SHA-256 against the workflow pins, and retain that parity
evidence. The launcher does not install or modify these files.

## 5. Launcher preflight and authorization

The contract is defined once in
[deployment: owner-operated entry point](../deployment.md#owner-operated-windows-entry-point-2235).
In summary: invoking the launcher authorizes the routine steps for the exact
verified `main` release; mechanical checks report `PASS`, `BLOCKED`, or
`UNKNOWN`; and one confirmation before receiver mutation covers backup
evidence, the staging gate or waiver, host memory and disk headroom,
activation-failure risk, incomplete or superseded `dev` validation, and any
expected migration. The launcher does not run backups, install receiver files, grant
trust, or create a waiver of its own. Separate signed delivery and activation
authorities are still produced and verified.

The authoritative migration binding is established after preparation. A
migration not covered by the confirmation needs a second answer before
activation is signed. The narrow post-dispatch path reuses the retained
canonical request, signed authorities, binding, and evidence; observes only an
exact existing workflow; retries only transient receiver-lock contention; and
marks local bookkeeping complete only after canonical terminal evidence proves
the original operation succeeded. It asks no question. Mid-delivery or
preparation recovery and automatic recovery signing remain unsupported.

## 6. Trusted delivery and immutable preparation

Use the existing `trusted_ssh_artifact_delivery.py` sender API with the exact
service ZIP, identity, attestation, verification context, delivery envelope,
known-hosts file, and receiver authorization policy. The receiver must retain
the original bytes and all evidence under the exact candidate identity; it must
reserve delivery replay authority without consuming activation authority.

The supported sender boundary is the existing
`trusted_ssh_artifact_delivery.deliver_exact_artifact_over_ssh(...)` API with a
receiver-owned `SshDeliveryEndpoint` and the exact candidate inputs. For a
production candidate it requires the attestation bundle, signed
`forward-release` delivery envelope, and independent verification context; the
receiver command is the existing `python3 -m trusted_ssh_artifact_delivery
receive` path with receiver-selected roots, trusted root, offline expectation,
and authorization policy. Do not replace this with an ad-hoc SSH command or a
new receiver.

On the receiver, run the existing preparation command with receiver-owned
absolute roots, the retained identity digest, trusted-root version, preserved
legacy source, database/host headroom, and the canonical deployment lock:

```bash
python scripts/immutable_runtime_preparation.py prepare \
  --publication-root <receiver-publication-root> \
  --prepared-root <receiver-prepared-root> \
  --repository-root <receiver-checkout> \
  --identity-sha256 <candidate-identity-sha256> \
  --identity-file <receiver-candidate-identity.json> \
  --authorization-policy <receiver-authorization-policy.json> \
  --trusted-root <receiver-trusted-root.jsonl> \
  --trusted-root-version <trusted-root-version> \
  --legacy-source <preserved-legacy-source> \
  --deployment-lock-file <receiver-deployment-lock> \
  --database-headroom-bytes <bounded-value> \
  --host-headroom-bytes <bounded-value>
```

Preparation must finish as `prepared-not-activated` and produce the exact
`preparation.json` digest. Any mismatch or interruption requires the existing
reconciliation/recovery path; it must not choose another candidate.

## 7. Exact activation authorization and explicit invocation

Create a receiver-owned private request directory containing canonical
`request.json` and the separately signed `activation-authorization.json`. The
request schema is exactly:

```json
{
  "contract": "clashcookies.production-activation-request",
  "version": 1,
  "requestId": "release-2026-11-29-01",
  "mode": "activate",
  "approvedMain": {
    "sourceSha": "<approved-candidate-main-sha>",
    "sourceRef": "refs/heads/main",
    "event": "push",
    "producerRunId": 123456789,
    "producerRunAttempt": 1,
    "artifactServiceZipSha256": "<artifact-service-zip-sha256>",
    "archiveSha256": "<inner-archive-sha256>",
    "standardCi": {
      "workflow": ".github/workflows/ci.yml",
      "runId": 123456790,
      "runAttempt": 1,
      "sourceSha": "<approved-candidate-main-sha>",
      "status": "completed",
      "conclusion": "success"
    }
  },
  "candidate": {
    "identitySha256": "<retained-candidate-identity-sha256>",
    "verificationContextSha256": "<retained-context-sha256>",
    "artifactServiceZipSha256": "<artifact-service-zip-sha256>",
    "archiveSha256": "<inner-archive-sha256>"
  },
  "preparation": {"metadataSha256": "<preparation-json-sha256>"},
  "operation": {
    "id": "<new-operation-id>",
    "retryKey": "<new-retry-key>",
    "incumbentPointerGeneration": 0,
    "deliveryAuthorizationRecordSha256": "<retained-delivery-record-sha256>",
    "activationAuthorizationRecordSha256": "<activation-record-sha256>"
  },
  "activationAuthorizationFile": "activation-authorization.json",
  "runtime": {
    "publicationRoot": "<receiver-publication-root>",
    "preparedRoot": "<receiver-prepared-root>",
    "repositoryRoot": "<receiver-checkout>",
    "trustedRoot": "<receiver-trusted-root.jsonl>",
    "activationJournal": "<receiver-activation-journal>",
    "authorizationPolicy": "<receiver-authorization-policy.json>",
    "trustedRootVersion": "<trusted-root-version>",
    "containerName": "clashcookies-app",
    "network": "clashcookies-prod_default",
    "hostPort": 8085,
    "healthPath": "/healthz"
  }
}
```

The first activation binds `incumbentPointerGeneration: 0`; negative values,
booleans, future values, and stale values are refused. The request root,
request directory, request JSON, and activation envelope must be owner-private
regular material with safe non-symlink ancestors and bounded reads. Trust roots
and authorization policies remain independently configured receiver files; they
are not supplied by the request or workflow inputs.

Construct the activation context from the retained candidate verification
context and the prepared runtime metadata, then prepare and sign the existing
record without generating authority in CI:

```bash
python scripts/runtime_artifact_provenance.py --prepare-authorization \
  --authorization-identity <retained-candidate-identity.json> \
  --authorization-id <activation-id> \
  --authorization-issued-at <utc-issue-time> \
  --authorization-expires-at <utc-expiry-time> \
  --authorization-key-id <owner-key-id> \
  --authorization-scope activation-forward \
  --authorization-verification-context <retained-context.json> \
  --authorization-output <activation-record.json>

openssl pkeyutl -sign -rawin -inkey <owner-private-key.pem> \
  -in <activation-record.json> -out <activation-record.sig>

python scripts/runtime_artifact_provenance.py --assemble-authorization \
  --authorization-record <activation-record.json> \
  --authorization-signature <activation-record.sig> \
  --authorization-output <activation-authorization.json> \
  --authorization-identity <retained-candidate-identity.json> \
  --authorization-public-key <owner-public-key.pem> \
  --authorization-repository-root <owner-custody-root> \
  --authorization-key-id <owner-key-id> \
  --authorization-key-fingerprint <public-key-sha256> \
  --authorization-allowlist <owner-revision-allowlist.json>
```

The candidate delivery record is prepared and signed separately with the
existing `forward-release` scope and approved destination before trusted SSH
delivery. Activation authority is a distinct `activation-forward` record; do
not reuse the delivery signature or private key in the workflow. Keep all
private signing material outside the repository, VM request inputs, workflow
inputs, and logs.

Start `Deploy Production` manually from `main` with `request_id` and
`approved_main_sha`. `approved_main_sha` is the exact candidate SHA selected by
the owner. The dispatch's `github.sha` is the workflow revision used for this
invocation; it is checked separately and must equal the approved candidate
SHA, but it is not a substitute for the retained candidate/run/attempt
evidence. The workflow supplies no path, command, private key, credential,
authorization file, or signed material. The adapter derives the
request and authorization paths from the receiver-owned request root, rejects
conflicting public/request/retained values, acquires the existing deployment
lock, and invokes:

```bash
CC_IMMUTABLE_RUNTIME_MODE=activate \
CC_IMMUTABLE_RUNTIME_REQUEST_ID=<request-id> \
CC_IMMUTABLE_RUNTIME_APPROVED_MAIN_SHA=<approved-main-sha> \
CC_IMMUTABLE_RUNTIME_GITHUB_REF=refs/heads/main \
DEPLOY_OUTER_TIMEOUT_SECONDS=10800 \
python3 ~/.local/lib/clashcookies/production_workflow_dispatch.py
```

The fixed dispatch preflight first verifies the installed `~/deploy-prod.sh`,
immutable adapter, and dispatch preflight against the exact reviewed SHA-256
material embedded in the reviewed workflow. Missing, outdated, substituted or
unreadable files refuse before `~/deploy-prod.sh` is executed. The preflight
then loads the receiver-owned request; only after that succeeds does it
`execve` the existing wrapper, which revalidates the same request and signed
authority under the inherited FB-027 lock.

The immutable wrapper then consumes only the exact retained, prepared,
independently authorized candidate. It never selects latest-by-name, mints
authority, compiles from checkout, or falls back to the legacy activation path.

The receiver must independently configure the custody paths before dispatch;
the request JSON is checked against these values and cannot replace them:

```text
CC_RECEIVER_TRUSTED_ROOT=/srv/clashcookies/custody/trusted-root.jsonl
CC_RECEIVER_AUTHORIZATION_POLICY=/srv/clashcookies/custody/receiver-authorization-policy.json
CC_RECEIVER_ACTIVATION_JOURNAL=/srv/clashcookies/custody/activation-journal/
CC_RECEIVER_EXPECTATION_ROOT=~/.config/clashcookies/immutable-activation-requests/.candidate-expectations
```

The last variable is a one-time receiver-owned configuration/module alignment
that must be separately approved and parity-verified before routine launcher
use. The fixed `CC_RECEIVER_EXPECTED_IDENTITY` and
`CC_RECEIVER_OFFLINE_EXPECTATION` selectors must be moved or aligned to stable
legacy custody files outside this root; they must not reference a prior
operation directory. The root is a private directory containing
operation-specific expectation directories; the launcher supplies only the
exact `expected-identity.json` and `offline-expectation.json` filenames
beneath the verified operation directory. The receiver continues to support
its legacy fixed expectation paths, but operation-specific delivery refuses to
proceed if this root is missing, unsafe, noncanonical, or not receiver-owned.
Do not perform this update as part of the launcher change.

The reviewed receiver dependency layout is fixed: `~/deploy-prod.sh`,
`~/.local/lib/clashcookies/production_wrapper_immutable_runtime.py`, and
`~/.local/lib/clashcookies/production_workflow_dispatch.py` must be the exact
parity-verified files. The receiver-owned request root is
`~/.config/clashcookies/immutable-activation-requests/`; its request directory,
canonical `request.json`, and fixed `activation-authorization.json` are private
and bounded. The custody paths above, including the policy, trusted root and
activation journal, remain outside request-selected authority and must be
owner-private before the wrapper is invoked.

## 8. Health verification and durable activation commit

The existing lifecycle performs incumbent stop, candidate start, readiness and
singleton checks, then commits the exact pointer generation and activation
history through `durable_activation_transaction.py`. A failed health gate must
leave a known incumbent or enter the durable recovery boundary. A successful
process exit alone is not a successful activation; inspect the durable result,
health evidence, pointer generation, and retained candidate identity.

## 9. Restart, rollback, and interruption recovery

Use the existing wrapper modes only with the same durable operation binding:
`restart` reuses the committed operation, while `rollback` and recovery
reconciliation require a separately signed recovery authorization. Do not reuse
forward delivery or activation authority for rollback. After interruption,
reconcile the durable operation and replay journals before retrying. Preserve
the legacy baseline, active/previous-known-good releases, retained evidence,
and unresolved operations until an explicit bounded retirement decision.

After a failed activation, choose by what actually happened. Rollback checks the
retained target, the database history and the running containers before it binds
or consumes recovery authority, so a refusal leaves `reconcile` available. These
behaviors require a receiver running this revision's wrapper modules.

| State | Recovery |
| --- | --- |
| Incumbent still running (its stop failed) | `reconcile` with the forward authorization; rollback is refused |
| Incumbent removed, no migration applied | `reconcile` to finish forward, or `rollback` to restore the incumbent |
| No migration applied, candidate unhealthy or absent | `rollback` |
| Migration applied, candidate running | `reconcile`; rollback to the incumbent is refused |
| Migration applied, candidate exited | No supported command; fix-forward recovery needs separate design (#2270) |
| Some of several pending migrations applied, a later one failed | Resolve the failed row, then `reconcile`; rollback is refused (below) |
| Migration state unreadable or unfinished | Rollback is refused; reconcile the database state manually first |

Still open: a recovery authorization that expires after it was bound, but before
it was consumed, cannot be replaced.

### Partly applied migration sequence

`prisma migrate deploy` commits each migration separately, so a release with
several can stop between them, with the incumbent already removed. History is
then neither the incumbent's nor the candidate's. `rollback` needs exactly the
incumbent's inventory, so it stays refused; recovery is forward only.

For the #2216 sequence, starting from 211 applied migrations:

| Failure | Applied | Rollback after resolving the failed row | `reconcile` after resolving it |
| --- | --- | --- | --- |
| `20261223005000` (normalization) | 211 | Allowed | Allowed |
| `20261223010000` (repair) | 212 | Refused | Allowed |
| `20261223020000` (roster weight) | 213 | Refused | Allowed |

`reconcile` finishes the remaining migrations only for the same authorized
operation, after its incumbent was recorded as stopped, and only when the applied
names and checksums are the complete authenticated incumbent inventory plus the
candidate's first pending migrations with no gap. The order in which older
migrations were applied does not matter. An unfinished row, or an unknown,
missing, skipped or changed migration, is refused, and signature, replay and
database identity checks are unchanged.

Keep the bot down and, with separate owner approval:

1. Find and fix the cause, then run the lingering-session check below until it
   is clear.
2. Compare the database with the failed migration's SQL and resolve only that
   row, using the candidate's own retained runtime (command below):

   | The migration's changes are | Do |
   | --- | --- |
   | All absent | `migrate resolve --rolled-back <failed migration>` |
   | All present | `migrate resolve --applied <failed migration>` |
   | Partly present, or uncertain | Stop; this procedure does not cover it |

   An unfinished row does not say which case applies. Marking an applied
   migration rolled back makes the next attempt run it again.
3. Run `reconcile` with the original operation ID, retry key and forward
   authorization. If it is interrupted again, repeat from step 1.

#### Lingering migrator and database sessions

Killing the migrator, the wrapper or the SSH session does not end the database
session. It can keep waiting on a lock and apply the migration after the lock
clears, while its row stays unfinished. Before reading the catalog or resolving
anything, on the production host:

```bash
pgrep -af 'deploy-prod\.sh|production_wrapper_immutable_runtime'
docker ps --no-trunc --filter label=com.clashcookies.migration-operation
```

Then, read-only, as the application's own database role or one with
`pg_read_all_stats` (other roles cannot see the query text):

```sql
SELECT a.pid, a.usename, a.application_name, a.client_addr, a.backend_start, a.state,
       a.wait_event_type, pg_blocking_pids(a.pid) AS blocked_by,
       EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid = a.pid AND l.locktype = 'advisory'
                AND l.objid = 72707369) AS holds_prisma_migrate_lock,
       left(a.query, 120) AS query
  FROM pg_stat_activity a
 WHERE a.datname = current_database() AND a.backend_type = 'client backend'
   AND a.pid <> pg_backend_pid()
 ORDER BY a.backend_start;
```

It is clear when both host commands list nothing, no session holds Prisma's
migration lock (72707369), none is running or waiting on the migration's SQL, and
every remaining session is a known one, such as a backup or monitoring. The
application is down at this point, so it should have none.

If a migrator session remains, do not resolve the row. `blocked_by` names what it
is waiting for. Let it finish, or, with owner approval for that exact PID, end it
with `SELECT pg_terminate_backend(<pid>)`. End the waiting migrator before its
blocker; the other order lets the migration run. Repeat the whole check, and only
then compare the catalog.

**Manual fallback, for a receiver without this change.** Older wrapper modules
refuse `reconcile` here. After steps 1 and 2, complete the remaining migrations with
`migrate deploy` from the same retained runtime, confirm that history is exactly
the candidate's, then run `reconcile`, which records it as already applied. This
bypasses the receiver's own migration step, so use it only with explicit owner
approval for the exact operation. Both Prisma commands run in the pinned image:

```bash
docker run --rm --pull=never --network <deployment network> \
  --env-file <private runtime environment file> \
  --volume <prepared root>/candidate-<identity digest>/runtime:/app:ro \
  --workdir /app --entrypoint /app/node_modules/.bin/prisma <pinned image@digest> \
  migrate <resolve --rolled-back NAME | resolve --applied NAME | deploy> --schema /app/prisma/schema.prisma
```

Limits of the evidence:

- The fallback was rehearsed on 2026-12-23 on disposable copies of production,
  for the 212 and 213 states, with stand-ins for Docker, Discord readiness and
  disk durability. It has not been run on the production host.
- The built-in recovery is covered at both boundaries by the
  `migration-interruption` job, with real Docker and PostgreSQL but synthetic
  data, a legacy incumbent and a stubbed Discord check.
- The orphaned session, the check above and both ways of resolving the row were
  reproduced on a disposable PostgreSQL 17 with synthetic data, for the roster
  weight migration only.
- It takes effect only after the receiver's wrapper modules are updated, which is
  separately authorized. Resolving the failed row always stays manual.
- Restoring the backup taken for the release remains the last resort. It loses
  later writes and has not been rehearsed for this case.

Never edit or delete `_prisma_migrations` rows, or start the incumbent by hand.
The launcher's schema preflight reduces the chance of reaching this state but does
not remove it: it cannot foresee lock or statement timeouts, disk exhaustion, a
lost connection, or a schema change after its last check.

### Recovery signature preconditions

Rollback accepts only an owner Ed25519 authorization that, at the time of use:

- verifies against the configured trust key and revision allowlist;
- has scope `activation-recovery` (forward authority is rejected);
- is within its validity window (issued at or before now, not yet expired);
- is bound to this operation ID, its retry key, the candidate, preparation
  metadata, incumbent, previous known good, rollback target, current pointer
  generation, destination, recovery kind, execution mode and migration plan.

It is used in this order. A refusal in steps 1 to 4 leaves retention state, both
replay journals and the application container as they were.

1. Signature and binding verified, read only.
2. Retained rollback target admitted.
3. Database history checked (below).
4. Container occupancy checked: nothing except this operation's candidate. For an
   unrecorded incumbent stop, the incumbent must be recorded and nothing at all
   may occupy the runtime.
5. Unrecorded incumbent stop only: the stop is recorded as observed. The
   operation stays resumable forward.
6. **Reserved** in the replay journal. The same envelope may be retried until it
   expires.
7. **Bound** to the operation. Only this envelope can continue the rollback.
8. **Consumed**, then rollback intent is recorded. The rollback path touches no
   application container before this.

Once an authorization is bound, no other envelope is recorded.

### Database history preconditions

For an operational activation, rollback requires all of the following, checked at
step 3 and again after consumption, before any container is changed:

- the database can be read, and its destination and schema identity match the
  one bound to the activation;
- no migration is unfinished (a `_prisma_migrations` row without `finished_at`
  that is not marked rolled back);
- applied history is exactly the rollback target's authenticated inventory:
  same names and checksums, nothing missing or extra. The only exceptions are
  the historical CWL and Raid checksum contracts, with their catalog evidence.

Rows marked `rolled_back_at` are not counted as applied. Anything unreadable,
unfinished or unrecognised refuses; reconcile the database manually first. Never
edit migration history to make a rollback pass.
After the existing manual deployment/reconciliation procedure is complete,
record only local bookkeeping with:

```cmd
scripts\deploy-prod.cmd --resolve-operation <operation-id> --resolution-evidence <terminal-wrapper-receipt.json>
```

The command acquires the existing local launcher lock, requires the exact
unresolved operation, an existing local evidence file, and explicit owner
acknowledgment that the canonical manual procedure is complete, the receiver
was inspected, and uncertainty is resolved. It records the evidence path,
digest, time, and acknowledgment in the existing manifest and marks it
`manual-reconciled`. The evidence and acknowledgment are not cryptographic
proof, do not create a recovery authority, and do not perform receiver action.
A fresh invocation cannot resume an existing immutable publication and refuses
the same candidate SHA after receiver mutation. Missing evidence or declined
acknowledgment leaves the operation unresolved.

## Failure outcomes and remaining prerequisites

Candidate failure means no deployment attempt. Authorization failure means no
delivery or activation. Delivery failure leaves the incumbent untouched and
requires exact retry/reconciliation. Preparation failure leaves the incumbent
untouched and requires recovery. Activation/readiness failure follows the
existing rollback/recovery contract; it is never reported as a successful
release without durable commit.

Repository tests and mandatory CI prove the orchestration and disposable
fixtures only. Live wrapper parity, current VM/database/backup facts, trust and
key custody, receiver request installation, production artifact delivery,
actual activation, restart, rollback, and final owner release approval remain
operational prerequisites. Production remains `NO-GO` until those facts are
verified separately.
