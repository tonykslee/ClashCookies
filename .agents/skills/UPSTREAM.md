# SK1 upstream skill provenance

These repository skills were copied from the pinned sources below. Preserve the upstream names and instructions unless a local adaptation is stated in the skill or below. Each Claude adapter under `.claude/skills/<name>/SKILL.md` points to the authoritative `.agents/skills/<name>/SKILL.md`.

- P-Stack: [cursor/plugins/pstack at `65f7ce609b20660d4aee5dd5bd748df433459a0c`](https://github.com/cursor/plugins/tree/65f7ce609b20660d4aee5dd5bd748df433459a0c/pstack). MIT, Copyright (c) 2026 Lauren Tan; see [LICENSE.pstack](LICENSE.pstack).
- Pocock: [mattpocock/skills at `4cf254eb8ad1036500595515332f8b3030c25cce`](https://github.com/mattpocock/skills/tree/4cf254eb8ad1036500595515332f8b3030c25cce). MIT, Copyright (c) 2026 Matt Pocock; see [LICENSE.mattpocock](LICENSE.mattpocock).
- Anthropic: [claude-plugins-official at `c9308d8f85c0dd11919e9c9620743e5246980241`](https://github.com/anthropics/claude-plugins-official/tree/c9308d8f85c0dd11919e9c9620743e5246980241/plugins/frontend-design/skills/frontend-design). `frontend-design` is copied byte for byte from `plugins/frontend-design/skills/frontend-design/SKILL.md`; its Apache License 2.0 is retained as [frontend-design/LICENSE.txt](frontend-design/LICENSE.txt).
- Noodle comparison source: [poteto/noodle at `82d2921c52370f23f29086de81ccfb600939c037`](https://github.com/poteto/noodle/tree/82d2921c52370f23f29086de81ccfb600939c037). No Noodle scheduler or skills were copied.

| Local skill | Pinned upstream path |
| --- | --- |
| `in-your-own-words`, `create-verification-skill`, `maintain-verification-skill`, `architect`, `recall`, `sharpen` | `pstack/skills/<name>/SKILL.md` |
| `grill-me`, `grilling` | `skills/productivity/<name>/SKILL.md` |
| `grill-with-docs`, `domain-modeling`, `to-spec`, `to-tickets`, `diagnosing-bugs`, `retro`, `codebase-design`, `prototype` | `skills/engineering/<name>/SKILL.md` |
| `tdd`, `code-review` (already in this PR) | `skills/engineering/<name>/SKILL.md` |
| `implement-spec` | `skills/engineering/implement-spec/SKILL.md` |
| `frontend-design` | `plugins/frontend-design/skills/frontend-design/SKILL.md` |

The supporting upstream files referenced by `create-verification-skill`, `domain-modeling`, `codebase-design`, `prototype`, `tdd`, and `code-review` are kept beside their skill bodies.

## Small repository adaptations

- Verification-skill authoring and maintenance use `.agents/skills/<name>` as the canonical body and `.claude/skills/<name>` as the Claude Code pointer; they preserve the existing guarded verification harness and owner gates.
- `grilling` looks up repository facts directly. Agent delegation is only used when separately authorized.
- `recall` uses the current conversation, the requested repository, GitHub Issues/PRs and repository documents. It does not read private chat transcripts, other projects, error trackers, or other personal sources. Delegation is not implicit.
- `architect` uses its two-shape comparison without invoking the unprovided `arena` skill by default.
- `codebase-design` uses alternate designs sequentially by default; its upstream parallel subagent procedure requires explicit delegation authorization.
- `diagnosing-bugs` keeps the feedback-loop method; its optional human-in-the-loop shell template is omitted and deferred because it would add new executable tooling.

## Overlap choices and deferred candidates

- Debugging: Pocock `diagnosing-bugs` is the included implementation; Noodle debugging is deferred.
- Testing: Pocock `tdd` is retained from the first PR; Noodle testing is deferred.
- Quality review: Pocock `code-review` is retained from the first PR; Noodle quality is deferred.
- Reflection: Pocock `retro` is included; P-Stack `reflect` and Noodle reflection are deferred to keep one implementation.
- P-Stack `interrogate` is deferred because it requires the unrequested `arena` skill, four parallel agents and worktree fan-out.
- P-Stack `show-me-your-work` is deferred because its upstream skill requires a new executable logging helper and committed trail workflow.
- `prototype` is included from Pocock's standalone skill. P-Stack's similarly named item is only a poteto-mode playbook and is not copied.

This update adds the pinned `implement-spec` skill and a focused local integration test-preservation check. It does not add an external plugin, scheduler or production repair.
