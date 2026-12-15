## Release Summary
- Release version: `vX.Y.Z`
- Base: `dev` -> `main`
- Objective: Promote vetted staging changes to production

## Included Changes
- Link this section to the release notes format in `docs/release-notes-template.md`.
- Keep entries user-facing and grouped by theme.

## Validation Evidence
- [ ] Changes were tested in staging Discord server
- [ ] Required CI checks passed
- [ ] Railway deployment status is healthy for staging path

## Operational Notes
- Required env var updates in production:
  - `None` or list keys only (no secret values)
- Migration or data changes:
  - `None` or describe

## Post-Merge Steps
- [ ] Check the required GitHub Actions results for the new `main` commit.
- [ ] Open an MR from `main` to `dev` to synchronize history. If `dev` advanced, create an owner-coordinated synchronization branch from verified `origin/main` and merge current `origin/dev` into it, then publish an MR targeting `dev`.
- [ ] Review current-head CI and confirm `main` is an ancestor of `dev` after the synchronization MR merges.
- [ ] Record release notes and any separately authorized release actions.
