# Contributing

The canonical repository is https://github.com/tonykslee/ClashCookies (`origin`). Feature branches merge into `dev`; `dev` is promoted to `main`. Keep GitLab available as a recovery source until a GitHub production release is verified.

1. `bash ./scripts/start-feature.sh "short description"`
2. Implement, validate, and stage files by path.
3. `bash ./scripts/commit-feature.sh`

Before making changes, please review:

- docs/ai-development-workflow.md (canonical AI-assisted development and PR review workflow)
- docs/project-brain.md
- docs/architecture-contract.md
- docs/core-priorities.md

These documents define architectural constraints and development workflow expectations for this project.
