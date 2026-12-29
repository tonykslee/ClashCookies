# Dusk Defense Weight Recommender V2

The primary page is an import-driven, weight-first recommender. A native village JSON export is parsed on input in the browser, and measured defensive war weight is entered separately. For anonymous visitors, and everyone while accounts are off, no export data, derived profile, measurement, or analytics is submitted or stored. Signed-in members can keep a history, also used to improve the estimate (see below). The manual what-if editor and contribution controls are absent from the page. The previous UI and research importer remain dormant and are not loaded by V2. The existing research intake service, deletion-receipt handling, and admitted reward-processing APIs are unchanged, so they retain their existing ability to honor prior receipts and admitted reward records.

The page answers first. Inputs fold into one row after a valid paste, then the headline names the best upgrade and a five-step plan stands on one horizon line. "Paste from clipboard" reads a copied export in one tap, on this device only; if the browser refuses, the page asks for a normal paste. Artwork slots stay empty until the artwork map has loaded, and initials show only when there is no art. Artwork area follows the war weight one copy adds, with a floor so small gains stay visible, and each number's width follows it too. Below that are a bar from the current weight to the goal, a builder timeline for the fastest route, active builds, every upgrade available today, and the village inventory. Visible war-weight estimates lead because the goal uses that unit; exact StrengthWeight is shown second. Ranking is unchanged: gain per copy first. With a goal set, all plan steps stay in the lineup and the bar counts only the steps needed to reach it.

Current levels and copies are grouped by type. Lookahead re-evaluates after each individual action and groups only consecutive identical transitions. The plan on the page lists each upgrade once: the large number is one copy, and the line below it gives what all the copies ready today add together. An upgrade appears in a second row only when more copies first have to reach the level before it. Town Hall, Clan Castle, troops, spells, heroes, pets, and equipment appear in collapsed inventory sections; their weights are not included in the defensive visible-weight estimate. Artwork displays only at exact verified item/level matches; other levels show initials. Active builds count down from the export timestamp; at zero the UI asks for a fresh export instead of claiming completion.

The optional goal reveals the compact `Biggest gains` / `Fastest to goal` toggle. Biggest gains is deterministic greedy lookahead. Fastest found runs a bounded beam search over verified actions and durations, active timers, dependencies, and the selected builder count. It reports the first completion event where cumulative projected static gain reaches the goal, so unrelated later active timers do not delay the estimate. Zero-duration actions still require an available builder slot. It reports estimates for one through the imported builder count and says the schedule is the fastest found, because optimality is not proven. Resource availability and boosts are not modeled. The visible-weight sensitivity is provisional, not a calibrated prediction.

The measured-weight field preserves the entered number and its `Auto`, `Total`, or `One storage` mode. New history rows store that raw input and mode; reads resolve it to a total without changing the row. `Total` is never inferred as storage. Auto treats a value as one storage up to 14,000 (TH9), 18,000 (TH10), 22,000 (TH11), 24,000 (TH12), 26,000 (TH13), 28,000 (TH14) and 38,000 (TH15+); larger values stay total. The FWA Guide's [battle-day weight method](https://sites.google.com/site/fwaguide/) gives TH8 ×4 and TH9+ ×5 for One storage. TH1–7 one-storage conversion is unavailable because the number and contents of contributing storages are not established here; the UI leaves the entered value as total and says so. Legacy rows have no saved mode: reads may infer one storage by the same thresholds, keep inferred readings unverified, and exclude ambiguous low legacy values from refit calibration. Goal inputs are always total visible weight and are never scaled. Builder count comes from counted Home Village Builder Huts plus one B.O.B. builder after the B.O.B. Hut has reached level 6; an active upgrade after level 6 does not remove the unlocked slot. The panel exposes this source in its accessible label and tooltip.

## Supported catalog and limits

The selected catalog contains 93 Home Village and 72 shared or village-unspecified weighted item IDs: 165 IDs and 2,489 explicit non-null level weights. The 47 omitted Home Village IDs have only zero-weight seasonal or Super Troop rows; builder-base-only nonzero rows are excluded. Zero values that are explicitly present in the selected facts (such as Builder's Hut level 1 and Town Hall levels 1–18) remain known zeroes in inventory; null and absent weights remain unknown. The native parser accepts TH1–19. Defense, trap, and wall recommendations use selected level weights, TH requirements, durations, and copy caps derived from selected Town Hall unlock additions. Town Hall, Clan Castle, and other weighted inventory are informational. Unknown IDs and levels remain visibly unmodeled. No action is invented for Crafting Station or unsupported rows.

Direct placement is enabled for ordinary defenses and traps with selected level-one weight, Town Hall prerequisite, and verified copy cap; walls use the known cap as well and their zero-duration upgrades still wait for a builder. Eagle Artillery is placeable through TH16 and suppressed at TH17–19 because the building slot is retired. Firecracker Tower remains merge-only: a max Archer Tower L21 plus a max Scattershot L7, with the verified TH19 cap of two. Multi-Archer Tower, Ricochet Cannon, Multi-Gear Tower, and Super Wizard Tower can be upgraded when already present, but are never suggested as direct level-one builds because their merge transition is not modeled. Archer Tower, Cannon, Wizard Tower, and Scattershot are never suggested as new placements; this prevents a consumed merge input from reappearing as a legal build. Existing numeric facts and durations are unchanged. Copy caps and Firecracker prerequisites come from the selected source unlock and merge rows; null TH requirements remain null rather than guessed.

The Firecracker Tower is merge-only. Official notes specify a max level 21 Archer Tower plus max level 7 Scattershot. Inputs are limited to two declared candidate copies per input type, and the simulator enforces `existing Firecracker copies + merged copies ≤ 2`. These candidate counts are explicitly not a check of every Archer Tower or Scattershot in a village. Lookahead reranks after each action, groups only identical consecutive actions, and exposes five grouped steps; the five-copy Builder Hut regression is covered. Starting inventory for all modeled types is checked against the chosen Town Hall's selected copy cap, levels, and upgrade availability. This is not a full village validator.

## Facts, sources, and release gate

Static values originate from `tonykslee/Gaming-Progression-Tracking` snapshot `clash-of-clans/weight-data/snapshots/2026-11-23-clashy-71ed75d6.json`, blob `89b0a0e7d3bc425deccf298eadca533cf5f3dd30`. The upstream is `ClashKingInc/clashy.py` processed `coc/static/static_data.json`, blob `71ed75d6d186171c79a9d9061dbd32fdc4635bea`, captured 2026-11-23. The tracker repository is private; its historical snapshot is not publicly inspectable. The package carries only the selected numeric rows required for supported actions, not the full snapshot or account records. The upstream data has not been independently extracted from Supercell's CDN. `null` is unavailable data, never zero.

Cross-checks: [Supercell’s TH19 release notes](https://supercell.com/en/games/clashofclans/blog/release-notes/the-clash-of-titans-update-is-rolling-out/) for TH19 levels, Spiky Tower limits, and Firecracker merge; [ClashMasters’ Town Hall level table](https://clashmasters.app/max-levels/th19/) and dated item pages embedded in [`weight-data.mjs`](weight-data.mjs) for TH17–19 level eligibility; ClashRecord’s [TH17](https://www.clashrecord.com/max-levels/th17), [TH18](https://www.clashrecord.com/max-levels/th18), and [TH19](https://www.clashrecord.com/max-levels/th19) tables for per-TH copy caps. Verification date: 2026-12-24. Source fact ownership/redistribution terms are not established here. **Before public activation, the owner must review the right to publish these derived numeric rows and review Supercell’s current [Fan Content Policy](https://supercell.com/en/fan-content-policy/).** This is a release gate; the input snapshot is not represented as public or licensed for redistribution.

The local [Fan Kit manifest](assets/fankit/manifest.json) records official visible asset names, source IDs, exact item/level mappings, and SHA-256 digests for 13 unmodified WebP variants: X-Bow 13–14, Spiky Tower 1–2, Firecracker Tower 1–2, and Scattershot 1–7. The page serves them from the same origin with explicit Caddy and preview allowlists. [`asset-map.mjs`](asset-map.mjs) and catalog tests ensure an image is used only for its exact key and level; all other levels fall back to initials and never borrow neighboring art. The listed images are renderings from the official [Supercell Fan Kit](https://fankit.supercell.com/d/vkEdmkUCngKw/game-assets?asset-type97=Defences) gallery, not original high-resolution downloads. Supercell's [Fan Content Policy](https://supercell.com/en/fan-content-policy/) allows fan-guide display under its conditions; the images remain unmodified and the page retains the unofficial fan notice. No third-party art is hotlinked.

The pinned [ClashKingAssets catalog commit](https://github.com/ClashKingInc/ClashKingAssets/tree/6da8ce864afe2b4510d3342e1c7374e48d7f5a49) is in a repository whose `LICENSE` is GNU GPL v3 (not MIT). That repository license does not establish ownership or redistribution permission for underlying Supercell game names/data. Weight Lab keeps selected values only and makes no MIT or upstream-rights claim; owner rights/policy review remains a release gate before the static data or expanded contribution schema is published.

## Weight estimate

The exact output is the net change in covered static defense, trap, and wall `StrengthWeight` rows. It is not visible war weight and does not represent the whole village. The page adds one estimate, `0.095 × covered static delta`, to the measured visible defensive war weight. That is the middle of the exploratory `0.07–0.12` sensitivity, so the page says the ranking uses exact game data and the weight numbers are estimates, give or take 25%. The rate is not validated or calibrated, the 25% is not a confidence interval or guarantee, and any positive change shows as at least 1. Fastest-found goal search uses the same rate, and the outcome line says whether the estimate reaches the goal. The baseline and goal accept integers from 1 to 10,000,000.

## Local preview and verification

### Private moving-art preview

The optional animation adapter runs only on the loopback preview and only when opened with the private-assets=1 query parameter. It is off by default. The public static Caddy allowlists serve the adapter module, but do not serve a private manifest or private image routes. The normal page keeps its exact verified Fan Kit art and initials fallback.

  Build a private manifest from an owner-supplied folder and write it outside the repository. The builder reads `Asset manifest.csv`, an optional `Remaining Buildings Manifest.csv`, and `Wall/Wall stills manifest.csv`. It accepts only exact known catalog names and levels. The manifest contains absolute local root information, original filenames, source URLs, and SHA-256 values, so keep it private:

    node ops/weights/local-assets/manifest.mjs --root "<private source folder>" --out "<private staging folder>\manifest.private.json"
    $env:WEIGHT_LAB_PRIVATE_ASSET_MANIFEST = "<private staging folder>\manifest.private.json"
    python ops/weights/preview.py

Open http://127.0.0.1:8766/?private-assets=1 and paste a local sample export. The loopback preview returns a scrubbed exact item/level map with opaque hash URLs and serves only those staged files. Images load only for visible inventory cards; AVIF and animated WebP playback pauses when cards leave view and when reduced motion is enabled. A same-level still is used in reduced-motion mode when present; otherwise the current verified image or initials remain as fallback. The private preview server loads image bytes only when a mapped route is requested. Stop it with Ctrl-C and clear the environment variable with Remove-Item Env:WEIGHT_LAB_PRIVATE_ASSET_MANIFEST.

The manifest builder does not copy or convert source media. Its deterministic manifest keeps only modeled exact levels, prefers idle AVIF or animated WebP sequences, then supported static source files, and preserves source URLs and hashes only in the private output. Do not add that output or source images to the repository or a release.

From the repository root:

```sh
python3 ops/weights/preview.py
```

Open `http://127.0.0.1:8766/`; stop with Ctrl-C. The preview serves only its explicit static allowlist, GET and HEAD, with restrictive browser security headers.

Open `http://127.0.0.1:8766/` for the complete V2 flow. It does not expose a synthetic receipt or call research endpoints. The deployed route and service configuration are not changed by this feature branch.

Reviewed synthetic desktop and mobile captures are in [`previews/`](previews/). They show only generated sample defense data; no user export is included.

The recognized schema follows the documented in-game route Settings → More Settings → Export village data in JSON format → Copy. The native JSON has root sections for `buildings`, `traps`, `units`, `siege_machines`, `heroes`, `spells`, `pets`, and `equipment`; selected home-village IDs and levels are grouped locally. Rows use numeric `data` and `lvl`, optional numeric `cnt` (default one), and `timer` (default idle). The export timestamp anchors timers in seconds. The pinned [Rush Helper native parser](https://github.com/mateobaricevic/coc-rush-helper/blob/b4fc8a956ce5c2b3c264e7111c91aac1d27eb30/dist/engine.js) stores the native timer as seconds, treats positive values as active, and plans the next level; its `formatDuration(seconds)` converts those values directly. At zero the dashboard requests a new export. Level zero is accepted only with a positive construction timer. Unsupported levels remain unknown. No player tag or unrelated field enters recommendation state, and nothing is submitted.

Run the fast model, parser, local asset adapter, and preview HTTP contract tests locally:

```sh
node --test ops/weights/weight-data.test.mjs ops/weights/model.test.mjs ops/weights/import.test.mjs ops/weights/measurement.test.mjs ops/weights/recommend.test.mjs ops/weights/level-art.test.mjs ops/weights/active-build-format.test.mjs ops/weights/active-build-art.test.mjs ops/weights/local-assets/manifest.test.mjs ops/weights/local-assets/private-art.test.mjs ops/weights/local-assets/public-art.test.mjs ops/weights/local-assets/public-package.test.mjs ops/weights/local-assets/building-icons.test.mjs && python3 -m unittest ops/weights/test_preview.py ops/weights/local-assets/test_stills.py
```

Run the reusable real-browser check when Playwright and Chromium are available. `NODE_PATH` must point to a Node module directory containing Playwright; set `CHROMIUM_PATH` if Chromium is not at `/usr/bin/chromium`:

```sh
NODE_PATH=/path/to/node_modules node --test ops/weights/browser.test.mjs
```

This checks automatic paste parsing, grouped per-copy ranking, per-action lookahead, selected weighted inventory categories, timer anchoring, 1..N builder schedules, malformed input, desktop/mobile layout, and no upload/submission. The existing contribution path remains separately checked by `ops/weights/research-intake/integration-test.sh` with disposable backend, Caddy, private SQLite/evidence stores, and browser; the V2 page does not invoke it.

Validate the ingress fragment on a disposable local Caddy container:

```sh
bash ops/weights/check-caddy.sh
```

This uses the ingress compose file's pinned Caddy image digest and a temporary file tree. It verifies the nested local-art module is packaged at the path imported by `app.mjs`, checks both static candidate fragments allow that module but no private manifest/file route, and verifies Caddy returns 200 for the module and 404 for private paths. It also checks config validation, GET/HEAD allowlists, POST 405, unknown paths 404, and CSP. Runtime Artifact Round Trip runs this check automatically when `ops/weights/` changes. The check does not change the live host.

## Inactive domain and overlay

[`weights-route.caddy.fragment`](weights-route.caddy.fragment) remains an inactive static-only handoff. The candidate [`weight-research.caddy.fragment`](weight-research.caddy.fragment) adds the exact same-origin contribution, deletion, and optional evidence routes plus a closed static asset list. The base ingress imports only an empty placeholder. The candidate route is supplied by `ops/ingress/docker-compose.weight-research.yml` under the explicit `weight-research` profile and remains off unless that overlay is selected; the backend gate separately defaults to `0`.

The overlay mounts the host path in `DUSK_WEIGHTS_DIR` read-only at `/srv/dusk-weights/current`, joins Caddy and intake through a private internal network, and publishes no intake port. Set that variable to a reviewed release directory only during separately approved activation. The network defaults to `172.30.89.0/24`; operators must verify it does not conflict before use. The profile is absent from the base Compose invocation.

The optional contribution-intake route and its [activation checklist](research-intake/activation-checklist.md) are a separate inactive proposal; they are not the live Weight Lab site route and are not part of this static-art release. The live canonical site is `weightlab.duskhq.xyz`; `weights.duskhq.xyz` is reserved for a future product and keeps its root-only temporary redirect contract. Do not use or activate the research-intake overlay for this site-only package. Its existing data redistribution and Fan Content Policy gates remain unchanged.

## Website-only Weight Lab art package

The opt-in [`docker-compose.weight-lab-site.yml`](../ingress/docker-compose.weight-lab-site.yml) overlay is a candidate website-only configuration; it is not asserted to match the live host's Caddy setup. It serves the explicit site module/Fan Kit allowlist, one sanitized `/assets/weight-lab/manifest.json`, and only SHA-256-named `.avif`, `.png`, or `.webp` files. The live canonical site is `weightlab.duskhq.xyz`. `weights.duskhq.xyz` is reserved for a future product: this candidate preserves its root-only temporary `302` to the `weightlab` root, returns `404` for other GET/HEAD paths, and returns `405` for unsupported methods. Do not add a path-preserving redirect.

The look is called "Firelight". `dusk.css` holds the shared colors, type and controls, `lab.css` holds this page, and `fonts/` holds two self-hosted fonts under the SIL Open Font License. `dusk.css`, `favicon.svg` and the fonts are byte-identical to the copies in `ops/legal-pages`; a test fails if they drift. The page needs `font-src 'self'` in its Content-Security-Policy, so the live host's Caddy block must allow it before this version is released. `styles.css` remains only for the dormant research page.

After building a package, add stills and measured drawing bounds with `python3 ops/weights/local-assets/stills.py --package <release-directory> --out <new-external-release-directory>` (Pillow 11.3 or newer). It copies the original files, gives every record without a still one WebP frame of its own animation, and records where the drawing sits in the image. Without this step the page still works, but visitors who prefer reduced motion see initials for most items and artwork is sized by its padded canvas.

Create a private representative manifest from owner-supplied Home Village and troop folders with `node ops/weights/local-assets/representative-manifest.mjs --buildings <home-village-assets> --troops <troop-assets> --out <private-representatives.json>`, then create an external package with `node ops/weights/local-assets/public-package.mjs --manifest <private-exact-manifest.json> --representatives <private-representatives.json> --out <new-external-release-directory>`. Both outputs must remain outside this repository. The package contains selected exact defense/trap/wall mappings, one separately marked Level 1 representative per mapped non-defense Active Builds ID, deduplicated original bytes, and `SHA256SUMS`; it contains no source URLs, private source paths, or raw collection. The Active Builds screen reuses representative art across that item's displayed levels without changing the level label. Other screens keep their existing exact-art behavior. The public app activates the package only on the canonical HTTPS hostname. If the manifest is missing or invalid, it keeps the existing exact Fan Kit images and initials. Animation visibility and reduced-motion handling reuse the existing art lifecycle.

The Active Builds identity allowlist includes the small set of verified Home Village building names and IDs from the pinned `ClashKingInc/clashy.py` `coc/static/static_data.json` blob `71ed75d6d186171c79a9d9061dbd32fdc4635bea`; these identity rows do not add weight or scoring data. Existing scored defenses, including Builder's Hut, keep their current categories and exact art paths.

Before running `stills.py`, add the building pictures with `node ops/weights/local-assets/building-icons.mjs --package <release-directory> --out <new-external-release-directory>`; `stills.py` then measures their bounds with the rest. It downloads ClashKing's published still for every level of each non-defense Home Village building from `assets.clashk.ing`, checks each against the published SHA-256, stores it under the same hash-named route (no Caddy or CSP change) and lists it under `buildings` in the manifest. "Building now" then shows the building at its level, and the village lists show it beside the name. Buildings without a picture keep the Level 1 representative or initials. The pictures are Supercell's, are not stored in this repository, and fall under the same Fan Content Policy review as the other art.

The current local owner-supplied selection has 310 exact defense/trap/wall level mappings and 61 non-defense Level 1 representatives (21 buildings and 40 troops). The tracked and owner-confirmed ID catalog has 154 non-defense Active Builds identities; 93 currently have no supported representative source in the supplied folders: 2 buildings, 13 troops, 18 spells, 6 heroes, 12 pets, and 42 equipment items. The troop importer accepts only Level 1 idle, idle1/idle2, parked, or neutral walk actions, in that preference order; it excludes attack, death, work, and busy actions. Those missing IDs keep the existing initials/fallback artwork.

The supplied `Remaining Buildings Manifest.csv` lists 21 unique building names; 20 have a Level 1 row, while Blacksmith is present only at Level 11. All names now resolve through the pinned ID catalog; only the 20 names with actual Level 1 source rows receive representative art. Blacksmith keeps the fallback because its supplied row is Level 11. Town Hall has its existing ID in `weight-data.mjs` and a Level 1 asset in the main asset manifest.

For a website-only activation, require an owner-authorized, reviewed, merged exact `dev` SHA and green post-merge CI and Runtime Artifact checks. Follow the live read-only preflight and the host's existing Caddy configuration and immutable static release procedure; this overlay is only a candidate and its Compose commands are not presumed to match the host. Stage only the exact static site files from the approved SHA and the separately transferred external art package in a new immutable static release root. Capture the live Caddy config and current release pointer for rollback before activation. Keep the change to the static site and its Caddy routes; do not activate or restart the bot, change API ingress, or relax any bot release gate. Roll back through the operator-verified existing Caddy/release procedure. The developer preview and disposable Caddy checks do not create the production rollback snapshot or authorize activation. This PR remains subject to review and merge; it does not authorize production changes.

## Review notes

- Regenerate `SHA256SUMS` after the final changes using the tracked package files listed there; verify the manifest before transfer.
- The preview and disposable Caddy checks do not prove production DNS, HTTPS, or host readiness.
- No merge, deployment, route activation, DNS edit, live Compose change, or live Caddy change is part of this handoff.

## Signed-in accounts and saved history (off by default)

`account.mjs` does nothing while `account-config.mjs` says `accountsEnabled = false`. When it is on, a member can sign in with Discord, choose one of their linked accounts and keep a dated history of measured war weights. The page calls `/auth/*` and `/lab/api/*` on its own origin. The bot answers them on a separate listener that is off by default and never starts in mirror mode. Sign-in uses its own host-only cookie, so duskhq.xyz and Weight Lab sessions are never shared and no cross-origin access is granted. Links come from the same `PlayerLink` records as `/link` and duskhq.xyz; linking itself stays on `https://duskhq.xyz/account`. Account cards are ordered by last saved day (as shown on the card), then newest war weight, then Town Hall, with missing values last.

What is stored (`WeightLabAnalysis`): Discord user ID, player tag, export time, measured weight, optional goal, Town Hall, calculator version, a content hash, and the export reduced to each item's ID, level, count, timer and extra-build flag. API tokens and every other export field are dropped, in the browser and again on the server. Saving is automatic once a signed-in member has pasted an export for the selected account and entered its weight. One export is one entry, so correcting a weight replaces it. A reopened entry is never saved again.

Access: every read and write needs a current session and a current `PlayerLink` from that tag to that member, and only reaches entries that member saved. After a relink the new owner sees none of the old history, and the old owner cannot read it unless the tag returns to them. Sessions are signed cookies that last seven days; signing out clears the browser's cookie but cannot revoke a copied one before it expires. Rotating `DUSK_WEB_SESSION_SECRET` signs everyone out.

Manual privacy deletion (the operator runs this for the verified requester, after approval):

```sql
DELETE FROM "WeightLabAnalysis" WHERE "discordUserId" = '<requester Discord user ID>';
```

Unlinking a tag hides its history but does not delete it, and it is no longer used for refits.

### Improving the estimate from saved history

Saved history is also used to refit the verified-weight line, without Discord IDs or player tags. There is no separate opt-in; the privacy wording must say this and how to object before sign-in is turned on. See `docs/specs/weight-lab-training-privacy.md`.

The refit is manual and read-only. With Weight Lab enabled, on a built release, run `npm run refit:weight-check`. It prints totals only. It uses at most 3 exports per account and 30 accounts per member, drops weights more than 8,000 from what similar villages report, and ignores tags the member no longer holds. A proposal is `accepted` only if it keeps every supported Town Hall and, on accounts left out of the fit, misses by less on average with no fewer weights within 2,000. A new Town Hall needs 3 accounts and 95% within 2,000. Review the output, then change `WEIGHT_CHECK_MODEL` in a pull request. The filter cannot catch a believable made-up weight, so the review matters.

Nothing is copied out of history, so deleted entries are never used again. Numbers already in `WEIGHT_CHECK_MODEL` are totals and are not recalculated. To honor an objection without deleting history, add the member's Discord user ID to `DUSK_WEIGHT_LAB_TRAINING_EXCLUDE` (comma separated).

### Verified weight

The server compares the newest saved export of an account with its measured weight. It is **verified** when the Town Hall is 15, 17 or 18, the weight is within 2,000 of the fitted line, the export is at most 30 days old, the account's Town Hall has not changed and the tag has not been unlinked or moved since. Everything else is saved and shown as unverified with the reason. The member sees their verified weight beside the current weight in their own `/accounts` view. It is not added when someone else looks up their accounts; a view the member posts publicly does include it. It does not change rosters, FWA tools or any stored weight, and nothing extra is stored: the answer is worked out from history, only while `DUSK_WEIGHT_LAB_ENABLED` is on.

It is an estimate-based check, not a game reading. An export can be edited and ordinary linking does not prove ownership. The line was fitted on one player's 29 exports from 14 accounts at those Town Halls (worst miss when the account was left out: 1,266); rushed or unusual villages are untested. The line lives in `WEIGHT_CHECK_MODEL` in `src/services/weightLabCheck.ts`. Raw exports used for the first fit are not kept in this repository.

To turn it on, each step needs the owner's approval:

1. Approve and publish privacy wording that covers the stored fields above and their use to improve the estimate, and confirm encryption at rest and backup expiry.
2. Deploy the release with migration `20261227080000_add_weight_lab_analysis`.
3. Add the redirect URL `https://weightlab.duskhq.xyz/auth/discord/callback` to the Discord application.
4. Set `DUSK_WEIGHT_LAB_ENABLED=true`, `DUSK_WEIGHT_LAB_ORIGIN=https://weightlab.duskhq.xyz`, `DUSK_WEB_HOST=0.0.0.0`, `DUSK_WEB_SESSION_SECRET`, `DISCORD_OAUTH_CLIENT_ID` and `DISCORD_OAUTH_CLIENT_SECRET` in the private runtime configuration. Port 8083 (`DUSK_WEIGHT_LAB_PORT`) stays on the private Docker network.
5. Add `account-route.caddy.fragment` to the live `weightlab.duskhq.xyz` block before its method check.
6. Publish the site with `account-config.mjs` set to `accountsEnabled = true`, and update the page's description meta, which says the export stays in the browser.

The "Link another account" button also needs the duskhq.xyz account page to be live.

Browser check: `node --test ops/weights/account.browser.test.mjs`. Server check: `tests/weightLabHistory.postgres.test.ts`, run by `scripts/verify-postgres-suites.sh`.
