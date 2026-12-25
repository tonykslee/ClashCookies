# Dusk Defense Weight Recommender V2

The primary page is an import-driven, weight-first recommender. A native village JSON export is parsed on input in the browser, and the measured defense war weight is entered separately. No export data, derived profile, measurement, or analytics is submitted or stored. The manual what-if editor and contribution controls are absent from the page. The previous UI and research importer remain in `research-app.mjs` and `research-import.mjs` as dormant source; neither is loaded by the V2 page. The existing research intake service, deletion-receipt handling, and admitted reward-processing APIs are unchanged, so they retain their existing ability to honor prior receipts and admitted reward records.

Desktop shows current defenses on the left and ranked available actions plus a five-step greedy grouped lookahead on the right. Mobile stacks the panels. Repeated identical level transitions are one row with available copies, per-copy delta, and combined delta. Future transitions appear only after the prior legal action in lookahead. A neutral initials tile is used because redistribution rights for game art are not verified. Active builds are listed with the export capture time; native timer values are not rendered as countdowns because their units and countdown semantics are not verified.

The optional goal reveals the compact `Biggest gains` / `Fastest to goal` strategy toggle. Biggest gains is the deterministic greedy grouped lookahead. Fastest-to-goal timing is marked unavailable because this catalog has no verified durations or prerequisite schedule; no builder count or completion time is invented. The displayed visible-weight sensitivity remains provisional and is not a calibrated prediction.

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

The tracked levels remain selected upgrade paths through TH19 plus the previous Town Hall’s max; the raw importer accepts TH1–19 exports and preserves unsupported levels as unmodeled. Recommendations can be generated only from catalog rows with verified static weights and copy caps, currently TH17–19. Missing lower-TH rows, durations, and prerequisite schedules are not inferred. The seven TH19 defense max levels come from Supercell’s Nov. 16, 2026 release notes. Per-level static numbers and TH prerequisites are selected rows from the captured processed static data. Each catalog record carries a dated source snapshot version and an item-specific ClashMasters page. Copy caps are cross-checked with ClashRecord’s [TH17](https://www.clashrecord.com/max-levels/th17), [TH18](https://www.clashrecord.com/max-levels/th18), and [TH19](https://www.clashrecord.com/max-levels/th19) building tables; TH19 adds a fifth Air Defense, from four.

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

Open `http://127.0.0.1:8766/`; stop with Ctrl-C. The preview serves only its explicit static allowlist, GET and HEAD, with restrictive browser security headers.

Open `http://127.0.0.1:8766/` for the complete V2 flow. It does not expose a synthetic receipt or call research endpoints. The deployed route and service configuration are not changed by this feature branch.

Reviewed synthetic desktop and mobile captures are in [`previews/`](previews/). They show only generated sample defense data; no user export is included.

The recognized schema follows the documented in-game route Settings → More Settings → Export village data in JSON format → Copy. The native JSON has a root `buildings` list; each building row uses numeric `data` and `lvl`, with optional numeric `cnt` (default one) and `timer` (default idle). Export timestamps must be plausible Unix seconds/milliseconds or ISO 8601 values. A positive timer means the listed current level is still installed while the next level is pending; level zero is accepted only with a positive construction timer. Timer units and countdown semantics are not verified, so the UI shows active state and export time, not a countdown. The public [Rush Helper export instructions](https://github.com/mateobaricevic/coc-rush-helper#use) and its [native parser](https://raw.githubusercontent.com/mateobaricevic/coc-rush-helper/main/dist/engine.js) document this shape. Building IDs are checked against the pinned [ClashKingAssets building catalog](https://github.com/ClashKingInc/ClashKingAssets/blob/6da8ce864afe2b4510d3342e1c7374e48d7f5a49/assets/static_data/buildings.json) (commit `6da8ce864afe2b4510d3342e1c7374e48d7f5a49`). Unsupported levels remain explicitly unmodeled and have no invented static weight. No player tag or unrelated field enters the local recommendation state, and nothing is submitted.

Run the fast model, parser, and preview HTTP contract tests locally:

```sh
node --test ops/weights/model.test.mjs ops/weights/import.test.mjs ops/weights/recommend.test.mjs && python3 -m unittest ops/weights/test_preview.py
```

Run the reusable real-browser check when Playwright and Chromium are available. `NODE_PATH` must point to a Node module directory containing Playwright; set `CHROMIUM_PATH` if Chromium is not at `/usr/bin/chromium`:

```sh
NODE_PATH=/path/to/node_modules node --test ops/weights/browser.test.mjs
```

This checks automatic paste parsing, grouped recommendations and lookahead, malformed input, goal strategy visibility, mobile layout, and absence of data submission. The existing contribution path remains separately checked by `ops/weights/research-intake/integration-test.sh` with disposable backend, Caddy, private SQLite/evidence stores, and browser; the V2 page does not invoke it.

Validate the ingress fragment on a disposable local Caddy container:

```sh
bash ops/weights/check-caddy.sh
```

This uses the ingress compose file’s pinned Caddy image digest, a temporary file tree and `--network none`; it checks config validation, each GET/HEAD allowlisted path, POST 405, unknown paths 404, and CSP. It does not change the live host.

## Inactive domain and overlay

[`weights-route.caddy.fragment`](weights-route.caddy.fragment) remains an inactive static-only handoff. The candidate [`weight-research.caddy.fragment`](weight-research.caddy.fragment) adds the exact same-origin contribution, deletion, and optional evidence routes plus a closed static asset list. The base ingress imports only an empty placeholder. The candidate route is supplied by `ops/ingress/docker-compose.weight-research.yml` under the explicit `weight-research` profile and remains off unless that overlay is selected; the backend gate separately defaults to `0`.

The overlay mounts the host path in `DUSK_WEIGHTS_DIR` read-only at `/srv/dusk-weights/current`, joins Caddy and intake through a private internal network, and publishes no intake port. Set that variable to a reviewed release directory only during separately approved activation. The network defaults to `172.30.89.0/24`; operators must verify it does not conflict before use. The profile is absent from the base Compose invocation.

The owner previously reported an A record for `weights.duskhq.xyz`; DNS was not checked or changed here. Use the [exact existing-ingress activation and rollback checklist](research-intake/activation-checklist.md) after separate owner activation approval. It requires confirming current DNS/TLS and the private subnet, then uses the existing `dusk-ingress` Compose project without changing the bot runtime. The website package includes the crop/redaction helper and its pinned research catalog JSON. Do not publish until the existing source redistribution and Fan Content Policy release gate is reviewed.

## Review notes

- Regenerate `SHA256SUMS` after the final changes using the tracked package files listed there; verify the manifest before transfer.
- The preview and disposable Caddy checks do not prove production DNS, HTTPS, or host readiness.
- No merge, deployment, route activation, DNS edit, live Compose change, or live Caddy change is part of this handoff.
