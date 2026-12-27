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

## Promotion PR reuse extension

The sole producer for a `dev` → `main` promotion PR is one successful,
first-attempt `push` run on `dev`. It must have completed every public
lifecycle scenario itself. A development push whose matrix was skipped because
it reused PR evidence is not recursively admissible; promotion falls back to
the full matrix. The consumer still builds, attests and validates its own
candidate-shaped development artifact and executes all non-lifecycle jobs.
Main push lifecycle, candidate provenance, receiver backup, authorization and
activation gates are unchanged.

The consumer must be a trusted same-repository `pull_request` with base `main`,
head `dev`, a trusted PR author and producer/triggering actor, stable repository and owner IDs, exact
base/head revisions, and a test-merge tree reconstructed from those immutable
parents. That tree must equal the dev head tree and the producer's explicitly
recorded tested tree. The producer run must match the current validation base,
workflow blob, cumulative full integration profile, fingerprint and matrix
version, and remain within the existing seven-day freshness bound. Every
required non-lifecycle job and all nine lifecycle jobs and required steps must
have succeeded in the same un-replayed producer run. Missing, extra, skipped,
ambiguous, canceled, partial, stale, or unknown evidence means full promotion
matrix.

GitHub's `pull_request` event contract defines `GITHUB_SHA` as the last merge
commit of the PR merge branch. The workflow therefore records the actual
`GITHUB_SHA`, tested tree and source parents in a successful named step. The
REST job `head_sha` field is not used as the tested-merge identity. The producer's exact marker and commit graph
must reconstruct to the claimed tree.

| Promotion producer/consumer case | Expected result |
| --- | --- |
| Exact full successful dev push with all nine lifecycle jobs and steps; exact dev→main merge tree, same workflow/profile/base/fingerprint, trusted identities | Reuse public lifecycle matrix only |
| Dev push skipped any lifecycle job by reusing PR evidence | Full promotion matrix |
| Wrong repo/owner ID, actor, event/ref, source branch, workflow path/blob, validation base, or profile | Full promotion matrix |
| Wrong/ambiguous tested SHA, tree, ancestry, test-merge reconstruction, or marker | Full promotion matrix |
| Canceled/failed/partial/duplicate/replayed/stale run or missing required job/step | Full promotion matrix |
| Main push offers development evidence | No reuse; production lifecycle and release gates remain independent |

`runtime_artifact_profile.py` keeps main-target PR artifact validation enabled
even when Standard CI classifies a promotion as `promotion-pr` and skips its
own suite. It emits promotion lookup inputs only after checking the exact
main/dev merge parents, identical test-merge and dev-head trees, same-repository
refs, and an unchanged `origin/main`. It recomputes the cumulative fingerprint
with `ci_validation.dev_validation_inputs`; an unavailable or ordinary-smoke
profile leaves evidence inputs absent and the full runtime matrix runs.

When Standard CI reports the exact `static-website-pr` plus a recognized
`staticSiteProfile` (`legal-pages`, `weights`, or both), runtime PR validation
is normalized to artifact build, attestation, and ordinary smoke. It discards
the cumulative lifecycle fingerprint because those PR checks did not run the
full lifecycle. Unknown or inconsistent static metadata runs the full runtime
matrix. This supports the static classifier introduced by #2822 while keeping
the pre-#2822 legal-pages path intact.
