# Automatic migration release contract (#2373)

**Status:** implementation contract, approved by the owner on 2026-12-26. An approved merge to protected `main` is the ordinary release authorization, including reviewed migrations. No second release confirmation is required. The existing release readiness, backup, receiver, recovery and health gates remain mandatory.

## Product contract

An exact, owner-approved `dev` → `main` promotion may release ordinary reviewed application migrations through the automatic Linux path. The workflow must use the exact `main` push SHA, successful exact-main required CI, the authenticated production artifact, receiver parity, and current release lineage. No arbitrary SHA, manual dispatch, PR build, stale/superseded run, replay, or duplicate candidate can become an automatic release.

For a migration-bearing candidate, the automatic path may activate only after the exact candidate has passed migration inventory and schema admission, immutable preparation, and receiver binding. It then starts the one existing fixed backup unit once, without holding the deployment's exclusive lock. The shared backup lock serializes the backup with deployment work. The new protected backup receipt must be fresh, distinct from any previous receipt, and match the receiver-observed database identity, exact backup ID, byte count, SHA-256, and protected daily object. The exact migration inventory, schema digests, database identity, and verified backup receipt identity/digest are bound into the signed activation context. Any mismatch, missing/ambiguous receipt, unsupported migration evidence, or unsafe recovery state blocks activation.

Ordinary reviewed migrations inherit the standing staging waiver granted by the approved main merge. A conservative SQL evidence scan blocks new migrations containing destructive or data-rewriting statements (including DROP, TRUNCATE, DELETE, UPDATE, RENAME, type replacement, or CASCADE). Destructive or unreviewed migration evidence, an unsafe/unknown receiver binding, incomplete recovery, changed trust or custody, or failure to prove rollback limits blocks pending an explicit exceptional decision. Existing recovery/kill-switch procedures remain available. This change must not start the backup timer, enable auto deploy, alter production receiver files/config/keys, or invoke production actions.

## Observable acceptance criteria

1. An eligible automatic main release with a reviewed migration can pass the existing CI and artifact gates, verify the exact receiver migration binding, run one fixed backup, verify its fresh protected receipt and database identity, sign the exact evidence, activate once, and report terminal healthy provenance.
2. Wrong candidate/main SHA, code-only behavior, missing/wrong/stale backup receipt, mismatched database identity, changed signed binding, duplicate/replayed candidate, unknown/destructive migration evidence, incomplete recovery, concurrent release/backup, failed migration, and failed terminal health all fail closed before any unauthorized activation. Post-mutation ambiguity is retained for reconciliation and never replayed.
3. Existing admission, headroom, singleton, locking, receiver parity, replay, preparation, compatibility, backup, terminal health/provenance, rollback, and actionable notification checks remain in force.
4. The promotion flag reports routine automatic eligibility accurately: a migration is not labelled `manual-release-required` merely because it is a migration; unsafe/indeterminate evidence still receives a clear blocking explanation. Automatic refusal remains authoritative.
5. Docs and operator runbooks distinguish this code contract from actual production enablement and receiver installation. `AUTO_DEPLOY_ENABLED` remains unchanged/off for this implementation.

## Implementation slices

1. **Authorize the exact release and readiness sequence.** Remove contradictory pre-lock migration refusal, retain exact main/CI/artifact/lineage checks, and gate ordinary migration activation on one successful fixed-unit backup with exact protected-object and database identity evidence.
2. **Bind migration and backup evidence at the receiver.** Extend the signed activation context and durable operation evidence with the exact candidate/incumbent migration and schema inventory plus fresh backup receipt identifiers/digest/database identity. The receiver accepts routine-key migration activation only when the signed request's evidence exactly matches its independently observed migration plan. Preserve owner-key manual recovery and existing replay/lock/rollback safeguards.
3. **Correct promotion messaging and documentation.** Align migration PR routing, deployment and backup runbooks with the approved automatic path; retain clear exception and recovery instructions and keep the disabled-by-default rollout state explicit.
4. **Exercise the real disposable path.** Use the existing isolated Linux/receiver lifecycle harness and synthetic keys/backup evidence to prove one successful migration release and negative controls for candidate, binding, backup, identity, replay/duplicate, concurrency, code-only, incomplete migration, and health failures. No production credentials or state.

## Out of scope and stop conditions

- No production deployment, backup run, timer change, feature flag enablement, main merge, or real receiver/config/key mutation.
- No migration runner generalization, arbitrary systemctl access, owner-key relocation, broad SSH authority, automatic rollback implementation, new backup service, or relaxed recovery behavior.
- Stop and retain the fail-closed behavior if implementing the exact signed evidence requires a trust/custody change beyond the explicitly scoped routine-main authorization; report the specific needed change for exceptional owner review.

## Source evidence

- Owner authorization and implementation direction: ChatGPT room messages `Sentinel_f1152a440dac8191ac831448801a37e9` and `Sentinel_b03e70f1bbe481918edc3b928e002e21` (2026-12-26).
- Existing automatic path: `.github/workflows/auto-deploy-prod.yml`, `scripts/deploy_prod.py`, `scripts/durable_activation_transaction.py`, `scripts/production_wrapper_immutable_runtime.py`, and `ops/backup/README.md`.
- Related tracker contracts: #2373 (parent), #2151 (backup provenance/recovery), #2259 (resource admission), #2270 (activation recovery), and #2710 (migration PR flag).
