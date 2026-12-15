# ClashCookies — CI/CD and development recovery plan

**Status:** Proposed consolidated engineering plan for owner review; not authorization to merge, install, deploy, change production, or modify other active branches.  
**Date:** 2026-12-14  
**Canonical repository:** https://gitlab.com/tilo4/ClashCookies  
**Intended location:** `docs/ci-cd-plan.md` (temporary implementation roadmap; link from canonical workflow/deployment docs; archive once completed).  
**Evidence limitation:** Current GitLab `dev` HEAD, canonical instructions, current checkout contents, MR state and live VPS configuration could not be retrieved independently. Claude's reported local audit is evidence to reconcile at a pinned revision, not independently verified production truth. The full subsequent workflow audit was not supplied; its findings are available through the user's pasted ChatGPT review. Before implementation, load the actual canonical instructions from GitLab and record the base SHA. Never claim that this document supersedes an unreviewed architecture contract.

## 1. Purpose and decisions

Restore safe, low-friction development first; restore CI and runtime confidence second; restore automatic deployment third. Keep existing working infrastructure and minimize new moving parts. Do not spend more than $20/month on AI or $10/month on the 8 GB RAM / 75 GB OVH VPS. No additional paid infrastructure or services without owner approval.

### Owner decisions already made

- GitLab is now the canonical Git host; portability back to GitHub is required, not an active second publishing destination.
- Feature branches target `dev`; promotion to `main` is the owner's production release approval. Once release automation is commissioned, passing release checks trigger deployment without another manual button.
- Never run two complete production Dusk instances concurrently. Accept a measured singleton restart gap rather than risking RAM pressure or duplicate Discord side effects.
- Retain at least three independent development slots and existing T1/T2/T3 identity.

### Recommended decisions for approval

- Keep the three existing clones: T1 `C:\Projects\ClashCookies`, T2 `C:\Projects\ClashCookies2`, T3 `C:\Projects\ClashCookies3`. Do not migrate to linked worktrees now; make scripts compatible without changing the topology. Standardize on GitLab `origin`; legacy GitHub remote is optional, explicitly non-pushable and never used by automation.
- Adapt the existing immutable release lifecycle (reported `scripts/deploy_prod.py`, `scripts/immutable_runtime_lifecycle.py` and related scripts) rather than install Claude's proposed shell release engine or ChatGPT's split architecture. Confirm implementation and deployed path before changing either. One long-term provider-neutral engine, thin provider adapters; no disposable parallel release system merely because the Git host changed.
- CI first, CD separately; no production builds, broad runner privileges, or production credentials in test/build jobs. Preserve existing PostgreSQL, Caddy, VictoriaLogs, Grafana, independent watchdog, backup system and state ownership model, subject to actual inventory.
- Git is the technical source of truth; Notion is an indexed knowledge/operational view, not a competing source of executable truth or authorization. Defer automated Notion synchronization until the recovery work is stable.

## 2. Current situation and evidence

| Item | Evidence and confidence | Action |
|---|---|---|
| Local commit hook blocked after GitLab migration | User experienced failed `origin/dev` fetch and `--no-verify` workaround | Fix automation and preserve guards; no routine bypass |
| Runtime hardening MR !1 | User reports `fix/runtime-hardening` -> `dev` at `9ab7ab3d`; verify latest target/head | Preserve; review after workflow and validation restore |
| Compute amplification | Prior review reports Claude estimated 21,000 runner-minutes in 19 days, ~89 aggregate job-minutes/full cycle, 116/128 merges selecting 16 jobs | Reconstruct source counts/assumptions before setting baseline; suspension cause unknown |
| Existing release engine | Claude reports journal, successful-release pointers, stale-run refusal, migration checker; immutable path reportedly uses `--restart no` and manual recovery | Verify exact code, tests and live release path; extend rather than duplicate |
| False-green `/healthz` | Claude reports reproduction against discord.js 14.25.1 fatal shard-close handler | Validate MR regression test and watchdog contract before CD |
| Lost reminders / shutdown | Claude reports SENT recorded before send, no comprehensive signal handler, existing recoverable lease/reconciliation paths | Review MR behavior and tests; distinguish ambiguous external outcomes from definite failures |
| Backup monitor / log access | GitHub-dependent scheduled monitoring and GitHub OAuth access reported at risk | Owner-authorized read-only check promptly, separate from code work; do not infer backups stopped |
| GitLab CI absent | Reported in prior workflow review, not independently checked | Verify before adding adapter; avoid accidental deploy triggers |

Direct bundle inspection: `clashcookies-pipeline(1).zip` contains manual `release` job, default-branch comparison in `ci.sh`, persistent mutable dependency caches, and pre-migration overwrite of previous release tag/SHA in `deploy.sh`. It also introduces a separate deployment implementation and a migration heuristic. Claude's later audit reports reproducing multiple faults. The original ChatGPT README/architecture explicitly assumes nonexistent/unverified split entrypoints and uses npm-oriented templates. **Neither bundle is an implementation baseline.** Their tests and ideas may be mined selectively. Do not install either bundle wholesale.

## 3. Execution sequence and gates

Only the owner authorizes a phase to implement; each phase has one accountable implementation session and a scoped MR, unless an existing MR already owns the work. No agent merges or touches VPS without explicit authorization. Do not make multiple agents implement overlapping scripts.

| Phase | Work | Exit gate |
|---|---|---|
| 0 (parallel operational check, owner approval) | Confirm bot/backup freshness, independent alerts, authorized logs access, running release and rollback path | Evidence recorded; emergency issue escalated separately |
| 1 (T1, now) | Development workflow recovery, shared instructions, local verification/publishing automation | Normal guarded commit/push/MR works on actual migration branch; T1/T2/T3 work preserved; owner reviews and merges to `dev` |
| 2 (next) | CI-only GitLab adapter and compute reduction; release jobs disabled/absent | Reliable MR and integration validation; protected branches and required checks verified; measured cost; no VPS access |
| 3 (existing MR !1) | Rebase/integrate safely, review runtime hardening and tests using Phase 2 validation | Actual false-green, shutdown and reminder behavior verified; owner reviews and merges to `dev` |
| 4 | Adapt existing immutable release engine and GitLab packaging/release adapter; rehearse offline | Real artifact builds, schema safety, failure recovery, security and rollback verified; no live cutover yet |
| 5 (separate owner authorization) | Read-only VPS baseline and controlled commissioning of automatic CD | Known-good state imported, independent backup/watchdog confirmed, owner approves first release via main; monitor real downtime/resource data |
| 6 | Operational tuning, bounded Notion indexing/sync, documentation cleanup | Measurements stable; close roadmap items; no new runtime dependencies |

Phase 3 is not contingent on completing the entire CD redesign. If live evidence indicates serious current data loss or false-green outage risk, owner may authorize a narrowly scoped emergency release using a verified existing safe path rather than wait for Phase 4; no unverified workaround, direct protected-branch push, or ad hoc production mutation. Non-infrastructure feature work can resume after Phase 1 when adequate local checks and integration controls exist; ordinary production releases wait for safe CD. Do not start feature work that conflicts with the recovery MRs.

## 4. Phase 1 — reliable local workflow

Reuse actual entrypoints (`scripts/start-feature.sh`, `scripts/commit-feature.sh`, hooks, `scripts/codex-task.sh`, context loader and supporting scripts); audit all callers before retirement. Keep a small provider adapter only for repository/MR APIs and URL formatting. Keep Git operations provider-neutral (`origin`, `dev`, `main`). Tracked `CLAUDE.md` should point to `AGENTS.md` and canonical docs without copying the instruction corpus. Update stale GitHub bootstrap references to GitLab, including project instructions used by ChatGPT; load pinned canonical instructions once per task and reload only when relevant changes occur.

- Inventory all clones, branches, worktrees, stashes, upstreams, unpublished commits, untracked and dirty files; backup locally including uncommitted contents (Git bundles alone do not capture them). Redact secret values. Coordinate with active sessions, migrate T1 first then T2/T3, preserve WIP branches and T3's unpublished runbook locally, do not publish or delete historical work. Repoint `origin` and tracking refs deliberately; never push to the suspended GitHub remote. Preserve MR !1.
- Begin: verified fetch of required `origin/dev` ref, then create feature branch at that exact SHA in an idle slot; protect `dev`/`main` from direct commits/pushes. Resume an existing task without forcing clean state or overwriting work. No unnecessary full fetch, and no repeated context loading on every command.
- Iterate: local commits allowed on an authorized feature branch even if `dev` advances. Cheap local guards remain; heavy validation is not a mandatory synchronous per-commit hook. Record base/validation inputs and isolate metadata per checkout/worktree (`git rev-parse --git-path`, not hardcoded `.git/...` files).
- Publish: fetch current target once, verify freshness and ancestry, synchronize safely (merge target or non-destructive rebase only when permitted; no automatic conflict resolution or unapproved force-push), rerun affected validation after integration changes; if upstream unavailable, retain local commits, fail publication clearly and retry later. Avoid repeated redundant fetch by using the same verified ref snapshot within a single operation; recheck at merge boundary.
- Push/MR: create/update a GitLab MR targeting `dev` with exact title and full multiline description. Validate push options against the actual GitLab workflow; if description encoding or response recovery is unreliable, use a minimal supported API adapter. Publishing must be retryable by SHA/branch; distinguish commit succeeded, push succeeded, MR created/updated; no duplicate commits or MRs. Keep metadata until publication is resolved; do not leak metadata to the next task. Owner merges.
- Temporary CI gap: explicitly document local check command/results, exact SHA and target SHA in the migration MR. A human-reviewed temporary local evidence gate is not a permanent replacement for CI. Never mark missing CI as passed or authorize a main release during this gap.

Acceptance: test current/stale/dirty branch, unavailable origin, wrong remote, protected branch, conflict, partial publish, multiline metadata, repeated publish, linked-worktree metadata paths and simultaneous T1/T2/T3 work. Use isolated local test repos for destructive/failure scenarios; one real workflow MR for end-to-end proof. If remote verification or backup cannot be established, stop the affected mutation and report exact blocker. Do not bypass hooks using `--no-verify` as standard procedure.

### Verification-driven development supplement (issue #2; documentation only)

This supplement aligns task and completion evidence with the existing workflow; it does not change CI triggers, selected checks, runner behavior or deployment. The canonical rules are in [the AI development workflow](ai-development-workflow.md#3-verification-and-completion).

#### Existing safeguard inventory

| Area | Existing evidence in this repository |
|---|---|
| Branch/worktree safety | `scripts/start-feature.sh`, tracked Git hooks, `tests/commit-feature.test.ts` and `scripts/test-git-hooks.sh` cover clean/fresh branch creation, protected branches and publication refusal/retry scenarios. |
| Runtime readiness | `tests/botStartupStatus.service.test.ts`, `scripts/runtime-boot-smoke.sh` and `tests/deploy-prod-readiness.test.ts` exercise startup/readiness boundaries and deployment gate behavior. `docs/ai-development-details.md` preserves live operational checks as release-time evidence. |
| Idempotency and duplicate side effects | Deterministic replay/restart/concurrency cases exist, including `tests/clanHomeMembership.service.test.ts`, `tests/blacklistClan.postgres.test.ts` and reminder delivery tests. |
| Database migration safety | `scripts/migration_compatibility.py`, `tests/test_migration_compatibility.py` and migration-specific tests enforce compatibility contracts; existing-schema and recovery evidence remain required for applicable high-risk changes. |
| Authorization, commands and help | `tests/commandCoverage.test.ts` checks registered-command permission/help/documentation coverage; command-specific permission tests exercise denial paths. |
| Database/API efficiency and performance | CI selection tracks persistence dependencies in `scripts/ci-test-selection.cjs` with `tests/ci-test-selection.test.cjs`; bounded-query regressions exist, for example `tests/clanHomeMembership.service.test.ts`. Synthetic performance benchmarks exist, such as `tests/compoFillAllocation.benchmark.test.ts`, and are opt-in. |
| Deployment verification | `tests/deploy-prod-readiness.test.ts`, `tests/deploy-prod-worktree.integration.test.ts`, `tests/deploy-prod-docker.integration.test.ts` and the artifact/provenance test suite cover isolated deployment and recovery behavior. Live production evidence remains separately authorized and cannot be inferred from these tests. |

#### Highest-value confirmed gaps

| Priority | Confirmed gap and evidence | Recommended enforcement | Benefit | Complexity |
|---|---|---|---|---|
| 1 | The open workflow recovery issue [#1](https://gitlab.com/tilo4/ClashCookies/-/work_items/1) still has the real-slot `start-feature.sh` → commit/push/MR acceptance unchecked. Isolated tests exist, but the final owner workstation workflow has not been marked verified. | Complete the existing acceptance scenario in #1, record slot and exact published SHA, and add a targeted isolated regression case for any gap it exposes. Do not duplicate its scope here. | Confirms the safeguards work together in the owner's actual development path and reduces manual recovery. | Medium; one normal workflow run, then a focused test only if needed. |
| 2 | Critical feature acceptance criteria are not systematically linked to named consumer-facing verification scenarios across the task/MR record. The suite contains many command, interaction, persistence and integration tests, while the workflow currently asks to verify acceptance scenarios without requiring this link. | On each critical feature, record the acceptance criterion beside the existing scenario/test name in the issue or MR evidence. Extend an existing scenario when none demonstrates the consumer outcome; do not build a catalog. | Makes evidence discoverable, reveals untested acceptance early and avoids duplicate broad testing. | Low; task/MR documentation, with targeted test work only when a real gap is found. |
| 3 | Consequential bug work is not consistently required to show that its regression test detects the original defective behavior; current guidance says reproduce material defects where feasible but does not call out the failing-before/passing-after evidence. | For consequential fixes, record the original reproduction or explain why it is impractical; retain a deterministic regression test and, where feasible, demonstrate it fails on the defective revision and passes on the fix. | Reduces false confidence from tests that pass without exercising the reported defect. | Low to medium; generally a focused test/reproduction, with no new infrastructure. |

This is a targeted gap list, not a repository-wide audit. Reassess it when the linked acceptance work completes or new failure evidence changes the priority.

## 5. Phase 2 — CI architecture

### Trigger policy

Use GitLab as orchestration only, repository scripts as validation contracts. Inspect existing `ci_validation.py`, Yarn lock/configuration, test suite and historical workflow gates; retain risk coverage, replace coarse classification only with tested dependency-aware rules. Use a single pipeline per relevant revision/context, not push+MR+merge copies of the same work. Explicitly handle `dev` and `main` rather than inferring promotion policy from GitLab's default branch. GitLab workflow rules can suppress ordinary feature push pipelines when an MR is open; verify first-push/MR creation behavior and protected `dev` integration jobs when `dev` itself is source of a promotion MR. A source-only MR pipeline is not proof of current merged-target compatibility.

| Event | Required action | Production effect |
|---|---|---|
| Local edits/commits | Fast affected checks when useful; no remote trigger | None |
| Feature publication / MR -> dev | One authoritative MR pipeline; lint/typecheck as appropriate, relevant tests and explicit high-risk checks; docs-only skip only if classifier proves no executable/validation impact | None |
| Merge into dev | Validate integrated revision for risks not covered by source MR; reuse evidence only for identical tree and validation inputs | None |
| Promotion MR dev -> main | Validate combined changes since target; enforce migration compatibility and appropriate release gates | None |
| Merge into main | Required exact-release validation, immutable artifact package once; deploy only after Phase 5 commissioning | Automatic if commissioned |
| Scheduled | Independent backup freshness; periodic full suite and selected security/maintenance checks | No application deployment |

Prefer MR pipelines for feature checks; no ordinary pre-MR branch pipeline unless an explicit use case justifies it. Never skip protected-branch or schedule rules due to open-MR suppression. Verify current GitLab tier's merged-result and merge-train capabilities; don't assume paid features. If unavailable, use current target sync, recorded target SHA and owner-controlled serialized merges plus integrated revision validation. Require passing applicable checks and current target evidence before merging; fail closed on missing diffs or unknown paths. Test classifier against shared helpers, test changes, CI/build configs, lockfiles, Prisma, runtime/deployment paths, CWL/FWA logic and docs-only changes. Keep migration/database tests with relevant runtime, shared persistence and schema changes, plus periodic full suite; don't omit a slow test solely because it is expensive.

Cancel superseded verification jobs (`interruptible`) and use bounded timeouts, retries and polling. Never cancel an active host transaction. Use a single bounded observer for current MR/pipeline status (or GitLab notifications), not three agents polling continuously. Respect Retry-After and stop on auth/restriction failures. No evasion of provider quotas. Prefer no remote polling during local edits.

### Runners and caches

GitLab documentation lists 400 compute minutes/month for Free instance-runner usage; verify actual namespace quota, availability and verification requirements. Self-managed project runner is the recommended routine-check candidate, not assumed installed. Benchmark on PC with three coding sessions and AI workloads; start aggregate concurrency 1, increase only with evidence. Use dedicated WSL distro or stronger isolation with Windows mounts/interop disabled, separate identity and project-specific runner, preferably unprivileged containerized jobs; no routine access to host Docker socket, personal files, SSH keys or production `.env`. WSL settings are not a hard security boundary. If protected release jobs run locally, use independently isolated runner/credentials/caches; prefer hosted protected release packaging when budget/availability allows. Build/test do not receive bot token, production DB URL or deploy SSH key; only restricted protected deploy job receives release credentials. Never run a general-purpose CI runner on the VPS. PC offline means queued jobs, not successful jobs; alert on timeouts, keep local development functional, manual retry of same validated revision or explicitly budgeted hosted fallback. No automatic unbounded fallback.

Use existing package manager (reported Yarn), pinned Node/Yarn and lockfile. Cache downloads by OS/architecture/runtime/package-manager versions, manifests, config, lockfile and relevant generation inputs; isolate trust domains and avoid sharing writable `node_modules` or generated Prisma clients between feature and protected release jobs. Use incremental typechecking/lint only when invalidation is correct. Avoid double compilation: reuse validated artifact or make the final image's build the required compile gate. Verify PostgreSQL tools for integration tests; use isolated disposable DB and mocked external APIs. Do not reuse a developer's production-connected environment.

### Measurements

Report wall time, queue time, aggregate runner compute minutes, cancellation savings, cache hit rate and per-job cost; separate paid/hosted minutes from local CPU. Compare representative docs-only, code, shared-helper, migration and promotion changes with old classifier. Aim for warm routine MR checks within 60–90s where safe; full release/integration checks may take longer. No arbitrary time SLA at expense of coverage. The reported 21,000 minutes / 19 days is an estimate, not confirmed billing or suspension cause. Track budget burn and avoid duplicate revision checks across events unless inputs/risk actually differ.

Acceptance: CI lint, trigger matrix tests (including rapid pushes, promotion MR, schedules), representative real jobs, failure blocks merge, target changes invalidate stale evidence, no deploy job enabled, no production secret exposure, demonstrable cost reduction. Use a small number of real pipelines to validate; collect further timings from normal development rather than launching dozens of synthetic hosted runs.

## 6. Phase 3 — runtime hardening prerequisite

Review MR !1 from its actual current head; do not discard or reimplement it. Verify scope with implementation evidence rather than trusting the task title.

- `/livez` remains cheap process liveness; `/healthz` returns 200 only after startup is complete, every expected Discord shard is in correct ready state, required DB probe succeeds, and shutdown is not underway. Reproduce fatal close false-green and recovery, startup failure and no-ready-shards scenarios; verify expected shard enumeration, including non-sharded deployment. Preserve independent watchdog compatibility and avoid adding deep external probes to frequent readiness.
- Bounded graceful shutdown: stop claiming/scheduling new work; stop timers and ingress appropriately; drain/return/expire recoverable work; disconnect and close resources in correct order. Test SIGTERM while background work or interactions are active; document acceptable loss (e.g. transient collectors) vs durable work. Stop deadline shorter than Docker stop grace period; forced kills still require reconciliation.
- Verify reminder delivery state: never declare definitely sent before side effect completes; persist recoverable claims, retry definite failures, reconcile ambiguous external outcomes where possible. Test crash before send and after send before DB acknowledgement; do not promise exactly once. Preserve existing service ownership and idempotency conventions.
- Review other confirmed P0/P1 MR changes as present; do not scope-creep into comprehensive queue redesign. Additional defects become explicit follow-up work.

Acceptance: focused regression tests, existing affected suites, static checks, process-level rehearsal on nonproduction infrastructure; report remaining failure windows and separate integration findings. No production token/data access in tests.

## 7. Phase 4–5 — one provider-neutral immutable release engine

Inspect current engine, release manifest/provenance verification, rollback pointers/journal, registry integration, migration compatibility tests and legacy fallback. Document what is already implemented and which exact changes are necessary. Never establish a new shadow deployment state machine without evidence existing one cannot meet requirements and owner approval. Provider adapters map CI identifiers, credentials and artifact location into existing engine contracts. Build once off VPS, use immutable digest plus exact commit/release metadata; verify artifact source and trusted builder authorization. Digest gives identity, not provenance. Preserve any existing attestation capability that works; document any temporary loss, threat model and owner decision. Same-host signing alone cannot recreate independent provenance. No new signing infrastructure unless justified.

### Normal release

1. Owner merges to protected `main`; release pipeline runs required checks and packages immutable image. No further manual approval for normal compatible deployment after commissioning. CI release gate verifies candidate is current authorized main revision (or valid explicitly selected recovery release). Use GitLab resource group and outdated-deploy prevention; newest-ready ordering plus server-side stale refusal. Ensure rapid merges never let an older job replace a newer verified release; do not starve deployment or silently omit required validation.
2. Submit restricted deploy request with digest, SHA and ordering identity. Host validates origin, authorized registry/repository, exact manifest and identity. Use root-owned scripts/config and restricted credential with no arbitrary Docker/host shell access; prefer a narrow existing trusted helper or root-owned one-shot service, not a new resident daemon. If current account is Docker-group member, treat as root equivalent; forced command alone is not complete privilege separation. Review forced-command input parsing and ownership of every executed path. VPS registry credentials read-only; runner's registry write and deployment credentials scoped and protected separately.
3. Host lock and preflight: recover any pending transaction first; verify current active/previous known-good state and health, backup freshness/monitor timer, memory, disk bytes/inodes, migration status and image availability. Pull and validate candidate before stopping old app. Avoid overlap with backup/cleanup where measured lock/resource risk warrants. If baseline dependency outage exists, report/block safely rather than repeatedly swap.
4. Classify schema changes using existing compatibility checker, review and tests (not regex as proof). Apply proven backward-compatible migrations while old runtime serves only if locks and compatibility allow; set bounded lock/statement timeouts and check old client compatibility (including enums). No migrations for no-schema-change releases. Avoid duplicate startup migration path. Default unknown/breaking migration blocks ordinary auto CD; explicit separately reviewed maintenance plan with fresh verified backup, schema floor and recovery approach. Owner's merge approves normal release, not implicit irreversible DB mutation. If owner later approves a marker-based exceptional workflow, document exact authorized constraints. Never automatically undo DB migrations or restore incompatible images.
5. Graceful singleton replacement: stop old application fully before new active Discord owner starts. No second complete bot, no prod build/install. Preserve existing DB, proxy, observability. Measure old-unready to new-ready interval; Discord reconnect cannot guarantee zero downtime or replay. Watchdog coordinates with deployment via bounded maintenance state/lock; continues independent alerting and resumes normal monitoring even on failure.
6. Readiness gate: candidate is expected SHA/digest, startup complete, all expected shards ready and DB reachable. Watch repeated health over at least a 30-second post-readiness observation window; debounce transient misses (10–15s is proposed starting value, verify). Measure actual startup and set bounded readiness deadline; Claude's 600s and earlier 180s proposals are not measurements. Detect process crash promptly, do not wait entire deadline. Authenticated cheap read-only public API smoke test checks actual semantics/identity; initially diagnostic unless demonstrated release-specific and reliable. Grafana login and VictoriaLogs bounded query are monitoring signals, not automatic app rollback triggers. Avoid custom heartbeat checker unless shard-state/library behavior proves insufficient. Do not use HTTP 401/429 or login-page 200 as functional success.
7. Promote successful state atomically only after health gates; previous becomes prior verified release, never candidate. Persist pending phase and actual observed container/identity before mutation, fsync/atomic replacement as existing design warrants. On failed candidate, restore prior compatible known-good artifact, validate it, record failed/rolled-back status and alert; rollback failure is explicit incident, not green. If migrations changed schema incompatibly, block unsafe rollback and follow approved recovery. No blind fallback loops during shared dependency outage.
8. Recovery: test SSH interruption, process kill, daemon restart, reboot and interrupted rollback. Reconcile journal against actual runtime/schema and locks; recovery on boot, before deploy and on abandoned pending state. Reuse existing watchdog or one-shot systemd recovery if appropriate, not competing orchestrators. Ensure restart policy and watchdog cooperate, never allow a stopped deployment to restart two owners; `--restart no` vs `unless-stopped` choice depends on actual engine semantics. Record failed recovery and alert rather than clobber last-good.

### Security and resource gates

Keep existing backup/Backblaze retention and log stack unless evidence requires changes. Record actual RAM (available, RSS peaks, swap/pressure and OOM), disk/volume/WAL size, inode availability, image pull peak and backup staging requirements before setting numerical limits. Reserve safe headroom for host, PostgreSQL, observability and migration; initial thresholds must be tested, not guessed. Serialize conflicting maintenance; bounded lock waits; rotate deployment/daemon logs. Prune only unreferenced approved app artifacts, retaining active, previous verified, pending and schema-compatible recovery assets locally and in registry. Never prune volumes or delete DB files as hygiene. Verify actual offsite backups and restore rehearsal on separate nonproduction environment. Keep independent backup freshness monitoring outside VPS and workstation dependency where feasible; schedule on supported external runner/service with bounded quota and credential scope. Replace GitHub-only checks/auth through normal supported access, preserve private log authentication and never expose raw logs publicly.

### Commissioning and acceptance

Before any production changes, owner separately approves the actual VPS read-only inventory, cutover plan and tested rollback path. Rehearse using actual built image and disposable DB/test bot where feasible; stand-ins supplement but do not replace actual artifact validation. Prove failed pull/migration leave verified runtime and previous pointer intact; failed readiness rolls back; forced kill/reboot recover; stale candidate refused; invalid artifact/credentials rejected; backup failure and low disk/inodes block; schema floor blocks unsafe manual/automatic rollback; failed rollback alerts; active gateway owner count never exceeds one; interrupted migration has defined recovery; Notion/logging outage does not incorrectly roll back; watchdog still detects post-deploy failure. Test restore from backup independently. Owner approves commissioning once these are evidenced. Normal main merges thereafter are the release confirmation. Document manual compatible rollback, emergency disablement and recovery commands in `docs/deployment.md` based on actual implementation; no arbitrary commands copied from proposals.

## 8. Notion and AI collaboration (Phase 6)

Use repository `AGENTS.md` and canonical docs for technical policy; `docs/ci-cd-plan.md` tracks decisions, phases, evidence and open risks during the project. Existing `docs/ai-development-workflow.md`, `docs/deployment.md`, `docs/observability.md` and architecture contract retain their respective authoritative topics; update them when behavior ships, not to pretend proposed behavior already exists. Notion indexes approved docs, links to immutable SHA/path, holds approved summaries/backlog if owner chooses, and optionally mirrors sanitized release outcomes from the authoritative deployment journal. One-way idempotent indexing/reconciliation, not bidirectional automatic edits. Retry boundedly on a later scheduled sync; Notion cannot block CI/CD/runtime. No queue service or per-deploy page explosion. Preserve stable SHA/path and historical URLs; update canonical link template on provider change. No secret or sensitive logs.

One owner, one technical plan, one implementer per task. Owner makes final decisions. ChatGPT coordinates/reviews and writes bounded tasks; Claude Code (or Codex) implements using actual checkout; independent review focuses on changed files, tests and concrete evidence, not full redesign. Gemini optional only for a specific unresolved question. If review finds a real blocker, fix it or record a bounded exception; don't reopen settled architecture for speculative improvements. When agent lacks repository access, use exact revision/diff/test results supplied by implementer and label the limitation. Do not claim independent inspection from pasted excerpts. No mandatory third-agent approval. Keep T1/T2/T3 handoffs short: objective, branch/base SHA, status, files, observed checks/results, blockers, next action and authorization boundary.

## 9. Open decisions and explicit non-goals

Owner to approve Phase 1 amendments and this roadmap's recommended architecture; later approve runner selection/security and any cost, exceptional migration maintenance, temporary provenance tradeoff and live cutover. Resolve from evidence: actual current dev/main and MR !1 SHA/target, complete workflow audit, active release engine/restart behavior, backup and logs access, runner eligibility/quota/availability, real startup and resource baseline, migration guard capabilities, branch protection/merged-result availability. Do not make these unknowns a reason to stall unrelated local recovery.

Not in scope: dual full bot instances, permanent gateway/worker split, new event-bus infrastructure, Kubernetes, new paid runners or VPS, destructive clone consolidation, new release engine alongside existing engine, blind bundle install, blanket test skipping, assumed zero downtime, automatic incompatible rollback, signed-provenance downgrade without approval, production CI runner, or bypassing provider enforcement. Revisit gateway refactor only if measured singleton downtime remains unacceptable and benefits justify coupling/refactor costs.

## 10. Evidence register

- Owner's supplied conversation and two decisions; Claude's 12-point read-only audit with claimed stand-in Docker reproductions, actual-source observations and caveats (not independently replayed here).
- `clashcookies-pipeline(1).zip`: inspected `README.md`, `.gitlab-ci.yml`, `scripts/pipeline/{ci,deploy,release,migration-check}.sh`, `ops/pipeline/Dockerfile`; not executed. Original ChatGPT architecture and `README(2).md`: unintegrated templates; superseded as implementation candidates.
- Prior ChatGPT review of local workflow audit: reported CI estimates and checkout findings; underlying full workflow audit not provided.
- Uploaded project docs `core-priorities.md`, `architecture-contract.md`, `project-brain.md`: useful historical policy, not proof of current revision or runtime (older deployment and observability references).
- GitLab public docs, checked 2026-12-14: [workflow rules](https://docs.gitlab.com/ci/yaml/workflow/), [pipeline settings](https://docs.gitlab.com/ci/pipelines/settings/), [resource groups](https://docs.gitlab.com/ci/resource_groups/), [runner security](https://docs.gitlab.com/runner/security/), [compute minutes](https://docs.gitlab.com/ci/pipelines/compute_minutes/), [MR pipelines](https://docs.gitlab.com/ci/pipelines/merge_request_pipelines/). Actual project settings not accessed.

**Completion rule:** Each phase records actual base/head SHA, verified behavior, tests and measurements, residual risk and next phase in this file or a linked MR. Do not mark work completed on the basis of an agent summary, passing syntax checks, or stand-ins alone. Once the target workflow is live, move enduring decisions to existing canonical docs and archive this transitional plan rather than maintain conflicting runbooks.

## 11. Phase 1 record (2026-12-14)

The text above is the plan as supplied. This section records what the Phase 1 implementation found; it does not reopen decisions.

**Approved by the owner:** Phase 1 only, with three independent clones, GitLab as `origin`, GitHub publishing disabled, agent branch creation in available slots, a minimal provider adapter, worktree-safe scripts, tracked `CLAUDE.md`, and freshness enforced at publication instead of at every commit. Phases 2 to 6 remain proposals.

**Discrepancies with the repository:**

- Section 5 says the package manager is reported as Yarn. Both `yarn.lock` and `package-lock.json` are tracked and the existing CI workflow runs `npm ci`. Phase 2 must pick one.
- Local Node is 22; the existing workflows use Node 20.
- Section 4 asks for publication to be retryable. It is, except that push options cannot create a merge request for a commit that was already pushed. The script then prints a prefilled link instead of using an API token.
- `scripts/codex-task.sh` and `scripts/load-context.sh` are retained: `scripts/script_of_scripts.md`, `scripts/script_of_scripts_state-guard.md` and `scripts/task_description_generator.md` still call them.
- T1 already has linked worktrees from earlier work. They were left in place.
- "GitLab CI absent" (section 2) is confirmed: there is no `.gitlab-ci.yml`.

**Still GitHub-bound, for later phases:** `.github/workflows/`, the deployment scripts and artifact provenance.

**Live verification:** the migration change was published as [MR !2](https://gitlab.com/tilo4/ClashCookies/-/merge_requests/2) by one push from the new script, and a rerun with nothing new created no commit. This paragraph was added by a follow-up push to the same MR. The MR title and description must be confirmed in the GitLab UI.

## 12. Phase 2 record (2026-12-14)

The owner authorized Phase 2 in the T1 handoff. Scope follows [GitLab issue #1](https://gitlab.com/tilo4/ClashCookies/-/work_items/1). GitLab confirmed MR !2 merged to `dev` at `250f374ae69ee7a8a69f3605949c858506c13bf3`. All three local `dev` refs were fast-forwarded. T2 and T3 retained their WIP heads, branches and files. T1's 24 stash SHAs were checked before and after. Its retired `CLAUDE.local.md` was archived outside the checkout. Git Bash execution, canonical instruction routing, the coding-agent role and guarded publication were already covered by the tracked workflow, with no unique local runtime configuration to carry forward. The restored branch helper created `feature/gitlab-ci-restoration` at the exact merged revision. MR !1 stayed open at `9ab7ab3d39605bce4674622556ff9137554f964d`.

### Trigger and coverage decisions

- GitLab routes jobs and the repository scripts do the verification. Feature pushes have no pipeline. MRs to `dev` and same-project `dev` to `main` promotion MRs each have a review job. Protected pushes and protected schedules each have one protected job. A `dev` push remains an integration event even with a promotion MR open. Verification jobs are interruptible.
- A detached MR must contain the live target fetched by the job. A merged result must have the live target as its first parent. Fetch and validation failures stop the job. The script checks the target again after checks. At merge time, require the server-side controls below to cover target movement after the job exits.
- Integrated `dev` uses the previous push SHA and exact new commit. Docs-only validation requires regular Markdown blobs and excludes known executable documentation inputs. Unknown ranges, missing ancestry, CI or operational inputs, and high-risk changes select full checks. Routine application work uses changed-file lint, TypeScript compilation and the application suite. The physical DB group uses actual transitive imports from DB test roots and direct persistence imports, with unresolved analysis selecting PostgreSQL. Full checks include disposable PostgreSQL, Docker lifecycle and worktree validation, observability acceptance and Python discovery.
- Yarn Classic 1.22.22 matches the actual immutable runtime builder. GitLab installs from `yarn.lock` once and uses the postinstall Prisma client for tests and the TypeScript build. Completed the missing optional platform resolutions in the Yarn lock without changing existing resolutions. The historical npm lock supports the legacy GitHub workflow. Cache entries contain Yarn tarballs only, keyed by lockfile, toolchain and lane. Installed modules and build outputs are per job. The Docker lifecycle fixture still runs its own build to verify native behavior.
- Promotion and `main` run fresh validation. The GitHub artifact, attestation and signed-release workflows require a later portability phase. Phase 2 publishes verification only. A green GitLab Phase 2 pipeline is not artifact admission or deployment authorization. The schedule covers repository verification; independent backup-freshness monitoring remains operational work.

### Owner commissioning

1. Authorize the local runner host and isolation before registration. GitLab showed no assigned project runners, 22 listed instance runners and 0 of 400 namespace compute minutes used in December. The account's hosted-runner identity eligibility was not established by these settings. Complete any GitLab verification through the account if hosted jobs are commissioned. Keep hosted runners available for separately approved protected release work.
2. Register isolated project-locked Linux amd64 review and protected runners tagged `clashcookies-review` and `clashcookies-protected`. Restrict the protected runner to protected refs. Keep execution credentials and writable caches separate. Use clean disposable guests with independent Docker daemons for lifecycle bind mounts. Give a job no host socket, host/control-plane filesystem, user environment or production access. Start with one shared execution slot across both lanes, enforced by a trusted runner manager outside the guests. Restore clean guest state between jobs and keep only separate lane cache storage. A power or sleep interruption leaves validation pending or failed. Retry after recovery and keep the merge gate closed. Do not run CI on the VPS.
3. Provide Git, Bash, Node 20, Yarn Classic 1.22.22, Python 3 with PyYAML, OpenSSL, Docker with Compose and PostgreSQL client and server tools (`pg_config`, `initdb`, `pg_ctl`, `postgres`, `createdb`, `psql`). Use a non-root job account for native test clusters. Install the PostgreSQL contrib module for the AutoRole statement-count regression. Provide Docker access only inside its disposable guest. Keep production CI variables out of the project and inherited group scope. Disable protected variables and runner access from merge request pipelines. Verify protected cache separation and authorize no fork-parent execution until the isolation is proven.
4. Protect `dev` and `main` against direct and force pushes. Set the project to **Merge commit with semi-linear history**, disallow automatic rebasing at merge and keep squash off for the validated tree. Require **Pipelines must succeed** and leave **Skipped pipelines are considered successful** off. GitLab showed the required-pipeline check off at inspection. Gate the owner merge on the applicable current successful MR pipeline, review and target ancestry. For a promotion, also require the latest integrated `dev` pipeline. Configure a schedule only after the runner is ready.
5. Use the Phase 2 MR for the first full Linux runner check. Confirm one review job and its fresh target evidence. In a disposable project or controlled MR, confirm a required failure blocks merge, an advanced target requires a fresh pipeline, and a new MR revision cancels obsolete work. Record queue time, wall time and summed job durations separately. No additional hosted run is needed for configuration validation.

### Verification before runner commissioning

GitLab CI Lint accepted the configuration. Default-branch simulation listed only `verify-protected`. Local regression tests exercised allowed and suppressed events, UTF-8 Git paths, fail-closed classification, a required failure and target movement both before and during the MR job. A docs-only job against a disposable local remote finished in about 5.5 seconds elapsed. The shell reported about 0.52 seconds of user plus system time for that job. Windows process accounting does not capture all native child-process CPU time.

The Windows Node 22 application build completed in 33 seconds and full lint in 68 seconds with zero errors and existing warnings. Frozen Yarn installs took 54 seconds cold and 56 seconds with a populated 335-tarball mirror under concurrent workstation load. Those samples do not establish a wall-time improvement. Physical PostgreSQL 18 validation exercised the CWL migration (11 cases) and all five dedicated suites (27 cases across the local runs). Fixture checks established the need for UTC, separate named databases with disposable markers, and the preloaded `pg_stat_statements` extension. Bash syntax and Git whitespace checks passed.

The historical 89 aggregate runner-minutes per cycle and 116 of 128 full-matrix selections remain estimates. The CI configuration now schedules one job per admitted event. Linux wall time, sum of job durations, cancellation behavior and required merge enforcement will be measured after runner commissioning. The 60–90 second warm routine application target is unverified.

The broader Windows Vitest run encountered checkout-line-ending and POSIX-specific failures in the existing prefix-command and ingress tests. Keep those checks enabled on Linux. A frozen offline install with fresh expanded cache passed in 43 seconds after the optional resolutions were completed.

## 13. Phase 2B workstation commissioning (2026-12-14)

### GitLab controls

GitLab saved semi-linear merges and **Pipelines must succeed**. Automatic rebase before merge and **Skipped pipelines are considered successful** are off. The existing protected `dev` and `main` rules stayed in place. Maintainers may merge, direct pushes are disabled and force pushes are off. Merge request pipelines are denied access to protected variables and runners. The project-locked registrations are `clashcookies-review` and `clashcookies-protected`. Only the second is protected. Both accept tagged jobs only.

### Workstation isolation and startup

Windows 10 Home build 19045 already had the Windows Hypervisor Platform enabled. The project uses QEMU 11.1.4 with WHPX and a verified Debian 12 cloud image. The Windows GitLab Runner manager runs with `concurrent = 1`. Its custom executor creates a fresh guest overlay for each job and selects the lane outside the guest from the runner registration. Each lane has its own SSH host identity and persistent cache disk. Cache disks use `nodev,nosuid,noexec`, and the trusted template is a read-only backing image during jobs. Repository installs and build outputs land on the disposable overlay. Review jobs cannot mount the protected cache or reach its SSH endpoint.

Only loopback SSH ports are exposed on Windows. There are no Windows shared folders, device passthrough, SSH agent forwarding or host Docker sockets in the guest. QEMU's restricted user network denies direct outbound connections. A reverse SSH tunnel exposes an allowlisted HTTPS CONNECT proxy within each guest for GitLab and dependency registries. The proxy validates public destination addresses. Linux Docker and passwordless sudo belong to the disposable guest. The manager credentials and SSH identities stay in the Windows user-restricted manager directory. The guest has no runner registration token or personal credentials.

The guest provides Node 20.20.2, Yarn 1.22.22, PostgreSQL 15 with contrib, Docker, Compose, Python with PyYAML, OpenSSL, Git, curl and jq. The host controls and configuration live under `%LOCALAPPDATA%\ClashCookies-CI`. From PowerShell under the provisioning account:

```powershell
$ciRoot = Join-Path $env:LOCALAPPDATA 'ClashCookies-CI'
python (Join-Path $ciRoot 'runner_control.py') status
python (Join-Path $ciRoot 'runner_control.py') start
```

Run `stop` only after the active job has finished. After a reboot or logoff, run `start` again. Sleep or interaction with other workstation workloads can stall a job. While the manager is unavailable, GitLab queues jobs and the merge gate blocks. If a job was interrupted, confirm the manager and proxy are running, inspect the failed stage and retry that job on the current MR head. Keep both project runners paused while modifying isolation or rebuilding the guest template. If a guest overlay survives a crash, identify its lane and job number in the manager directory and stop its verified VM before cleaning up that specific overlay. Keep the lane cache disks and the template out of crash cleanup.

### Commissioning evidence

Both registrations were verified by GitLab Runner 19.6.2 and went online. Local review and protected probes launched fresh guests in roughly 15 seconds. They could use the permitted registry proxy and could not reach Windows loopback services through either direct networking or a proxy tunnel. Review cache data survived a fresh review guest and was absent in the protected guest. GitLab showed zero project and inherited group CI variables before the lanes were resumed.

The original [MR !3 pipeline](https://gitlab.com/tilo4/ClashCookies/-/pipelines/3195268826) picked up the `verify-review` job. It took 16 seconds and failed during Prepare environment, before repository checks. GitLab displayed the failed pipeline and **Pipeline must succeed** as a merge blocker. The job driver now invokes a non-login Bash with explicit proxy settings. A fresh review guest passed the replacement shell and registry reachability probe. The next exact-head pipeline is the outstanding Linux regression and Docker validation.

The [next review job](https://gitlab.com/tilo4/ClashCookies/-/jobs/18945973152) confirmed the shell fix and checked out the MR head. It waited 7 seconds in GitLab and ran for 22 seconds. The adapter then stopped because GitLab did not export the assumed target-project variable. It now uses the documented `CI_MERGE_REQUEST_PROJECT_ID`. The regression covers the actual variable and rejects mismatched project context before fetching the target.

The [following Linux job](https://gitlab.com/tilo4/ClashCookies/-/jobs/18946033171) verified current target ancestry, installed the locked dependencies and passed classification and lint. It stopped after 2 minutes 12 seconds when PostgreSQL tried to place its Unix socket in a directory reserved for the Debian service account. The disposable cluster and both existing-schema rehearsals now use loopback TCP explicitly. Startup logs are retained long enough to report a startup error. The primary-key rehearsal uses a comma as the actual SQL delimiter and still requires the exact column order. Each lane's cache can save the downloaded tarballs even when a later check fails.

On resuming the interrupted commissioning session, the runner registrations were still present and both workstation processes were stopped. Starting the existing manager and proxy restored availability without registering additional runners.

A fresh Linux guest reproduced the socket permission error and passed the corrected PostgreSQL startup and extension probe. Both existing-schema rehearsals passed with the corrected fixtures. GitLab CI Lint accepted the updated YAML.

The [first full Linux Vitest run](https://gitlab.com/tilo4/ClashCookies/-/jobs/18958778956) passed 8,641 tests with 58 skipped and one failure. The run took about 8 minutes on the runner, including 5 minutes 29 seconds for Vitest. A targeted guest run reproduced the failed rollback using a 1.2-second delay in the stand-in Docker start. The fixture now gives unrelated container operations scheduling margin while still requiring the one-second promotion timeout, four rollback health probes, and restoration of the previous revision. The delayed scenario passed with the correction.

The [next review job](https://gitlab.com/tilo4/ClashCookies/-/jobs/18959267550) passed 8,642 application tests with 58 skipped, lint and build. Docker stopped when the guest proxy rejected a Docker Hub CDN, and both Docker integration suites passed in the guest after the allowlist correction. The Windows manager now keeps GitLab cache paths absolute so that the shell archives land on the guest's mounted lane disk.

The observability runtime fixture accepts the workstation's disposable CI guest when the launcher provisions its root-owned marker and sets `CLASHCOOKIES_DISPOSABLE_CI=1`. Its original GitHub Linux preflight is still supported. The two acceptance fixtures build the pinned Grafana image through the guest's loopback proxy using a fixture-specific Compose override. Grafana's plugin build uses curl for HTTPS proxy support and verifies the same pinned VictoriaLogs plugin checksum. Python's journal-capacity fixture now uses a real POSIX stat result with a synthetic device ID for the constrained filesystem.

In fresh review guests, ingress acceptance passed and runtime acceptance passed in 138 seconds. Guest provisioning creates `/usr/local/libexec` for the runtime fixture. The targeted Python journal-capacity regression also passed.

## 14. Phase 3 record (2026-12-14)

The owner asked to resume [MR !1](https://gitlab.com/tilo4/ClashCookies/-/merge_requests/1). The existing implementation at `9ab7ab3d39605bce4674622556ff9137554f964d` was kept. `origin/dev` at `1c2fc748` was merged into the branch with no conflicts.

### Corrected in review

- **Container signal delivery.** The entrypoint now runs `prisma migrate deploy` and then replaces itself with Node via `exec`. This makes Node the container's runtime process after migrations; the earlier categorical claim that the npm shell prevented `SIGTERM` delivery was not established and has been removed.
- **Shutdown budget.** A 7 second drain plus three 1 second cleanup steps exceeded the 9.5 second hard deadline. The drain is now 6 seconds.
- **Reminder claims without schema changes.** Claim ownership now uses a unique marker and acquisition timestamp in the existing `FAILED/errorMessage` fields. The `CLAIMED` enum member, claim columns, and branch-only migration were removed. Acquisition uses `Date.now()` at the claim operation, not the scheduler cycle's earlier snapshot. Recovery and finalization compare the exact marker, so concurrent senders cannot replace a live claim and stale senders cannot alter a newer claim or `SENT` row. The existing 24h retry lock stays in `errorMessage` and retains its compare-and-swap lease.
- **Interrupted send and delivery boundary.** A send cut off during shutdown keeps its marker for recovery after two minutes. Delivery remains at-least-once across the Discord/SQL boundary because an accepted send can outlive the `SENT` commit; Discord nonce deduplication is time-limited.
- **Rollback.** The database schema is unchanged, so the previous application client can read the rows. It sees an in-flight marker as `FAILED` and does not retry it; rollback can therefore leave a crash-before-send reminder undelivered until the corrected application is restored. No migration rollback is needed. A crash after Discord accepted the send but before `SENT` persists can duplicate after recovery, including after rollback and restoration.

### Evidence (Windows workstation)

- TypeScript compile passed. ESLint on changed files reported no errors and one existing warning. The three targeted files passed 80 tests with 1 POSIX-only test skipped.
- Against the `9ab7ab3d` sources, the new tests for the four corrections failed. Against the `dev` sources, the reminder recovery, readiness and container-start tests failed. A separate check confirmed that the original readiness code answers `ok` with a disconnected shard. `dev` has no `SIGTERM` or `SIGINT` handler for the bot, so the shutdown module has no earlier behavior to compare.
- A wider run of 58 affected files passed 1,350 tests with 58 skipped and 33 failed. The failures are 29 in `tests/deploy-prod-readiness.test.ts` and 4 in `tests/duskApi.ingress.test.ts`. Their harness inputs are unchanged from `dev`. They are attributed to the Windows environment (`python3` resolves to the Store stub); Linux CI has to confirm that.

### Final runtime-hardening correction evidence

At published review-fix head `b0b0d390eeb00e9e3a027934bd18b914d0f7a18d`, the corrected reminder implementation passed `tests/reminderScheduler.service.test.ts`, `tests/reminderDispatch.service.test.ts`, and `tests/runtimeHardening.test.ts`: 82 passed, 1 POSIX-only signal-delivery test skipped on Windows. `npx tsc --noEmit`, `npx prisma validate`, `git diff --check`, and ESLint on changed TypeScript files passed; ESLint retained one existing unused `intervalMs` warning. The Prisma schema matches `origin/dev` exactly, and the branch-only migration was removed. The new recovery tests cover acquisition timestamps despite a stale scheduler snapshot, active claims, crash recovery, exact-marker concurrency, stale sender outcomes, and shutdown interruption.

### Separate deployment-readiness recurrence correction

The repeated `rollback-cold-start` failure was caused by fixture state leaking between distinct runtime health checks: the mock `curl` shared one cumulative probe counter across the original active runtime, candidate health monitoring, and rollback. An earlier lock made increments atomic but did not isolate those readiness sequences; background monitoring therefore changed how many rollback probes were needed. The harness now records and synchronizes attempts per active revision, without wall-clock waits or changes to production timeout budgets. The rollback regression checks the complete scenario output on assertion failure and requires the rollback revision's own probe sequence to start at 1 and reach 4 before success.

The complete `tests/deploy-prod-readiness.test.ts` suite passed on Windows: 51/51. ESLint on the changed test, TypeScript compilation, Bash syntax validation of the fixture, and `git diff --check` passed. This is a separate test-harness correction on MR !1; it does not change the deployment engine or runtime-hardening implementation. CI for the eventual published head remains pending and was not monitored.

### Pending

- [x] Green MR pipeline on the current head, including the POSIX `SIGTERM` delivery test and Docker suites (owner-reported; not independently inspected in this task).
- [ ] Process-level rehearsal on nonproduction infrastructure: `docker stop` of the built image while work is in flight, and `/healthz` through a real gateway disconnect and recovery.
- [ ] Owner review and approval to merge. No reminder-related migration or schema change is included.

### Final nonproduction runtime verification (2026-12-14)

At the start of this verification, the latest published MR !1 revision was `377acef0902ee1c663cb2b4e7056692003fc90c1`. The owner reported that CI had passed. Neither acceptance rehearsal could be run safely in this environment:

- **Application container shutdown:** blocked because the workstation has no `docker` executable. No actual application image was built or run here; consequently no `docker stop` signal delivery, shutdown elapsed time, exit code, or database disconnect was observed.
- **Discord gateway disconnect and recovery:** blocked because no authorized nonproduction bot and isolated database endpoint/credentials were provided or confirmed. No Discord login, gateway connection, or readiness change was attempted.

The existing [deployment-state caveat](deployment.md#deployment-model) says staging containers, database volumes, and checkout were decommissioned. No replacement resources were created and no stand-in results are claimed as acceptance evidence. Both runtime acceptance criteria remain **pending**; Phase 3 is not fully verified. CI was not polled or triggered during this verification.

### Remaining risks and follow-ups

- Reminder delivery is at-least-once. The Discord nonce suppresses a repeat only for a few minutes.
- Rolling back to the previous application is schema-compatible, but that version does not recognize or recover private reminder claim markers. Restore the corrected application to resume recovery of those rows.
- This workstation run reuses the Phase 2 evidence above for unchanged readiness, shutdown lifecycle, and container-entrypoint behavior; the reminder claim/schema corrections were verified with the tests listed below.
- The MR pipeline and a nonproduction process-level container stop rehearsal remain release requirements. No production access, merge, deployment, or CI polling was performed for this publication.
- A claim abandoned shortly before its event ends, or superseded by a later reminder offset, is not resent.
- A definite send failure outside shutdown stays terminal, as before.
- User activity reminders (`/remindme`) record `SKIPPED` before sending, so a process death still loses them. Not changed here.
- The inline rollback start path in the hash-pinned `ops/deploy/deploy-prod.sh` still runs npm and does not forward `SIGTERM`. The owner chose to leave it.
- Code older than this change cannot read `CLAIMED` rows, which matters for a rollback.

## 15. Phase 4A record (2026-12-14)

Phase 4A is limited to correctness hardening in the existing immutable runtime lifecycle; it does not enable production activation or add a provider release adapter.

### Approved Phase 3 verification boundary

The owner approved moving the full application-container shutdown rehearsal and real Discord gateway disconnect/recovery rehearsal to **mandatory Phase 5 release gates**. Neither was performed or waived. They remain pending and must be demonstrated before Phase 5 commissioning; no staging environment was recreated. Phase 3 runtime acceptance remains unverified until those gates pass.

### Confirmed rollback-pointer defect

When rolling a successfully activated release back to its authenticated incumbent, pointer commit derived the new previous-known-good release from the live `previous_known_good_release`. That live pointer names the incumbent after forward activation, so when it equals the rollback target, the code discarded the release that was previous before activation and substituted the legacy baseline. The activation journal already records the pre-activation pointer. The fix restores that recorded pointer and fails closed if a non-legacy fallback is no longer retained.

Regression: `DurableActivationBoundaryTests.test_post_activation_rollback_restores_prior_previous_known_good_pointer` failed against the original implementation (expected the recorded prior release; observed `legacy-runtime-baseline`) and passed after the fix.

### Existing lifecycle safeguards and pending evidence

- Current code persists activation and rollback intent before lifecycle boundaries, retains unresolved release material, validates the exact pointer generation and database identity, and reconciles exact journal authority. `ImmutableRuntimeLifecycleTests.test_activate_resumes_observed_recovery_through_dedicated_boundary` and the Linux-only `test_real_coordinator_reconciliation_and_interrupted_rollback` cover recovery behavior.
- Rollback checks the actual database identity and validates target migration history through `_assert_rollback_migration_compatibility`; `test_real_public_lifecycle_incompatible_rollback_reaches_migration_boundary` is the Docker/PostgreSQL integration scenario. These integration tests are Linux-fixture gated and did not run on this Windows workstation.
- `test_durable_activation_transaction_integration.py` skipped its coordinator class because the required Linux 3b/3c fixture was unavailable. The lifecycle unit suite ran 26 tests with two Linux-only tests skipped; one unrelated Windows permission-mode case failed because Windows does not enforce POSIX mode bits. This failure is not treated as deployment-lifecycle evidence.
- Full container stop and real gateway readiness recovery are Phase 5 gates. No CI was monitored, production state was accessed, or VPS operation performed in this Phase 4A work.

Remaining Phase 4 work includes the GitLab immutable artifact/package and provider adapter, offline end-to-end rehearsal with the exact built artifact and disposable database/bot, host-restart recovery evidence in the required Linux fixture, and a broader review of registry/provenance parity. Phase 4A does not commission deployment; Phase 5 remains separately authorized.

### Follow-up Linux lifecycle evidence (2026-12-14)

GitLab pipeline #3199426766 passed for `6fd7fa57b8ebfc5fb3c6558db99ebb9c46f25e69`. Its `verify-review` job used the `full` profile and its Python summary reported 409 tests with 14 skips. That summary does not name skipped tests, so it does not establish the real coordinator or runtime-lifecycle scenarios.

Cause: GitLab's `verify-review` calls `scripts/verify-ci.sh`, whose full profile runs `unittest discover` but does not prepare the coordinator/lifecycle test artifact or isolated Docker/PostgreSQL fixture, or set `CC_REAL_RECEIVER` and `CC_REAL_RUNTIME_LIFECYCLE`. The gated classes can therefore be skipped while the broad job succeeds. The reusable inputs already exist: the digest-pinned `scripts/build-runtime-artifact.sh` builder and synthetic delivery fixture in `tests/test_durable_activation_transaction_integration.py`. GitHub-specific artifact retrieval and attestation are not needed for these provider-independent lifecycle tests.

GitLab's full profile now selects deployment lifecycle evidence only when lifecycle-sensitive files change. It builds a source-bound, non-deployable runtime bundle on the existing disposable Linux runner, reuses the synthetic verifier seam and real signed authorization/journal fixtures, starts an isolated Docker PostgreSQL service, and runs named coordinator, runtime lifecycle, recovery, and migration cases. The required-test runner fails on any skip. CI-selection tests pin deployment lifecycle paths to that work and keep ordinary application MRs on the lighter profile. Canonical methodology requires named GitLab results; GitHub workflow execution is not a prerequisite. Browser interaction remains opt-in only after explicit owner authorization.

The first GitLab run at `a70a25bb292f084a777c3847cfc2d70c367a2264` failed when Corepack inside Docker could not reach `registry.yarnpkg.com`. The Yarn-bundle correction at `5bdec9c9b839188e968db0d93054a872c53efc16` passed that step, then Yarn's package `postinstall` ran `prisma generate` in Docker and failed resolving `binaries.prisma.sh` (`getaddrinfo EAI_AGAIN`) while fetching the pinned Prisma engine checksum. This confirms a common nested-container DNS/egress boundary, not two independent Corepack/registry configuration defects; the host-side install had succeeded. The builder now consumes the current job's lockfile-verified `node_modules` and checksum-verified Prisma engines, checks Prisma package/version/platform completeness and Node ABI, and runs its compile/generate step in the digest-pinned container with networking disabled. Yarn's normal lifecycle scripts and Prisma checksum checks run on the Linux runner during dependency installation; no checksum bypass is used.

The targeted job at `576ac8bf1fd6f2f7755c08b47f3b491521c7cb02` successfully installed with `--frozen-lockfile` and ran Prisma generation, then failed on an extra `yarn check --integrity`. That check was called without the temporary `--use-yarnrc` and `--cache-folder` arguments used for installation, so its “Lock files don't match” result may be an option-context false positive; it does not independently establish a frozen-install inconsistency. The local workstation has no runner-produced `.yarn-integrity` file to reproduce that comparison. Removed the mismatched redundant check; frozen-lockfile installation remains mandatory, alongside installed Prisma package/version/engine preflight and checksum-verifying Prisma installation.

The temporary API-triggered lifecycle diagnostic mode used below has been retired after segmented lifecycle execution passed. Local targeted verification remains available through `scripts/verify-deployment-lifecycle.sh` and the existing artifact preparation scripts. GitLab pipelines now run only for approved merge-request events and protected `dev`/`main` pushes or schedules; `web` and `api` pipeline sources are rejected by `workflow:rules`.

### Segmented lifecycle verification (2026-12-14)

Pipeline #3199964563 / job #18978990672 at `b0f90014` reached its 40-minute limit after the artifact build and 13 mandatory named tests passed; the last migration activation/restart/rollback test was still running. The trace measured the grouped coordinator scenarios at 749 seconds (12m29s), migration incompatibility at about 6m50s, migration interruption at about 6m32s, pinned runtime checks at about 2 seconds, and migration-baseline checks at about 8 seconds. The final activation scenario had run at least 10m55s when the aggregate job was terminated, so its standalone completion time remains unmeasured.

The replacement GitLab DAG has `standard`, `lifecycle-artifact`, and `lifecycle` stages. A risk selector writes a dotenv flag. The builder waits for standard validation when it is present (avoiding a race on the shared Yarn mirror cache), builds the exact-`CI_COMMIT_SHA` non-deployable runtime once, and publishes one checksum-bound fixture ZIP copy for two days. Five lifecycle jobs receive that same GitLab artifact, verify its service ZIP identity, archive checksum and development-only manifest, and independently extract the runtime and create their Docker network, PostgreSQL service/database clones, and cleanup scope: state/runtime, coordinator, migration baseline, migration rollback/interruption, and migration activation/restart/rollback. Each job runs its existing named unittest cases through `run_required_unittest.py`, which rejects skips. All groups have required status, exact-head checks and 40-minute per-job timeouts; GitLab's per-job Retry action can retry one failed group without rerunning successful groups. The group jobs are peers so runner concurrency can be raised later without changing their fixtures or dependency graph; this change does not alter runner concurrency or custom-executor allocations.

Lifecycle artifact transfer remains subject to the inherited GitLab artifact-size limit and expires after two days. Authenticated project metadata reports no project-level `max_artifacts_size` override; the inherited group cap is not exposed there. The current project stores 51,047,745 bytes of job artifacts. The build job prints the bundle size before upload. Actual upload size and the standalone activation duration must be confirmed by the next targeted Linux run; no pipeline was triggered for this `[skip ci]` publication. Group retries can reuse the artifact during its two-day retention; after expiry, rebuild the fixture and rerun the dependent group. Ordinary application MRs still select no lifecycle tests or runtime build: selector, builder and test jobs complete as small risk-checked no-ops. Full exact-head MR validation and named lifecycle results remain merge gates. Manual rollback is to revert the segmentation commit in MR !7, restoring the previous serial lifecycle call; because that profile again shares a 40-minute job, rerun the targeted lifecycle path before any merge and do not treat its timeout as a pass.

The segmented builder failed at `f05abd6e` because it ran the Yarn/Prisma dependency preflight before `yarn install`, assuming `node_modules` persisted from another disposable guest. The artifact job now performs the same pinned, frozen-lockfile install into its own workspace before preflight. A clean-workspace regression runs the builder with isolated command stubs and verifies the order `install → preflight → fixture`; ordinary Linux CI runs this test, while the Windows workstation skips that Linux shell execution.

The next fresh guest at `db41166f` had the downloaded fixture but not the digest-pinned Node image: each GitLab job has its own Docker daemon, so the artifact builder's image pull is not shared. The lifecycle guest now calls a dedicated image preparation helper to explicitly pull the digest-pinned Node image and its PostgreSQL test image before starting any container. Its clean-daemon regression verifies both pull requests and rejects an unpinned Node image. A scoped prerequisite review confirmed each test job downloads the pipeline fixture, verifies its source identity/checksum, extracts it into mode-700 scratch, creates its own network and disposable databases, sets its own gated environment and mode-600 migration env file, and removes its containers/network/scratch on exit; it uses the runner template's installed Python, Git, Docker and GNU shell utilities. No job relies on another guest's writable workspace, Docker image cache, databases or environment. The artifact builder has its own frozen Yarn install, pinned Node pull, and `--network none` runtime build. Inherited runner tools are still provided by the established Debian disposable guest template.

At the time of the `d416fcc0` correction, this Windows workstation had no access to the disposable runner's Docker daemon; local CI Lint and selection checks did not establish artifact or lifecycle behavior. Pipeline #3200385374 subsequently supplied the targeted Linux evidence recorded below. Full application shutdown and real Discord gateway recovery remain mandatory Phase 5 release gates.

### Final Phase 4A lifecycle verification (2026-12-14 Pacific)

Authenticated GitLab reports [targeted pipeline #3200385374](https://gitlab.com/tilo4/ClashCookies/-/pipelines/3200385374) successful at `d416fcc017ed001f05e5a3b059cbc9246541aa65` (pipeline timestamps are 2026-12-15 UTC). The selector took 23.515s and exact-head artifact build/upload took 156.584s. All five required lifecycle groups succeeded with 14 named test cases total and no skips; the named runner fails the job on any skip.

| Required group (job) | Named passing cases | Test time | Job duration |
| --- | --- | ---: | ---: |
| State/runtime ([job 18981731543](https://gitlab.com/tilo4/ClashCookies/-/jobs/18981731543)) | `test_post_activation_rollback_restores_prior_previous_known_good_pointer`; `test_unknown_or_conflicting_material_is_retained`; `test_missing_state_requires_explicit_initialization_and_existing_material_is_not_adopted`; `test_real_pinned_image_prebuilt_start_and_fresh_identity_health`; `test_real_pinned_legacy_custody_anchor_uses_inherited_entrypoint` (5/5) | 2.186s | 88.499s |
| Coordinator ([job 18981731544](https://gitlab.com/tilo4/ClashCookies/-/jobs/18981731544)) | `test_real_coordinator_reconciliation_and_interrupted_rollback`; `test_real_coordinator_subprocess_termination_at_journal_boundaries`; `test_real_coordinator_failed_rollback_recovers_with_same_authority`; `test_real_coordinator_three_successive_activations_and_subsequent_rollback` (4/4) | 729.005s | 817.958s |
| Migration baseline ([job 18981731545](https://gitlab.com/tilo4/ClashCookies/-/jobs/18981731545)) | `test_real_existing_schema_baseline_and_repeated_deployment`; `test_real_docker_historical_failure_and_rename_idempotence` (2/2) | 10.675s | 104.779s |
| Migration rollback/interruption ([job 18981731546](https://gitlab.com/tilo4/ClashCookies/-/jobs/18981731546)) | `test_real_public_lifecycle_incompatible_rollback_reaches_migration_boundary`; `test_real_public_lifecycle_migration_interruption_reconciles` (2/2) | 764.558s total (381.809s + 382.749s) | 854.031s |
| Migration activation/restart/rollback ([job 18981731547](https://gitlab.com/tilo4/ClashCookies/-/jobs/18981731547)) | `test_real_public_lifecycle_migration_activation_restart_code_only_and_rollback` (1/1) | 1042.344s | 1130.711s |

Pipeline #3200385374 used `CI_PIPELINE_SOURCE=api`; it verified the temporary diagnostic path and was not full MR validation. That API path is now retired. The regression that stopped the first final MR pipeline (#3200596294 at `a39c3fd9`) was in `tests/test_gitlab_verify.py`: its rule evaluator rejected the temporary `=~` feature-branch expression as unsupported syntax, producing 14 subtest failures. The GitLab CI configuration itself parsed; removing the temporary remote mode removed that expression and all API/web workflow rules. Regression coverage now asserts API pipeline source is not selected.

Changes to `docs/ci-cd-plan.md` select the full standard profile and mandatory lifecycle verification. For MR events targeting `dev`, `verify-review`, selector, artifact builder, and all five required lifecycle jobs are selected automatically. The project API confirms `only_allow_merge_if_pipeline_succeeds=true` and `allow_merge_on_skipped_pipeline=false`. The latest full MR pipeline at the time of this record was failed, so MR !7 remains blocked pending a successful full MR pipeline. Its successful diagnostic predecessor at `d416fcc0` is an API pipeline at an older SHA and no longer can be created by the repository workflow.

The clean-guest regressions in `test_runtime_build_dependencies.py` are included by full-profile `python3 -m unittest discover -s tests -p 'test_*.py'`; their Windows-only skip guard is false on Linux. The `ci_skip_branch_pipelines_for_mrs` project setting is currently false. GitLab documents that it affects only push-triggered branch pipelines, not API pipelines. It is unnecessary for feature branches here because `workflow:rules` does not create feature push pipelines; enabling it globally could suppress the protected `dev` push validation while `dev` is the source of a promotion MR. Protected validation remains on `dev`/`main` push and schedule sources. [GitLab skip-branch setting behavior](https://docs.gitlab.com/ci/pipelines/settings/).

The project’s `ci_pipeline_variables_minimum_override_role` is currently `owner`. The old API diagnostic mode required a pipeline variable and is gone, so a temporary relaxation is no longer needed. Audit-event access returned HTTP 403, so the original pre-diagnostic value could not be confirmed. An owner should compare the current `owner` value with the project’s original setting and restore it if it had been made less restrictive; no setting was changed in this task.

Remaining optimization opportunities are limited to measuring more runs before changing the unchanged single-slot runner configuration, balancing groups if activation becomes a bottleneck, and reducing repeated per-guest database seeding or image pulls without sharing mutable state. Phase 4A does not implement these optimizations. The actual full application-container shutdown and real Discord gateway disconnect/recovery remain mandatory Phase 5 release gates.
