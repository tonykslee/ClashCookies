@AGENTS.md
@docs/core-priorities.md
@docs/ai-development-workflow.md

## Claude Code adapter

The imports above are the startup set; load anything else through the AGENTS.md routing table. The canonical documents govern. Keep only Claude-specific notes here.

- At the start of a task run `git fetch origin dev` once, report `dev@<short SHA>`, the branch and commits behind, and read the `origin/dev` version of any imported file that differs. If the fetch or the canonical instructions cannot be read, report it and stop before implementation.
- You are the assigned coding agent, so instructions addressed to Codex apply to you. ChatGPT's reviewer role and standing authorizations do not transfer.
- `scripts/commit-feature.sh` replaces Claude Code's built-in commit and MR procedure. Do not substitute `git commit`, `git push` or a CLI that creates merge requests.
- Treat cloud sessions as local-only unless the owner directs otherwise.
- Publish cloud feature work from a `feature/*` branch (`scripts/start-feature.sh` creates one): tested-tree reuse admits no other prefix, so a `claude/*` branch reruns full CI on the `dev` push. If a session is assigned a `claude/*` branch for feature work, ask the owner to approve a `feature/*` one before the first push. Do not rename a published branch or widen the allowlist.
- Do not rename or delete branches, or switch away from another task's unfinished branch. Preserve all uncommitted work.
- Keep Claude Desktop worktrees off: work in this slot's clone.
- Run repository scripts and Git through Git Bash. Commands for the owner follow the Windows CMD rules in the workflow details.
- Do not run `scripts/codex-task.sh` or `scripts/load-context.sh`; they dump whole documents.
- Do not save repository policy to auto memory.
