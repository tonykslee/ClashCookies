# ClashCookies — Core priorities

## Mission

Deliver reliable, practical Dusk functionality that satisfies the owner's actual intent with minimal unnecessary complexity and cost.

## Hard constraints

- AI development expenditure: **$20/month maximum**. No extra paid usage or subscription without explicit owner approval.
- Production VPS base expenditure: **$10/month maximum** for the replacement VPS. Existing DigitalOcean base cost is $6/month. For migration [#2273](https://github.com/tonykslee/ClashCookies/issues/2273), the owner approved **up to one month of overlap at $16/month combined base cost** on 2026-12-07. Taxes, add-ons, backup costs and purchase authorization remain subject to checkout review. No further paid infrastructure, extended overlap or spending increase without explicit owner approval.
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

Higher priorities guide tradeoffs; mandatory safeguards remain binding. Prefer verified evidence, one authoritative policy location and executable regression safeguards. Avoid speculative abstractions and unrelated refactoring. Surface material conflicts involving scope, architecture, authorization or budget. Passing CI alone does not prove the objective. Define observable acceptance criteria before implementation and verify the requested outcome from the relevant consumer's perspective. The [canonical workflow](ai-development-workflow.md#3-verification-and-completion) defines completion states and risk-based verification.

See [agent entry](../AGENTS.md), [workflow](ai-development-workflow.md), [engineering standards](engineering-standards.md) and applicable [architecture contract](architecture-contract.md) sections.
