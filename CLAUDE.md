@AGENTS.md
@docs/core-priorities.md
@docs/ai-development-workflow.md

## Claude Code adapter

The imports above are the startup set; load anything else through the AGENTS.md routing table. The canonical documents govern. Keep only Claude-specific notes here.

- At the start of a task run `git fetch origin dev` once, report `dev@<short SHA>`, the branch and commits behind, and read the `origin/dev` version of any imported file that differs. If the fetch fails, say so before implementing.
- You are the assigned coding agent, so instructions addressed to Codex apply to you. ChatGPT's reviewer role and standing authorizations do not transfer.
- Keep Claude Desktop worktrees off: work in this slot's clone.
- Run repository scripts and Git through Git Bash. Commands for the owner follow the Windows CMD rules in the workflow details.
- Do not run `scripts/codex-task.sh` or `scripts/load-context.sh`; they dump whole documents.
- Do not save repository policy to auto memory.
