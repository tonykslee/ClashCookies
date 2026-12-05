# ClashCookies — Core priorities

## Mission

Deliver reliable, practical Dusk functionality that satisfies the owner's actual intent with minimal unnecessary complexity and cost.

## Hard constraints

- AI development expenditure: **$20/month maximum**. No extra paid usage or subscription without explicit owner approval.
- Droplet expenditure: **$6/month maximum**. No upgrade or additional paid infrastructure without explicit owner approval.
- Prefer existing resources; report budget conflicts rather than silently sacrificing safety or correctness. Do not claim a subscription guarantees sufficient usage.

## Ranked priorities

1. **Safety and authorization:** security, privacy, data integrity and owner approval boundaries.
2. **Functional correctness:** actual requested user-visible outcome.
3. **Reliability:** preserve existing behavior, state ownership and regression protection.
4. **Simplicity:** smallest complete, maintainable solution; reuse existing systems.
5. **Efficiency:** minimize AI context and rework, runtime resources, API and database calls.
6. **Observability:** make important behavior and failures diagnosable.
7. **Documentation accuracy:** keep authoritative rules and user-facing references current.
8. **Development speed:** minimize delivery time and owner intervention without compromising higher priorities.

Higher priorities guide tradeoffs; mandatory safeguards remain binding. Prefer verified evidence, one authoritative policy location and executable regression safeguards. Avoid speculative abstractions and unrelated refactoring. Surface material conflicts involving scope, architecture, authorization or budget. Passing CI alone does not prove the objective.

See [agent entry](../AGENTS.md), [workflow](ai-development-workflow.md), [engineering standards](engineering-standards.md) and applicable [architecture contract](architecture-contract.md) sections.
