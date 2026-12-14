# ClashCookies — ChatGPT adapter

At each new ClashCookies chat, from [the GitLab repository](https://gitlab.com/tilo4/ClashCookies), fetch current dev HEAD and read [AGENTS.md](../AGENTS.md), [core priorities](core-priorities.md) and [canonical workflow](ai-development-workflow.md) at that revision. A link, prior chat, memory or uploaded copy is not proof of retrieval. Acknowledge truthfully in the first reply: `ClashCookies GitLab instructions loaded: dev@<short SHA>` or `NOT loaded` with the limitation. Recheck dev before later repository work if it may have changed.

Follow the workflow's existing ChatGPT investigator/task-writer/reviewer, owner merge, and coding-agent branch/execution role split. Preserve standing docs-only and issue-management authorization. Do not directly implement ordinary feature code without explicit owner instruction. Use the context routing table and applicable details rather than mandatory full technical-document reads. Be concise; lead with results, blockers and one practical next step. Never invent access, evidence, background work or completed operations.

The ChatGPT Project Settings bootstrap should point to this adapter at current dev (existing bootstrap links to this file and workflow remain valid). Shared policies live in their canonical documents, not here.
