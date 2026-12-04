# #2247 core documentation preservation audit

Baseline: [dev@1681f1f](https://github.com/tonykslee/ClashCookies/commit/1681f1fbba837448782844641cbac85785ca36cc). Original five general documents: 1,208 lines, 24,727 whitespace-delimited words, 196,776 UTF-8 bytes; observability adds 6,605 words. These are context-size proxies, not token measurements.

## Source-to-destination review

| Baseline source / section | Destination / decision |
| --- | --- |
| ChatGPT instructions §1, §5 and maintenance | adapter + AGENTS startup and workflow; live dev revision, truthful acknowledgment, CMD details retained |
| ChatGPT §2 overarching scope, roles, owner branch, handoff, publication, review, merge | workflow §§1–3 and details issue/publication/review; no authority change |
| ChatGPT §3 docs approval, issue metadata and freshness | workflow §2 and exact details freshness exception; existing hooks untouched |
| ChatGPT §4 safety, architecture, economy, operational and showcase | AGENTS invariants, workflow §4, architecture unchanged, details economy/operations/showcase |
| Old workflow lines 3, 27, 81 | deployment procedure reference, release authorization and recovery checks retained in details; old NO-GO treated as dated not current evidence |
| Old workflow 10–17, 126–134 | adapter, AGENTS routing, workflow scope/efficiency, details source/reporting; full technical startup superseded |
| Old workflow 21–60 | exact issue/branch/publication/review/autonomy mechanics retained in details, concise workflow summaries |
| Old workflow 62–81 | exact showcase, screenshot lifecycle, proportional validation, ledger concurrency, existing-schema DB and release recovery retained in details |
| Old workflow 83–112 | exact CMD/Bash, access limitations, read-only discovery, CI OOM diagnosis, backup boundaries, SSH/tunnel/recovery and historical simulator retained in details |
| Old workflow 114–124 | exact economy/transfer/evidence/privacy/append-only correction boundaries retained in details; routing requires roadmap/diagnostics |
| Core priorities 1–19 | Git mechanics and approvals already in workflow/details; deployment in deployment docs |
| Core priorities 21–69 | engineering standards task-specific, architecture invariants unchanged; no new dependencies by default, DB/cache/polling/telemetry requirements retained |
| Core priorities 70–111 | deterministic regression tests, comments/reuse, README/help/permissions/docs, conflict stop in standards/workflow/AGENTS; local full suite ambiguity resolved in favor of existing canonical targeted default |
| Project brain | domain content retained, startup mandate removed, incorrect automatic deploy statement replaced, staging caveat and historical labels added |
| Architecture contract, observability, deployment and runbooks | unchanged, selectively loaded; domain ownership and operational safeguards preserved |
| Issue template | original wording, expected behavior, evidence and concrete scenarios added; scope and authorization retained |

## Deployment source cross-check

At baseline, [runtime-artifact.yml](https://github.com/tonykslee/ClashCookies/blob/1681f1fbba837448782844641cbac85785ca36cc/.github/workflows/runtime-artifact.yml#L1268) publishes a validated non-authoritative main-push candidate handoff; its SSH integration tests are disposable, not production deployment. [deploy-prod.yml](https://github.com/tonykslee/ClashCookies/blob/1681f1fbba837448782844641cbac85785ca36cc/.github/workflows/deploy-prod.yml) is workflow_dispatch only, checks main and exact approved SHA, invokes SSH with pinned wrapper/adapter/dispatch parity. [deploy-prod.cmd](https://github.com/tonykslee/ClashCookies/blob/1681f1fbba837448782844641cbac85785ca36cc/scripts/deploy-prod.cmd) calls deploy_prod.py, which checks exact successful main CI and artifact runs and revision allowlists. [First-release runbook](../runbooks/production-immutable-first-release.md) confirms separate candidate and activation authorization. Staging workflow is manual only, not proof of staging existence. Owner reports latest dev deployed; no live VM/backup verification performed. Historical NO-GO and backup statements are not current state. No script/runtime changes.

## General startup size

AGENTS, priorities, workflow and ChatGPT adapter total 1517 whitespace-delimited words, 12769 UTF-8 bytes and 101 lines at the first PR head; relevant task context is additional. No actual token or billing measurement.

## Remaining validation

Review exact PR diff, links, required CI and mergeability; confirm startup size after rewrite and compatibility with owner-managed ChatGPT Project Settings. No measured token reduction or first-pass improvement until representative task trial. Further domain extraction deferred unless useful; no safety requirement is intentionally retired. Existing authority split remains unchanged.
