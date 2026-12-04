# ClashCookies — Engineering standards (task-specific)

Read relevant sections for changed behavior. [Priorities](core-priorities.md) govern tradeoffs; [architecture contract](architecture-contract.md) governs state ownership and invariants; [workflow](ai-development-workflow.md) and [details](ai-development-details.md) govern validation and publication.

2) Bot architecture expectations
- Preserve clear service boundaries:
  - command layer
  - domain/services
  - persistence (Prisma)
  - integrations (Discord, CoC, points site, sheets)
  - background schedulers/pollers
- Favor single ownership of state (no duplicate source-of-truth fields).
- Preserve active-vs-mirror runtime ownership:
  - active instances own upstream polling and schedulers
  - mirror instances only run guarded snapshot sync
- Prefer deterministic, idempotent flows for war events, mail, notify posts, reminders, and tracked messages.


3) Dependencies and runtime safety
- Introduce new dependencies only when justified.
- Prefer existing helpers/services before adding new abstractions.
- Keep the established production startup and deployment workflow stable; the legacy `start:runtime` applies `prisma migrate deploy` before the bot starts. Preserve health endpoints, command registration, and scheduler boot.
- Preserve current droplet deployment assumptions unless intentionally migrating again:
  - yarn-based container start
  - dependency-cache guard
  - localhost-only ops surfaces by default
- Highlight operational risks when schema, deployment, or runtime assumptions change.
- For migration-bearing releases through the original wrapper, verify representative existing-schema compatibility, backup recovery, production singleton and health behavior, and explicitly authorize the migration/restart. A code rollback does not undo committed migrations. The withdrawn broker/VM adapter is not a prerequisite for use of the existing deployment workflow.

4) Database design
- Use normalized tables over fragile JSON blobs for core logic.
- Add indexes for hot query paths and polling loops.
- Keep migrations backward-safe and explicit.
- Include pragmatic backfill/repair strategy when schema ownership changes.
- Avoid nullable/duplicate ownership fields unless intentionally transitional.

5) API/web call efficiency
- Minimize duplicate CoC, points.fwafarm, and FWAStats calls.
- Prefer cache/reuse and DB-backed reads for repeated command rendering.
- Make expensive operations explicit (`force` commands) rather than default behavior.
- Keep polling loops bounded and efficient.

6) Telemetry and observability
- Instrument key command, poller, and scheduler paths with actionable logs and telemetry rollups.
- Track API/web/cache sources and key job durations.
- Keep error paths informative (include context and reason codes).
- Keep `/livez` and `/healthz` cheap and side-effect free.
- Keep internal telemetry docs and the external droplet observability runbook aligned.

7) Unit testing requirements
- Add/update tests for all behavior changes, especially:
  - war transitions
  - idempotency guards

## Testing and quality

Use deterministic isolated tests for all behavior changes, especially war transitions, idempotency, command coverage, parsing/validation and scheduler behavior. Follow the canonical workflow's targeted local versus full CI policy (not a blanket full local suite requirement). Add descriptive concise purpose-oriented function-level comments for all functions. Reuse helpers, refactor duplicated business rules within scope, keep implementations efficient and traceable.

## Documentation and discoverability

Update README for every user-facing feature or major architecture/runtime/platform change. Keep setup, deployment and observability runbooks accurate when migrations, scheduler ownership or health endpoints change. Update architecture contract and project brain when ownership/runtime flows change. Always update /help, permission targets for new commands/subcommands, command references, docs/commands.md and command coverage tests as applicable. Call out architectural drift/conflicts and obtain approval before changing invariants.
