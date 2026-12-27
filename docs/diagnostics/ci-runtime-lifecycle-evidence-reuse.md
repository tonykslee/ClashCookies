# Runtime lifecycle evidence reuse after dev merges

## Design

For a `dev` push that merges a same-repository `feature/*` pull request, admit
only the `Public lifecycle integration` matrix from that exact PR's successful
`Runtime Artifact Round Trip` run when the PR test tree equals the resulting
`dev` tree. The lookup is read-only GitHub Actions run/job/step metadata. It
does not download or reuse a development artifact, attestation, release
candidate, or production evidence.

Admission requires an unambiguous, completed first-attempt successful run for
the merged PR, from this repository, a trusted actor, `feature/*` into `dev`,
using the expected workflow path and workflow file blob. Its tested merge
commit must have the exact merged PR as its second parent, and its tree must
equal the resulting `dev` tree. Its complete expected development lifecycle
matrix/profile and all required jobs must have succeeded. The consumer must be
the corresponding trusted `dev` push, with the exact merge parents and runtime
validation fingerprint (cumulative base, tested tree, changed paths/statuses,
and integration profile). The producer run must be fresh (within seven days)
and have no replayed attempt. Unknown or incomplete metadata denies reuse and
runs the existing matrix.

The `dev` push still builds, attests, publishes and validates its own
development validation artifact, and runs all non-lifecycle checks. Main
promotion still performs its independent production-candidate build,
attestation, release gates, and main lifecycle scenario. Development evidence
cannot qualify a production candidate or satisfy receiver, migration, backup,
authorization, or activation gates. This changes no branch protection,
standard CI, static-site classification, deployment, or production
configuration.

## Regression matrix

| Evidence/input | Expected result |
| --- | --- |
| Exact merged PR and identical dev tree, trusted successful first attempt, current workflow blob, full expected lifecycle matrix and matching profile/inputs | Reuse only the public lifecycle matrix |
| Wrong repository, fork, actor, ref, event, workflow path/blob, or PR base | Run full lifecycle matrix |
| Wrong producer head SHA, tested tree, dev merge head, parents, or ancestry | Run full lifecycle matrix |
| Wrong attempt; rerun, canceled, failed, partial, skipped, duplicate, ambiguous, or stale evidence | Run full lifecycle matrix |
| Missing/extra matrix scenario, profile mismatch, or lifecycle input fingerprint mismatch | Run full lifecycle matrix |
| Missing API fields, malformed JSON, unavailable API, or unknown state | Run full lifecycle matrix |
| Valid development evidence offered for artifact/provenance/main production eligibility | Deny; independent production gates remain required |
| Identical valid evidence and exact promotion tree | No development artifact or attestation is copied; only lifecycle job admission is reused |

The workflow-level regression seam is the promotion job condition plus the
admission helper's result. Existing runtime artifact and release verifiers
remain separate authority boundaries.
