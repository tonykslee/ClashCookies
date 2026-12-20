# Provenance

Adapted from P-Stack `create-verification-skill` in [cursor/plugins at 65f7ce60](https://github.com/cursor/plugins/tree/65f7ce609b20660d4aee5dd5bd748df433459a0c/pstack/skills/create-verification-skill), MIT, Copyright (c) 2026 Lauren Tan. No upstream text or helper is copied. The generator was used as a method and not installed.

| Upstream | Here | Why |
| --- | --- | --- |
| Writes to `.cursor/skills/verify-<app>/` | One body in `.agents/skills`, a pointer in `.claude/skills` | Codex and Claude Code, one instruction source |
| Launch the real app and drive it as a user does | Existing real-PostgreSQL scenario | A live bot needs Discord and Clash of Clans access that is not authorized |
| Feature map of 3-5 features | One scenario, no map | Pilot; grows with actual work |
| Doctor step | The harness's server identity check | Already exists and fails closed |
| May add missing scaffolding | No edits; report BLOCKED | Verification only |
| Keep evidence after cleanup | `verify-dusk-evidence/*.log` (git-ignored) | Same rule; local only |

Explicit invocation only: `agents/openai.yaml` for Codex, `disable-model-invocation` for Claude Code.
