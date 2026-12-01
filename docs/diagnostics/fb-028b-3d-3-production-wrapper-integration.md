# FB-028B-3d-3 — Production Wrapper Integration

Status: historical wrapper milestone; the final FB-028 workflow cutover now supplies the separate main-only activation dispatch. Production remains `NO-GO` pending live parity and release gates.

## Boundary

`ops/deploy/deploy-prod.sh` enters the immutable lifecycle only when the receiver explicitly supplies `CC_IMMUTABLE_RUNTIME_MODE` with one of `prepare`, `activate`, `restart`, `rollback`, `reconcile`, or `reconcile-rollback`, plus `CC_IMMUTABLE_RUNTIME_ADAPTER` naming an absolute, existing, non-symlink adapter in the separately approved installed-wrapper layout. The adapter path is never inferred from `~/deploy-prod.sh` or the mutable application checkout. The main-push candidate workflow does not set that mode; only the separate main-only dispatch does, after the receiver-owned request loader binds exact candidate, preparation, authorization, operation, retry, and incumbent evidence. Missing, conflicting, or stale identity, preparation, authorization, trust, replay, operation, or runtime evidence fails closed.

The adapter delegates to the existing retention, provenance, preparation, transaction, and lifecycle owners. It does not select the latest artifact, mint authorization, create another pointer/state machine, or install a live wrapper. Activation and rollback consume exact replay reservations under the existing deployment → retention → replay-journal ordering. Restart uses the committed operation binding and does not require fresh forward authorization; rollback requires separately authenticated recovery authorization.

## Runtime safety

The wrapper hands the canonical FB-027 lock descriptor to the adapter. Immutable lifecycle code adopts that descriptor rather than recursively opening the non-reentrant lock. Immutable execution uses prepared retained material, external runtime configuration, and application readiness; it does not compile from checkout, install dependencies, run Prisma generation, or execute migrations. A candidate whose Prisma schema or migration inventory differs from the preserved incumbent is rejected pending the migration policy owned by 3e.

Singleton discovery requires application identity/ownership evidence. Same-name, same-port, owned, or otherwise application-identified occupants remain fail-closed, while unrelated restart-enabled database and observability containers are ignored and left untouched.

## Validation boundary

The existing real Linux lifecycle fixture now invokes the version-controlled wrapper entry point for exact activation, committed restart, subsequent activation, and separately authorized rollback. Windows validation covers the targeted Python regressions, preparation/transaction/lifecycle unit tests, Python compilation, shell syntax, and diff hygiene; Docker/flock Linux execution remains authoritative in the mandatory Runtime Artifact Round Trip workflow.
