# Dusk Defense Weight Lab — inactive static handoff

`ops/weights` is a browser-local what-if calculator for selected, user-declared defense copies at Town Hall 17–19. It does not call Dusk APIs, read player accounts, store inputs, or make external runtime requests. It has no login, ads, analytics, or game art.

## Supported catalog and limits

| Defense | TH17 → TH19 supported levels | Maximum copies at TH17 / TH18 / TH19 | Supported action |
| --- | --- | --- | --- |
| Air Defense | tracked 14–17 (max 15 / 16 / 17) | 4 / 4 / 5 | Upgrade existing copies |
| Hidden Tesla | tracked 15–18 (max 16 / 17 / 18) | 5 / 5 / 5 | Upgrade existing copies |
| X-Bow | tracked 11–14 (max 12 / 13 / 14) | 4 / 4 / 4 | Upgrade existing copies |
| Multi-Archer Tower | tracked 2–5 (max 3 / 4 / 5) | 3 / 3 / 3 | Upgrade existing copies |
| Multi-Gear Tower | tracked 1–4 (max 2 / 3 / 4) | 1 / 1 / 1 | Upgrade existing copies |
| Ricochet Cannon | tracked 2–5 (max 3 / 4 / 5) | 3 / 3 / 3 | Upgrade existing copies |
| Builder’s Hut | tracked 6–9 (max 7 / 8 / 9) | 5 / 5 / 5 | Upgrade existing copies |
| Spiky Tower | 1 → 2 (TH19) | 0 / 0 / 2 | Build level 1; upgrade one level |
| Firecracker Tower | 1 → 2 (TH19) | 0 / 0 / 2 | Merge only; upgrade existing copies |

The level bands shown are selected upgrade paths through TH19 plus the previous Town Hall’s max level; lower starting levels are unavailable in this version. The seven TH19 defense max levels come from Supercell’s Nov. 16, 2026 release notes. Per-level static numbers and TH prerequisites are selected rows from the captured processed static data. Each catalog record carries a dated source snapshot version and an item-specific ClashMasters page. Copy caps are cross-checked with ClashRecord’s [TH17](https://www.clashrecord.com/max-levels/th17), [TH18](https://www.clashrecord.com/max-levels/th18), and [TH19](https://www.clashrecord.com/max-levels/th19) building tables; TH19 adds a fifth Air Defense, from four. Build actions for those seven defenses remain disabled: the calculator only upgrades relevant copies declared by the visitor.

The Firecracker Tower is merge-only. Official notes specify a max level 21 Archer Tower plus max level 7 Scattershot. Inputs are limited to two declared candidate copies per input type, and the simulator enforces `existing Firecracker copies + merged copies ≤ 2`. These candidate counts are explicitly not a check of every Archer Tower or Scattershot in a village. Starting inventory for all modeled types is checked against the chosen Town Hall’s verified copy cap, levels, and upgrade availability. This is not a full village validator.

## Facts, sources, and release gate

Static values originate from `tonykslee/Gaming-Progression-Tracking` snapshot `clash-of-clans/weight-data/snapshots/2026-11-23-clashy-71ed75d6.json`, blob `89b0a0e7d3bc425deccf298eadca533cf5f3dd30`. The upstream is `ClashKingInc/clashy.py` processed `coc/static/static_data.json`, blob `71ed75d6d186171c79a9d9061dbd32fdc4635bea`, captured 2026-11-23. The tracker repository is private; its historical snapshot is not publicly inspectable. The package carries only the selected numeric rows required for supported actions, not the full snapshot or account records. The upstream data has not been independently extracted from Supercell’s CDN. `null` is unavailable data, never zero.

Cross-checks: [Supercell’s TH19 release notes](https://supercell.com/en/games/clashofclans/blog/release-notes/the-clash-of-titans-update-is-rolling-out/) for TH19 levels, Spiky Tower limits, and Firecracker merge; [ClashMasters’ Town Hall level table](https://clashmasters.app/max-levels/th19/) and dated item pages embedded in [`weight-data.mjs`](weight-data.mjs) for TH17–19 level eligibility; ClashRecord’s [TH17](https://www.clashrecord.com/max-levels/th17), [TH18](https://www.clashrecord.com/max-levels/th18), and [TH19](https://www.clashrecord.com/max-levels/th19) tables for per-TH copy caps. Verification date: 2026-12-24. Source fact ownership/redistribution terms are not established here. **Before public activation, the owner must review the right to publish these derived numeric rows and review Supercell’s current [Fan Content Policy](https://supercell.com/en/fan-content-policy/).** This is a release gate; the input snapshot is not represented as public or licensed for redistribution.

The pinned [ClashKingAssets catalog commit](https://github.com/ClashKingInc/ClashKingAssets/tree/6da8ce864afe2b4510d3342e1c7374e48d7f5a49) is in a repository whose `LICENSE` is GNU GPL v3 (not MIT). That repository license does not establish ownership or redistribution permission for underlying Supercell game names/data. Weight Lab keeps selected values only and makes no MIT or upstream-rights claim; owner rights/policy review remains a release gate before the static data or expanded contribution schema is published.

## Weight estimate

The exact output is the net change in covered static `StrengthWeight` rows. It is not visible war weight and does not represent the whole village. A second, separately labeled range applies the exploratory `0.07–0.12 × covered static delta` sensitivity to a measured visible defensive war-weight anchor. It is not validated or calibrated for TH19, is not a confidence interval or guarantee, and is rounded to roughly 1,000. If the static delta is zero, the shown range equals the exact baseline. The baseline and goal accept integers from 1 to 10,000,000. Goal gap is only a distance from the entered number; it does not imply CWL placement.

## Local preview and verification

From the repository root:

```sh
python3 ops/weights/preview.py
```

Open `http://127.0.0.1:8766/`; stop with Ctrl-C. The preview serves only the seven static allowlisted paths, GET and HEAD, with restrictive browser security headers.

For the isolated import prototype only, open `http://127.0.0.1:8766/?local-import-preview=1`. This flag is accepted only on localhost loopback; it does not enable imports on `weights.duskhq.xyz`. The prototype reads a selected file or pasted JSON in the current page and does not send, store, or retain the raw export. It maps only the supported defense inventory and leaves measured visible weight manual. Public import is gated until the separately approved contribution flow can show consent and an accepted research receipt. This prototype is not an approved public activation by itself.

The recognized schema follows the documented in-game route Settings → More Settings → Export village data in JSON format → Copy. The native JSON has a root `buildings` list; each building row uses numeric `data` and `lvl`, with optional numeric `cnt` (default one) and `timer` (default idle). Export timestamps must be plausible Unix seconds/milliseconds or ISO 8601 values; contribution-side freshness checks remain a separate server responsibility. A positive timer means the listed current level is still installed while the next level is pending; level zero is accepted only with a positive construction timer. The public [Rush Helper export instructions](https://github.com/mateobaricevic/coc-rush-helper#use) and its [native parser](https://raw.githubusercontent.com/mateobaricevic/coc-rush-helper/main/dist/engine.js) document this shape. Building IDs are checked against the pinned [ClashKingAssets building catalog](https://github.com/ClashKingInc/ClashKingAssets/blob/6da8ce864afe2b4510d3342e1c7374e48d7f5a49/assets/static_data/buildings.json) (commit `6da8ce864afe2b4510d3342e1c7374e48d7f5a49`). Only synthetic fixtures are checked into tests. Unsupported levels remain explicitly unmodeled and have no invented static weight, but still reserve their known defense's village cap. This occupancy applies to manual edits after import, so new builds and Firecracker merges cannot use unknown or constructing copies to evade verified caps. The UI warns that the export is partial and does not represent a complete village profile. No player tag or unrelated field enters the calculator result.

Required before any proposed public activation, run the fast model and HTTP contract tests. They remain an explicit operator gate instead of expanding the general repository CI profile:

```sh
node --test ops/weights/model.test.mjs ops/weights/import.test.mjs && python3 -m unittest ops/weights/test_preview.py
```

Run the reusable real-browser check when Playwright and Chromium are available. `NODE_PATH` must point to a Node module directory containing Playwright; set `CHROMIUM_PATH` if Chromium is not at `/usr/bin/chromium`:

```sh
NODE_PATH=/path/to/node_modules node --test ops/weights/browser.test.mjs
```

This checks the production-default import gate, paste and file-picker imports, atomic rejection, a desktop scenario, seven-defense upgrade selection, merge-only UI, blank baseline rejection, stale-result clearing, TH17 inventory changes, mobile overflow, and absence of external requests. It is an explicit operator check and is not added to the repository CI profile.

Validate the ingress fragment on a disposable local Caddy container:

```sh
bash ops/weights/check-caddy.sh
```

This uses the ingress compose file’s pinned Caddy image digest, a temporary file tree and `--network none`; it checks config validation, each GET/HEAD allowlisted path, POST 405, unknown paths 404, and CSP. It does not change the live host.

## Inactive domain handoff

[`weights-route.caddy.fragment`](weights-route.caddy.fragment) is not included in the live Caddy configuration. It allows only GET/HEAD for `/`, `/index.html`, `/app.mjs`, `/import.mjs`, `/model.mjs`, `/weight-data.mjs`, and `/styles.css`. Other methods return 405; other paths return 404. There is no API proxy or fallback. CSP disables connections and third-party resources.

The existing ingress compose file currently mounts `/srv/docs` and `/srv/spec`, but **does not mount `/srv/dusk-weights`**. The fragment roots files at `/srv/dusk-weights/current`, so the route would not serve from the current Caddy container without a separately reviewed compose change. The required read-only mount line is:

```yaml
- /srv/dusk-weights:/srv/dusk-weights:ro
```

The host path must contain version directories and a `current` symlink, for example `/srv/dusk-weights/releases/<reviewed-commit>/` and `/srv/dusk-weights/current -> releases/<reviewed-commit>`. Do not add this line to a production compose file or recreate the container without the separate owner-approved ingress change. The disposable Caddy check mounts an isolated temp tree to the same container path and validates the exact route in that layout.

The owner reported an A record `weights.duskhq.xyz → 192.99.70.6`, TTL 600. DNS was not checked or changed. Before activation, the operator must confirm the record, existing Caddy TLS behavior, destination availability, and source/policy release gate.

### Prepared activation procedure (not performed)

1. Obtain owner approval for activation and complete the source redistribution/Fan Content Policy review.
2. Review the exact PR head and required CI. Follow the repo’s ingress runbook on the production operator’s machine. Confirm the current compose/Caddy paths and that `/srv/dusk-weights` is unused; stop on ambiguity.
3. Transfer the full package to an isolated staging directory such as `/srv/dusk-weight-staging/<reviewed-commit>/`. Verify it with `cd /srv/dusk-weight-staging/<reviewed-commit> && sha256sum -c SHA256SUMS`. Create `/srv/dusk-weights/releases/<reviewed-commit>/`; copy only `index.html`, `app.mjs`, `import.mjs`, `model.mjs`, `weight-data.mjs`, and `styles.css` there as root-owned mode `0644`. Create `/srv/dusk-weights/current.next -> releases/<reviewed-commit>` and atomically rename it to `/srv/dusk-weights/current` with `mv -Tf`. Keep the old release directory.
4. In a separate reviewed ingress compose change, add the read-only mount shown above. Also add the Caddy fragment to the approved config. Do not route the domain through the API container. Build a temporary full config from the active config plus the fragment and run `caddy validate` with the pinned image before changing the live config.
5. Review the complete Caddy config diff, recreate/reload only through the existing ingress procedure after approval, then verify HTTPS GET and HEAD for the seven allowlisted paths; POST 405; `/api`, `/anything`, and missing assets 404; CSP/security headers present; no external browser requests or credentials. Confirm neighboring ingress hosts remain healthy.

### Rollback

Remove only this host’s Caddy block, validate the restored full config, and revert the separate compose mount change if it is no longer needed. Recreate/reload through the normal ingress procedure. Point `/srv/dusk-weights/current` back to the previous release with `ln -s releases/<previous-commit> /srv/dusk-weights/current.rollback && mv -Tf /srv/dusk-weights/current.rollback /srv/dusk-weights/current`. Keep DNS untouched. Verify the failed release is no longer served and neighboring hosts still respond. Do not stop shared Caddy, alter certificates/DNS, or change API routing/settings as a rollback shortcut.

## Review notes

- Regenerate `SHA256SUMS` after the final changes using the tracked package files listed there, including `import.mjs`, `import.test.mjs`, and `browser.test.mjs`; verify the manifest before transfer.
- The preview and disposable Caddy checks do not prove production DNS, HTTPS, or host readiness.
- No merge, deployment, route activation, DNS edit, compose mount edit, or live Caddy change is part of this handoff.
