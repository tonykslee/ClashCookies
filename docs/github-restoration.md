# GitHub restoration checkpoint

**Status:** Published on isolated branch `codex/github-restoration`; PR [#2412](https://github.com/tonykslee/ClashCookies/pull/2412) is open against `dev`; not merged or deployed.
**Reconciled source:** GitLab `dev` at `fafea41c6d81978b8da65c2b55a02b9de0b56adc`.
**GitHub baseline:** `main` at `c11e3760762d9cbec48623ff619496066f6e5b86`.

## Reconciliation

- The GitLab `dev` tip descends directly from the GitHub `main` baseline and is 39 commits ahead. GitHub `main` has no commits absent from that tip. The current Phase 4A local branch is preserved separately at `8c0763b7`; its remote branch was removed during the fetch, but the local ref and commits remain intact.
- GitHub `dev` remains at `8d3f06db`, behind the reconciled source. Existing GitHub feature branches and published WIP refs were not rewritten. GitLab `dev` is retained as a recovery source.
- Tags are unchanged by this task; latest listed release tag is `v3.0.0`.
- The GitHub CI and Runtime Artifact Round Trip workflows remain in the reconciled tree. The final common GitHub `main` push at `c11e3760` passed both workflows. [CI run](https://github.com/tonykslee/ClashCookies/actions/runs/49096275662) · [artifact run](https://github.com/tonykslee/ClashCookies/actions/runs/49096275641).
- The manual GitHub production dispatch also succeeded at `c11e3760` on Dec 13. [Deployment run](https://github.com/tonykslee/ClashCookies/actions/runs/49104845883).

## Workflow decision

Keep the existing GitHub `CI`, `Runtime Artifact Round Trip`, and `Deploy Production` workflows as the restoration baseline. They already provide hosted validation, artifact verification, and an owner-dispatched production path; no GitLab runner or production-host build is required. Keep local checks targeted and keep the broad checks on GitHub Actions.

Retain the application and provider-independent work accumulated since the common commit, including runtime shutdown/readiness and reminder reliability changes, CI selection logic, deployment lifecycle corrections, and regression coverage. Keep `.gitlab-ci.yml` and its diagnostics available on GitLab during recovery; do not trigger or port its pipelines as part of cutover.

Discard no application safeguards on this branch. Do not transplant GitLab runner topology, custom runner provisioning, segmented lifecycle DAG, or its runner-specific cache/artifact mechanics into GitHub. Existing GitHub checks already cover the mainline use case. Review extra lifecycle checks only if GitHub CI evidence identifies a concrete uncovered release risk.

The publication helper now detects GitHub from the `origin` push URL by default while preserving GitLab URL detection. This removes the per-clone provider override that would otherwise block the restored workflow.

## Blockers and release path

- The GitHub repository variable `AUTO_DEPLOY_ENABLED` is `true`. The automatic deployment workflow references `SSH_KNOWN_HOSTS`, `DEPLOY_ROUTINE_PRIVATE_KEY`, `DEPLOY_ROUTINE_KEY_ID`, and `DEPLOY_RECEIVER_CONFIG`; these secrets are present by name in the `production-deploy` environment. Secret values and production receiver readiness were not inspected.
- The automatic workflow has not yet been observed deploying: the only mainline run at the baseline SHA was skipped. The proven manual dispatch uses the deployment environment's SSH secrets and succeeded at the same SHA. Confirm which workflow is intended for the next release and verify the automatic path's readiness before allowing a main merge to trigger it.
- Both `dev` and `main` rulesets are active. They require a PR, prohibit non-fast-forward updates, and require the GitHub Actions `checks`, `Real Docker lifecycle`, and `Retrieve and validate runtime artifact` contexts. They do not require a reviewer count; owner review and merge approval remain governed by the existing workflow.
- `gh` is authenticated as `tonykslee` with `repo` and `workflow` scopes. The feature branch was pushed and PR #2412 opened; no protected branch merge was attempted.

Minimum next release path: review PR #2412's exact diff and require passing GitHub CI and artifact validation on the head; merge to `dev`; prepare a `dev` to `main` promotion PR and run its checks; obtain owner approval to merge to `main`; verify the enabled automatic workflow's exact-head result and production health evidence. If that path is not ready, do not merge `main` until the owner selects a verified safe release route.

## Cutover steps

1. Keep GitLab fetchable as a recovery source. Do not delete its server refs or change its runner configuration until a GitHub production release is verified.
2. Completed: pushed `codex/github-restoration` to GitHub and opened PR #2412 against `dev`. This did not trigger GitLab CI because GitLab rules accept only protected branch events and merge requests.
3. Review and merge only after GitHub head checks pass. Do not merge this restoration branch directly into `main`.
4. After GitHub `dev` is validated, migrate each clone individually: inventory its local and unpublished commits; retain GitLab as a fetch-only `gitlab` remote; set GitHub as `origin`; fetch GitHub `dev`; then update branch upstreams only when commit ancestry is confirmed. Preserve local branches and worktrees; do not reset or force-push them.
5. Require exact-head GitHub validation for the `dev` integration and promotion PR. Before `main` merge, verify the enabled automatic deployment path and its exact-head result handling.
6. Treat the approved `main` merge as release authorization. Activate through the configured GitHub workflow, then verify production behavior. Keep GitLab intact until this evidence is recorded.
