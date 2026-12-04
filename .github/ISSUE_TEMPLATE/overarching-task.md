---
name: Overarching task
about: Agree scope, acceptance criteria, milestones and stop conditions before implementation.
title: ""
labels: ""
assignees: ""
---

## Original objective
Preserve the owner's original wording, then state the actual user problem and why now.

## Expected behavior and requirements
- [ ] Observable user outcome or required behavior

## Current behavior and evidence
Verified facts, reproduction, relevant code or observed evidence; distinguish assumptions.

## Non-goals
- Explicitly excluded work

## Constraints and authorization
Existing architecture, compatibility, data ownership, safety and approval boundaries. Issue creation does not authorize code merge or production operations.

## Acceptance criteria / definition of done
- [ ] Concrete acceptance scenarios (inputs, expected outputs, edge cases)
- [ ] Relevant regression evidence and required exact-head CI
- [ ] Operational verification when required by the objective

## Milestones and linked work
For a small task, keep one issue and one PR. For independently scoped slices, attach native sub-issues and relevant blocking dependencies. Identify the active slice and link each PR; keep parent criteria authoritative.

## Stop conditions
Stop for material scope expansion, newly required subsystems, repeated unsuccessful corrections, unavailable evidence or authorization, or a design that no longer meets the original objective. Record options and obtain owner agreement before changing scope.

## Decisions and scope changes
Record agreed decisions, date, rationale and owner approval. Label unresolved proposals and blockers; preserve history in comments.

## Progress and evidence
Record exact PR/head SHA, targeted validation, required CI, verified criteria, remaining blockers and next step in checkpoint comments. Distinguish merged, deployed, and operationally verified. Close only when agreed criteria are verified or owner explicitly cancels.
