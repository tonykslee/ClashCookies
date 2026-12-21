# ClashCookies agent entry point

Dusk provides reliable FWA/CWL and alliance tooling for Discord. Deliver the owner's actual observable objective with the smallest complete, reliable change.

## Start here

Read [ranked priorities](docs/core-priorities.md) and [canonical development workflow](docs/ai-development-workflow.md). Use the current task issue, exact repository revision, relevant code and tests. The [ChatGPT adapter](docs/chatgpt-project-instructions.md) applies to ChatGPT only. Do not load every technical document by default.

## Universal invariants

- Respect owner authorization, security, privacy, data integrity and the budget ceilings in priorities. Never assume access, privileges, production state or successful checks.
- Preserve one authoritative state owner; active runtime owns polling/writes, mirror only guarded snapshot sync. Preserve existing behavior, deterministic/idempotent delivery, DB-first hot paths and bounded queries/polling. Unknown or conflicting evidence stays UNKNOWN.
- Do not silently expand scope, redesign architecture, weaken tests, bypass hooks, expose secrets or private Discord data, or perform unauthorized production, currency, migration, backup or deployment operations. Surface material conflicts.
- Distinguish proposed, agreed, implemented, tested, merged, deployed and production-verified. CI alone is not acceptance.
- Define observable acceptance criteria before implementation; call work verified only with evidence that the intended consumer behavior works. Prefer deterministic checks for recurring failures and state pending or blocked verification explicitly. See the canonical [verification workflow](docs/ai-development-workflow.md#3-verification-and-completion).

## Context routing (load affected sections and dependencies)

| Task | Read before design/edit |
| --- | --- |
| Any behavior change | Relevant [architecture contract](docs/architecture-contract.md) ownership map and affected sections; relevant [project brain](docs/project-brain.md) domain context; [engineering standards](docs/engineering-standards.md) applicable sections |
| FWA wars, points, feeds, sync, membership/streaks, CWL, reminders | Architecture contract and project brain sections covering the actual owners, evidence and consumers; relevant tests and issue |
| Commands, embeds, permissions | Relevant [command reference](docs/commands.md), standards and [showcase policy](docs/feature-showcase/README.md); check interaction privacy and shared renderers |
| Economy or alliance transfers | [Economy roadmap](docs/roadmaps/dusk-economy.md), [reward evidence](docs/diagnostics/dusk-reward-evidence.md), [historical simulation](docs/diagnostics/dusk-historical-earnings-simulation.md), newer relevant diagnostics and [workflow details](docs/ai-development-details.md) economy section |
| Runtime, schedulers, telemetry, migration | Relevant architecture, [observability](docs/observability.md), engineering standards and workflow details validation/operations sections |
| Deployment, VM, backup, production data | [Deployment](docs/deployment.md), applicable runbooks, [backup roadmap](docs/roadmaps/production-backup-readiness.md), workflow details operations section; verify actual evidence and authorization |
| Coordinating parallel implementation or a dev merge queue | [Parallel integration and merger handoff](docs/ai-development-workflow.md#parallel-integration-and-merger-handoff) and [handoff details](docs/ai-development-details.md#merger-handoff-checkpoint) |
| Git, publication, CI, screenshots, Windows tooling | Applicable [workflow details](docs/ai-development-details.md) sections before action; [GitHub restoration checkpoint](docs/github-restoration.md) for current provider/release gates; [CI/CD plan](docs/ci-cd-plan.md) is historical GitLab recovery evidence |

Architecture contracts govern intended invariants, issues govern scoped outcomes, code/tests and observed evidence establish actual behavior. History is context, not current authority. Expand retrieval when cross-domain dependencies, ambiguity or risk warrant it. Never infer that an unread relevant contract is satisfied.
