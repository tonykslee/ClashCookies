# Dusk Defense Weight Lab — gated contribution candidate

`ops/weights` is a browser-local what-if calculator for selected, user-declared defense copies at Town Hall 17–19. The optional native import/research flow sends only an allowlisted defense summary after explicit consent, and applies import-derived values only after a durable same-origin receipt. It has no login, ads, analytics, account lookup, or game art. Research intake and rewards remain separately gated; the live Caddy route is not changed by this candidate.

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

For static calculator checks, open `http://127.0.0.1:8766/?local-import-preview=1`. The static preview cannot return a fake receipt. The contribution UI is visible on `weights.duskhq.xyz` and stays gated on loopback behind `&weight-research-preview=1`; it sends the sanitized payload to the same origin and leaves import-derived values unapplied if the service is unavailable. No raw export is sent or persisted. The default Caddy configuration imports an empty placeholder and the intake service is off; this candidate does not activate the public route.

The recognized schema follows the documented in-game route Settings → More Settings → Export village data in JSON format → Copy. The native JSON has a root `buildings` list; each building row uses numeric `data` and `lvl`, with optional numeric `cnt` (default one) and `timer` (default idle). Export timestamps must be plausible Unix seconds/milliseconds or ISO 8601 values and server-fresh at contribution time. A positive timer means the listed current level is still installed while the next level is pending; level zero is accepted only with a positive construction timer. The public [Rush Helper export instructions](https://github.com/mateobaricevic/coc-rush-helper#use) and its [native parser](https://raw.githubusercontent.com/mateobaricevic/coc-rush-helper/main/dist/engine.js) document this shape. Building IDs are checked against the pinned [ClashKingAssets building catalog](https://github.com/ClashKingInc/ClashKingAssets/blob/6da8ce864afe2b4510d3342e1c7374e48d7f5a49/assets/static_data/buildings.json) (commit `6da8ce864afe2b4510d3342e1c7374e48d7f5a49`). Unsupported levels remain explicitly unmodeled and have no invented static weight, but still reserve their known defense's village cap. The UI warns that the export is partial and does not represent a complete village profile. No player tag or unrelated field enters the calculator result or server payload.

Run the fast model, parser, and preview HTTP contract tests locally:

```sh
node --test ops/weights/model.test.mjs ops/weights/import.test.mjs && python3 -m unittest ops/weights/test_preview.py
```

Run the reusable real-browser check when Playwright and Chromium are available. `NODE_PATH` must point to a Node module directory containing Playwright; set `CHROMIUM_PATH` if Chromium is not at `/usr/bin/chromium`:

```sh
NODE_PATH=/path/to/node_modules node --test ops/weights/browser.test.mjs
```

This checks the gated import flow, paste and file-picker imports, atomic rejection, desktop/mobile scenarios, merge-only UI, manual fallback, and absence of external requests. The real contribution path is separately checked by `ops/weights/research-intake/integration-test.sh` with disposable backend, Caddy, private SQLite/evidence stores, and browser.

Validate the ingress fragment on a disposable local Caddy container:

```sh
bash ops/weights/check-caddy.sh
```

This uses the ingress compose file’s pinned Caddy image digest, a temporary file tree and `--network none`; it checks config validation, each GET/HEAD allowlisted path, POST 405, unknown paths 404, and CSP. It does not change the live host.

## Inactive domain and overlay

[`weights-route.caddy.fragment`](weights-route.caddy.fragment) remains an inactive static-only handoff. The candidate [`weight-research.caddy.fragment`](weight-research.caddy.fragment) adds the exact same-origin contribution, deletion, and optional evidence routes plus a closed static asset list. The base ingress imports only an empty placeholder. The candidate route is supplied by `ops/ingress/docker-compose.weight-research.yml` under the explicit `weight-research` profile and remains off unless that overlay is selected; the backend gate separately defaults to `0`.

The overlay mounts the host path in `DUSK_WEIGHTS_DIR` read-only at `/srv/dusk-weights/current`, joins Caddy and intake through a private internal network, and publishes no intake port. Set that variable to a reviewed release directory only during separately approved activation. The network defaults to `172.30.89.0/24`; operators must verify it does not conflict before use. The profile is absent from the base Compose invocation.

The owner reported an A record `weights.duskhq.xyz → 192.99.70.6`, TTL 600. DNS was not checked or changed. Before activation, the operator must confirm the record, existing Caddy TLS behavior, destination availability, and source/policy release gate.

### Prepared activation procedure (not performed)

1. Obtain owner approval for activation and complete the source redistribution/Fan Content Policy review.
2. Review the exact PR head and required CI. Follow the repo’s ingress runbook on the production operator’s machine. Confirm the current compose/Caddy paths and that `/srv/dusk-weights` is unused; stop on ambiguity.
3. Transfer the full package to an isolated staging directory such as `/srv/dusk-weight-staging/<reviewed-commit>/`. Verify it with `cd /srv/dusk-weight-staging/<reviewed-commit> && sha256sum -c SHA256SUMS`. Create `/srv/dusk-weights/releases/<reviewed-commit>/`; copy only `index.html`, `app.mjs`, `import.mjs`, `model.mjs`, `weight-data.mjs`, and `styles.css` there as root-owned mode `0644`. Create `/srv/dusk-weights/current.next -> releases/<reviewed-commit>` and atomically rename it to `/srv/dusk-weights/current` with `mv -Tf`. Keep the old release directory.
4. Use the reviewed `weight-research` Compose profile only after separate activation approval, with the exact site, secrets, and non-conflicting private subnet configured. Validate the merged Caddy config with the pinned image before changing the live runtime.
5. Review the complete config diff and follow the existing ingress runbook. Verify HTTPS GET/HEAD for the static allowlist, successful receipt-gated same-origin POSTs, blocked unsupported paths/methods, security headers, no external browser requests, and neighboring host health.

### Rollback

Remove only this host’s Caddy block, validate the restored full config, and revert the separate compose mount change if it is no longer needed. Recreate/reload through the normal ingress procedure. Point `/srv/dusk-weights/current` back to the previous release with `ln -s releases/<previous-commit> /srv/dusk-weights/current.rollback && mv -Tf /srv/dusk-weights/current.rollback /srv/dusk-weights/current`. Keep DNS untouched. Verify the failed release is no longer served and neighboring hosts still respond. Do not stop shared Caddy, alter certificates/DNS, or change API routing/settings as a rollback shortcut.

## Review notes

- Regenerate `SHA256SUMS` after the final changes using the tracked package files listed there; verify the manifest before transfer.
- The preview and disposable Caddy checks do not prove production DNS, HTTPS, or host readiness.
- No merge, deployment, route activation, DNS edit, live Compose change, or live Caddy change is part of this handoff.
