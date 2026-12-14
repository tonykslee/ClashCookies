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

