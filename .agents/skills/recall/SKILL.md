---
name: recall
description: "Reconstruct recent repository work from current context and shared project records, then hand back a tight current-state brief. Use for 'recall my work on X', 'catch me up', 'what have I been working on', 'where did I leave off', before starting or resuming work."
disable-model-invocation: true
---

# Recall

**Before you start or resume work, you rebuild the user's recent working context and hand back a tight capsule of where things stand now and what to do next.**

Keep it tight and on-topic. Read only what the in-scope threads need, then stop.

Use the current conversation and the shared repository record: source control, GitHub Issues/PRs and relevant repository documents. Do not search local chat transcripts, other projects, private chats, or external error trackers unless the user explicitly supplies and authorizes those sources.

1. Classify the request, then route it to the appropriate repository skill or provide a concise work summary. Recall reconstructs current task context before work resumes. If the user already gave you a full state capsule (paths, branch, the change), use it and skip the mining.
2. Lock the scope before searching. Pin the window ("recent" is a real range, default the last 7 days), the topic if named, and the workspace (default the active one. Never read another project's transcripts without being asked). State the scope back. Never quietly turn "all" into "recent N".
3. Use the current conversation and any state capsule the user supplied. Do not mine transcript history or delegate by default.
4. Sweep relevant repository files and GitHub Issues/PRs directly. Report unavailable sources as unknown; do not infer their contents.
5. Verify against live state. Take the PRs, branches, and tickets that the mining and the sweep surfaced and check them with `git` and `gh`. When the answer hinges on what an agent actually did, rely on available repository artifacts and records; state what cannot be established.
6. Write the brief to the contract below. Group by thread. Stay on the named topic.

## Output contract

Lead with the capsule, then the thread status, then the problems, then the next move. Deeper detail goes below or gets cut.

- **Capsule.** At most 5 bullets. What this work is and where it stands overall.
- **Threads.** One line each, prefixed with exactly one status tag: `[merged #N]`, `[open PR #N]`, `[in flight <branch>]`, `[verified, uncommitted]`, `[reverted #N]`, or `[planned, not started]`. A thread with no tag is not done yet, so tag it.
- **Problems.** At most 5, the recurring ones. Include the symptoms users keep reporting and any fix that shipped and was reverted, so the next attempt starts where the last one failed.
- **Next move.** The single most useful next action, concrete.

An adjacent feature or ticket stays out unless it blocks this one. When the capsule and thread lines outgrow a screen, cut detail before you cut threads. Write the brief through the **unslop** skill, cite repository findings by path, commit, PR or issue, and sanitize private context before any public output.

**Reply:** the brief, to the contract above.
