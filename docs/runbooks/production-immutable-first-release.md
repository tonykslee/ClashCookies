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

## 1. Pre-release operational verification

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

## 2. Wrapper and adapter parity

Compare the reviewed repository files with the separately installed artifacts:

```bash
sha256sum ops/deploy/deploy-prod.sh scripts/production_wrapper_immutable_runtime.py
sha256sum ~/deploy-prod.sh ~/.local/lib/clashcookies/production_wrapper_immutable_runtime.py
```

The installed `~/deploy-prod.sh` must preserve the inherited FB-027 lock and
the explicit `CC_IMMUTABLE_RUNTIME_MODE` boundary. The installed adapter must
be an absolute, non-symlink regular file at the receiver-owned path used by
the workflow. Do not install or modify these files as part of this repository
task.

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

Review the canonical identity and verification context. Prepare and sign the
separate Ed25519 delivery authorization with the existing
`--prepare-authorization` and `--assemble-authorization` command paths in
`runtime_artifact_provenance.py`. Keep the private key local; never put it,
the signed envelope, or a credential in workflow inputs or logs.

## 5. Trusted delivery and immutable preparation

Use the existing `trusted_ssh_artifact_delivery.py` sender API with the exact
service ZIP, identity, attestation, verification context, delivery envelope,
known-hosts file, and receiver authorization policy. The receiver must retain
the original bytes and all evidence under the exact candidate identity; it must
reserve delivery replay authority without consuming activation authority.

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

## 6. Exact activation authorization and explicit invocation

Create a receiver-owned request directory containing canonical `request.json`
and the separately signed `activation-authorization.json`. The request binds
the approved main SHA, producer run and attempt, candidate identity, both
artifact digests, preparation metadata digest, delivery and activation record
digests, operation ID, retry identity, incumbent pointer generation, and all
receiver-owned runtime roots. The request ID is the only request-specific value
accepted by the public workflow, and it must match `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`.

Start `Deploy Production` manually from `main` with `request_id` and
`approved_main_sha`. The workflow supplies no path, command, private key,
credential, authorization file, or signed material. The adapter derives the
request and authorization paths from the receiver-owned request root, rejects
conflicting public/request/retained values, acquires the existing deployment
lock, and invokes:

```bash
CC_IMMUTABLE_RUNTIME_MODE=activate \
CC_IMMUTABLE_RUNTIME_REQUEST_ID=<request-id> \
CC_IMMUTABLE_RUNTIME_APPROVED_MAIN_SHA=<approved-main-sha> \
~/deploy-prod.sh
```

The immutable wrapper then consumes only the exact retained, prepared,
independently authorized candidate. It never selects latest-by-name, mints
authority, compiles from checkout, or falls back to the legacy activation path.

## 7. Health verification and durable activation commit

The existing lifecycle performs incumbent stop, candidate start, readiness and
singleton checks, then commits the exact pointer generation and activation
history through `durable_activation_transaction.py`. A failed health gate must
leave a known incumbent or enter the durable recovery boundary. A successful
process exit alone is not a successful activation; inspect the durable result,
health evidence, pointer generation, and retained candidate identity.

## 8. Restart, rollback, and interruption recovery

Use the existing wrapper modes only with the same durable operation binding:
`restart` reuses the committed operation, while `rollback` and recovery
reconciliation require a separately signed recovery authorization. Do not reuse
forward delivery or activation authority for rollback. After interruption,
reconcile the durable operation and replay journals before retrying. Preserve
the legacy baseline, active/previous-known-good releases, retained evidence,
and unresolved operations until an explicit bounded retirement decision.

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
