# Dusk Defense Weight Lab — inactive static handoff

`ops/weights` is a public, browser-local what-if calculator for verified Town Hall 19 defense scenarios. It does not connect to Dusk’s API, read a player account, store inputs, or make network requests from the page. All scenario values are entered by the visitor and remain in the page’s memory.

## Current supported evidence

| Action | Evidence and exact static values |
| --- | --- |
| Build up to 2 Spiky Towers at TH19; levels 1→2 | StrengthWeight 24,000→25,000 per copy. Supercell’s November 16, 2026 release notes verify TH19 unlock, two-copy maximum, and two levels. |
| Build up to 2 Firecracker Towers at TH19; levels 1→2 | StrengthWeight 30,000→31,000 per copy. Official notes verify TH19 unlock, two-copy maximum, two levels, and merge inputs. |
| Merge 1 max Archer Tower + 1 max Scattershot per new Firecracker Tower | Archer Tower level 21 = 1,577; Scattershot level 7 = 23,850; Firecracker level 1 = 30,000; net static change = +4,573 per merge. |

Static numbers are from `tonykslee/Gaming-Progression-Tracking` snapshot `clash-of-clans/weight-data/snapshots/2026-11-23-clashy-71ed75d6.json`, file blob `89b0a0e7d3bc425deccf298eadca533cf5f3dd30`. Its upstream is `ClashKingInc/clashy.py` processed `coc/static/static_data.json`, blob `71ed75d6d186171c79a9d9061dbd32fdc4635bea`, captured 2026-11-23. The GitHub connector currently reports the tracker repository as private, so outside visitors cannot access that complete snapshot. This package exposes only the used static values and their provenance in [`weight-data.mjs`](weight-data.mjs), and links to the public upstream source. The upstream data owner states that it has not been independently extracted from the Supercell CDN. `null` is unavailable, never treated as zero.

Supercell’s November 16, 2026 release notes verify the new-defense counts and merge recipe: <https://supercell.com/en/games/clashofclans/blog/release-notes/the-clash-of-titans-update-is-rolling-out/>. Its Fan Content Policy is <https://supercell.com/en/fan-content-policy/>. No game art or logos are included. **Before public activation, the owner must review whether publishing these derived numeric rows and this fan-made calculator complies with source redistribution terms and the current Fan Content Policy.** The source snapshot’s licensing is not established by this handoff.

## Weight estimate

The exact output is the net change in the covered static `StrengthWeight` rows. It is not displayed visible war weight and does not represent the whole base. A second range applies the existing exploratory `0.07–0.12 × covered static delta` sensitivity to a measured visible defensive war-weight anchor. It is intentionally labeled provisional and unvalidated for TH19, rounded to roughly 1,000, and is not a calibrated confidence interval or guarantee. The goal comparison is only a distance from the entered goal; it does not imply a CWL league placement. Actual game rounding, hidden terms, other defense systems, and source changes can alter results.

The calculator supports only TH19 because its broader copy caps, prerequisites, and item coverage cannot be safely established from the current source. The visitor declares relevant starting counts; the site does not verify them against a village. Multiple scenario actions apply in order, and each upgrade or merge consumes the declared copies. Unsupported equipment and defenses—including missing Guardian Shrine weights—are unavailable.

## Local preview and tests

From the repository root:

```sh
python3 ops/weights/preview.py
```

Open `http://127.0.0.1:8766/`; stop with Ctrl-C. Only GET and HEAD are supported. Unknown paths return 404. The local server sends the same restrictive CSP and browser security headers as the Caddy handoff.

Run model and static preview contract tests:

```sh
node --test ops/weights/model.test.mjs && python3 -m unittest ops/weights/test_preview.py
```

Validate and exercise the Caddy handoff on the repository-pinned image in a disposable local container:

```sh
bash ops/weights/check-caddy.sh
```

The check validates a temporary version of the fragment, starts Caddy on loopback port 18765, checks GET/HEAD for every allowed path, checks POST 405 and unknown paths 404, verifies CSP, then removes the container. It requires Docker and uses the same pinned Caddy image digest as the ingress compose file.

## Inactive domain handoff — owner activation required

The separate [`weights-route.caddy.fragment`](weights-route.caddy.fragment) is not included by any live Caddy file. It serves only `/`, `/index.html`, `/app.mjs`, `/model.mjs`, `/weight-data.mjs`, and `/styles.css`, for GET and HEAD. Unsupported methods return 405, unknown paths return 404, and there is no reverse proxy or catch-all upstream. CSP disables connections and third-party resources.

The owner has reported an A record for `weights.duskhq.xyz` to `192.99.70.6` (TTL 600). This checkout does not verify or change DNS. Before activation, the operator must confirm that the target address is still correct and that the existing Caddy instance will obtain a certificate for the host. DNS resolution alone does not prove HTTPS or app health.

### Prepared deployment procedure (not run here)

1. Obtain explicit owner approval for activating this host. Complete the source redistribution/Fan Content Policy review above first.
2. Review the exact PR head and successful required CI. On the production operator’s machine, confirm the existing Caddy checkout, include paths, active site blocks, TLS automation and free `/srv/dusk-weights` destination using the repository’s current ingress procedure. Do not overwrite an existing path. Stop on ambiguity.
3. Transfer this whole package to an isolated staging directory, for example `/srv/dusk-weight-staging/<reviewed-commit>/`, then run `cd /srv/dusk-weight-staging/<reviewed-commit> && sha256sum -c SHA256SUMS`. Create `/srv/dusk-weights/releases/<reviewed-commit>/` and copy only `index.html`, `app.mjs`, `model.mjs`, `weight-data.mjs`, and `styles.css` there as root-owned mode `0644`. As the host operator, run `ln -s releases/<reviewed-commit> /srv/dusk-weights/current.next && mv -Tf /srv/dusk-weights/current.next /srv/dusk-weights/current` to switch versions atomically. Serve it read-only to Caddy and keep the previous release directory for rollback.
4. Copy the inactive fragment into a new temporary full Caddy config used only for validation, then validate with the installed Caddy binary. Review the resulting config and confirm that this host has no proxy handler. Add the fragment to the approved live config only under the separate activation approval.
5. Validate the changed full config before reload. Reload through the existing ingress procedure. Verify the final HTTPS host with GET and HEAD for each of `/`, `/index.html`, `/app.mjs`, `/model.mjs`, `/weight-data.mjs`, and `/styles.css`; verify POST is 405 and `/api`, `/anything`, and missing asset paths are 404. Confirm all security headers, no calls to external hosts, and no credentials. Monitor TLS and web logs using normal host procedures.

### Rollback

If any check fails after activation, remove only this host’s newly activated Caddy block, validate the restored full config, and reload through the normal procedure. Point the site back to its previous release with `ln -s releases/<previous-commit> /srv/dusk-weights/current.rollback && mv -Tf /srv/dusk-weights/current.rollback /srv/dusk-weights/current`. Keep DNS untouched. Verify `weights.duskhq.xyz` no longer serves the failed version and that neighboring hosts still respond. Do not stop/restart shared Caddy, alter certificates, DNS, API routing, or production app settings as a rollback shortcut.

## Review notes

- The file manifest is generated after implementation with `sha256sum README.md index.html app.mjs model.mjs weight-data.mjs styles.css weights-route.caddy.fragment preview.py check-caddy.sh model.test.mjs test_preview.py > SHA256SUMS` from this directory. Run `sha256sum -c SHA256SUMS` in the transferred versioned package before copying its serving assets.
- A local preview and disposable Caddy check are development evidence only, not production or DNS verification.
- No merge, deployment, route activation, DNS edit, or live Caddy change is part of this work.
