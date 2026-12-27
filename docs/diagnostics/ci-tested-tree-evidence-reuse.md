# Accepted decision: reuse exact PR validation on a dev push

**Scope:** focused first slice under [#2217](https://github.com/tonykslee/ClashCookies/issues/2217). This is separate from the active batch [#2629](https://github.com/tonykslee/ClashCookies/pull/2629) and the workflow-guard branch.

## Accepted specification

Keep every required pre-merge PR check, including the real integration/runtime checks. A post-merge `dev` push may skip only the repeated Standard CI application steps when a completed successful PR run for the exact merged PR proves all of the following:

- GitHub run, PR, repository, actor, branch, base, head revision, workflow path, run attempt, job and step metadata identify trusted same-repository `tonykslee` validation of a `feature/*` PR into `dev`.
- The PR run recorded, in the marker step name, the PR number and the two parents and tree of the test-merge commit it actually checked out. They must equal the merged PR and the resulting `dev` merge commit's own parents (base, then head) and tree.
- Exactly one `ci.yml` pull-request run exists for the PR head SHA. Its repository, head repository, actors and branch match, and every job carries its run ID, attempt and head SHA. A head SHA alone admits nothing.
- The immutable tested commit tree is identical to the resulting `dev` tree. The PR head commit and merge commit remain distinct identities; no artifact or SHA-bound release evidence crosses that boundary.
- The exact validation input fingerprint matches: cumulative `main` base SHA, tested tree, changed Git paths/statuses, and actual integration profile. PR and push classifiers use the same cumulative `main` range. Missing main context produces no reusable proof.
- The recorded PR marker includes `unit_tests=full`. An ordinary feature PR may run an affected Vitest selection for its own feedback, but its `unit_tests=affected` marker cannot satisfy dev push admission, main promotion reuse or release evidence. All non-Vitest required steps remain independently checked.
- The recorded Standard CI job, application validation steps, PostgreSQL selection and selected database scenario all succeeded in the exact completed attempt. Full profile requires the PostgreSQL scenario. Missing, skipped, failed, duplicated, stale, ambiguous, malformed, forked, wrong-base, wrong-attempt, or mismatched evidence falls back to the existing full dev-push Standard CI.

Only the repeated Standard CI setup, lint, tests, PostgreSQL scenarios and build are eligible for reuse. Keep the required PR checks, `Real Docker lifecycle` dev-push job, `Runtime Artifact Round Trip`, artifact build/attestation/publication, main validation, release-candidate identity, deployment/receiver gates and prior-failure handling. No branch-protection, main-deployment or live-configuration changes are part of this slice.

## Correction: empty PR association after merge (2026-12-23)

The first version found the PR run through `run.pull_requests`. That field is a live view which GitHub leaves empty once the PR merges, so every canonical merge fell back to full CI with `exact tested-tree PR workflow run is missing or ambiguous`, including merges whose tree and fingerprint matched (PR [#2643](https://github.com/tonykslee/ClashCookies/pull/2643): run 51304131124, dev push 51308764772). `tests/fixtures/ci-tested-tree-pr2643.json` holds those responses.

Runs are now found by head SHA and identified by the checkout they recorded. A non-empty `pull_requests` must still name only the merged PR. Runs from before this change recorded no checkout and are not reused.

The marker is written by the workflow in the tested tree. It is trusted on the same basis as the step results: trusted author and actors, and a tree identical to the one now on `dev`.

Standard CI routes a `dev` PR from its exact base-to-tested-merge diff. A
recognized static website-only PR runs its dedicated preview, model, and
focused local headless-browser checks and does not record a tested-tree marker,
even when a cumulative `main..head` fingerprint is available. The browser
check exercises homepage tabs and changelog rendering with a local API fixture,
plus Weight Lab import, estimate, local art and responsive controls. It blocks
external browser requests. Auth markup/scripts and public config scripts stay
outside the static allowlist; account CSS alone is eligible. Its dev push still
classifies the full cumulative range and runs the required Standard CI gates.
Mixed, renamed, deleted, unknown, or structurally uncertain PR inputs keep the
full route.

## Main push reuse (2026-12-24)

Approved by the owner on 2026-12-24, including the release-admission change and one receiver reinstall. A `main` push skips `Lint`, `Test` and `Build` only when all of these hold; otherwise it runs full CI:

- The push is a two-parent merge whose first parent is the previous `main` and whose tree equals the tree of the second parent (the `dev` head). The push actor is `tonykslee`.
- The promotion changes no validation policy file (`POLICY_PATHS` in the admission script: both CI scripts, the workflow, the PostgreSQL and test selection scripts and the Vitest configs).
- Exactly one `ci.yml` `dev` push run exists for the `dev` head: first attempt, completed, successful, trusted repository and actors, updated within 7 days.
- Its two jobs succeeded for that run and revision, including the Docker lifecycle tests.
- Either that run executed setup, lint, tests, PostgreSQL selection and build successfully, or it skipped all of them with a successful admission step and the exact merged PR run is admitted again under the inputs recomputed against the previous `main`.

Coverage is not reduced: when the earlier evidence did not run the PostgreSQL scenarios, or ran the `ordinary-smoke` profile without the readiness suite, the `main` run executes them itself. The `Real Docker lifecycle` job always runs.

Release admission accepts the skipped steps only together with a successful `Reuse exact dev tree validation` step and the successful admission, checkout and classification steps; the retained candidate context records them as skipped. Mixed or unmarked skipped results are refused. Like every other step result, the marker is trusted because it comes from the workflow in the exact approved `main` tree.

## Design choice

Two designs were compared. Reusing a generated cross-run evidence artifact would add a user-controlled payload and tempt reuse across different commit identities; it is rejected. The selected design queries GitHub’s immutable PR/workflow/job/step metadata and compares the tested commit’s Git tree and classifier-produced input fingerprint. It has one owner for the decision, needs no evidence artifact or persistent service, and returns false on ambiguity. The step-name fingerprint is only an index into GitHub’s successful step metadata; it cannot make failed test steps pass.

Runtime Artifact Round Trip remains separate. Its signed, attested release identity is SHA/event-bound and is never inferred from tree equality.

## Retrospective

The duplicate cost comes from treating the reviewed PR result and its immediately following `dev` push as unrelated runs. A reusable input fingerprint plus provider-step admission covers that repeated path with a deterministic fallback. The focused classifier and admission tests guard the recurrence; no additional steering rule or persistent evidence service is needed.

## Regression matrix

| Scenario | Expected result |
| --- | --- |
| Identical tree, same cumulative inputs, exact successful full profile | Reuse eligible |
| Different tested/resulting tree | Full fallback |
| Missing, partial, skipped, or failed required check/step | Full fallback |
| Wrong base, PR association, event, branch, source revision, or run attempt | Full fallback |
| PR success for another revision or tree | Full fallback |
| Affected-unit-test PR marker offered as full-tree dev/promotion/main/release evidence | Full fallback |
| Static website-only PR result offered as full-tree dev/promotion/main/release evidence | Full fallback |
| Full profile without successful PostgreSQL scenarios | Full fallback |
| Fork, untrusted repository/actor, malformed or ambiguous metadata | Full fallback |
| Docs-only PR, unknown input, missing/stale/superseded evidence | Full fallback |
| Existing named release Standard CI guards | Historical check-name variants and #2429 failure dispositions stay unchanged; current dev-tip CI must match the exact legacy full-workflow blob or the separately pinned tested-tree reuse workflow and attempt shape |

Local fixtures exercise these admission cases and the real classifier/CI workflow entry points. A hosted rehearsal is still required to establish the live GitHub API payload shape and timing; until then, any lookup incompatibility causes full validation. No timing reduction is claimed before that rehearsal. Remaining repeated cost includes the post-merge Docker lifecycle and Runtime Artifact Round Trip (including its artifact work).

The production release gate admits the exact legacy full-validation CI workflow or the exact reviewed tested-tree reuse workflow. For reuse, it also pins the classifier and admission helper by Git blob. It then reads the exact dev-tip run attempt and requires either every core step to succeed (full fallback) or all to be skipped with the exact evidence-admission step successful; it also requires the independent Docker lifecycle job and its wrapper step to succeed. Any other current CI workflow shape is refused. The existing #2429 failure-resolution mapping and historical check-name variants remain unchanged, so skipped steps cannot resolve an earlier failure. The exact pins are in `scripts/deploy_prod.py` and must be deliberately reviewed with any later workflow change.
