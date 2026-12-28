# Dusk API HTTPS ingress runbook

Tracking issue: [#2292](https://github.com/tonykslee/ClashCookies/issues/2292). Target: `https://api.duskhq.xyz/api/v1` (DNS `api.duskhq.xyz` → `192.99.70.6`, the OVH VPS).

**Status: prepared, not activated.** This repository change adds the ingress configuration, key tooling and validation. Nothing here has been applied to the VPS. Every step under [Activation](#activation) mutates production and needs the owner's separate approval. Repository evidence is verified by tests; live VPS facts are listed under [Preflight](#preflight-read-only) and are **UNKNOWN until an operator records them**.

## Design

```
Internet ──443/80──▶ dusk-ingress-caddy ──▶ clashcookies-app:8081   (Docker network clashcookies-prod_default)
                     (Caddy, own Compose project)   (API listener, not published to the host)
                                                    clashcookies-app:8080  health, loopback-published as 127.0.0.1:8085
```

- **Caddy** is the only public listener (`80/tcp` for certificate validation and the https redirect, `443/tcp`). It obtains and renews its Let's Encrypt certificate itself: no extra paid service, no cron, no package install (the image is pinned by digest and pulled by Docker).
- **Only allowlisted GET paths reach the bot.** Caddy matches `/api/v1/commands`, `/api/v1/fwa/layouts`, `/api/v1/changelog`, `/api/v1/fwa/blacklist-clans`, `/api/v1/members/me`, `/api/v1/clans`, `/api/v1/clans/{tag}/members`, `/api/v1/rosters`, `/api/v1/rosters/{id}` and `/api/v1/cwl/clans/{tag}/{rotation,round,participants}` case-sensitively, and logs a fixed route name instead of a tag or ID. The changelog returns only immutable published public release-note fields without a bearer; only `https://duskhq.xyz` receives an `Access-Control-Allow-Origin` response header. The blacklist snapshot requires its own optional route-only bearer, independent from general and member credentials. The [roster paths](../api/clans-and-rosters.md#activation) and [CWL paths](../api/cwl.md#activation) stay off until their own role allowlists are set. The member path requires the [separate member configuration](../api/member-context.md#legacy-coexistence-and-activation) and the bot enforces both credentials. Caddy answers unlisted paths, including `/healthz`, without forwarding them. Other methods get `405`, and request bodies get `413`.
- **Interactive documentation** is served by Caddy itself at `https://api.duskhq.xyz/docs`. The five exact GET paths are `/docs`, `/docs/openapi.json`, `/docs/init.js`, `/docs/assets/swagger-ui.css` and `/docs/assets/swagger-ui-bundle.js`. The contract is mounted read-only from `docs/api/openapi.json`. The Swagger UI assets (`swagger-ui-dist@5.36.0`, Apache-2.0) are vendored and pinned by `SHA256SUMS`. The CSP confines the page to its own origin. Commands and layouts support **Try it out** with a general bearer key kept in page memory. Member and blacklist registry operations are documentation-only; their dedicated credentials are not collected by the page. Caddy strips the request, including its headers and query, from logs. The documentation remains available while the bot is down.
- **The raw API listener stays private.** The bot listens on `0.0.0.0:8081` *inside its container only* (`DUSK_API_HOST=0.0.0.0`), reachable by container name on the private production Docker network. It is **not** published to the host, so it cannot be reached on `192.99.70.6:8081`, and the immutable lifecycle's single published port (`127.0.0.1:8085→8080`, health) is unchanged. The database and health listener are untouched.
- **The API still authenticates every request** (bearer service key, per-key and failed-auth rate limits, concurrency and size caps). Caddy adds TLS, route allow-listing and size/time bounds; it does not replace the key.
- **Outage behavior:** if the bot is restarting or down, Caddy answers `503` `{"error":{"code":"data_unavailable",…}}` within about 2 seconds (`504` `timeout` for a stalled read). Consumers keep their last good copy, as documented in [the API guide](../api/README.md).
- **Logs:** Caddy writes one JSON line per request to its container log (rotated, 3 × 10 MB) containing only time, status, size, duration, a request ID and, for matched routes, a fixed route name. The whole request object (target, query, headers, caller address) is dropped from both the access log and the default logger that carries proxy and server errors, because callers control all of it. Real-Caddy regression tests send markers in the path, query, headers, Host, body and raw malformed requests, with the app up and down, and require that none appear. Keys are never logged by either side.
- **Resources:** Caddy is capped at 0.5 CPU, 96 MiB RAM, 128 processes and 30 MB of logs. It runs read-only, with no capabilities except binding ports 80/443, and no Docker socket.

### What survives what

| Event | Effect |
| --- | --- |
| Normal activation (container recreated under the same name on the same network) | Caddy resolves `clashcookies-app` on each new connection. Callers see `503` only while the app is down, then recover with no ingress action (validated, see below). The ingress is a separate Compose project the deploy scripts never touch. |
| Rollback to an older build | The runtime file is unchanged. A build without the API ignores the `DUSK_API_*` settings; Caddy then serves the `503` envelope. |
| Host reboot | **The application does not come back by itself.** The immutable lifecycle starts the app with restart policy `no` and automatic restart is disabled by design; it returns only through an owner-approved explicit restart or activation. Caddy has `restart: unless-stopped`, so it returns with the Docker daemon if the daemon starts at boot (verify in preflight) and serves `503` until the app is started. |
| `POLLING_MODE=mirror` | The API does not start (`event=not_started reason=mirror_mode`); the ingress answers `503`. Only the active runtime serves it. |

### How runtime configuration changes (verified, and its limit)

The API settings and keys live in the private runtime file (`DEPLOY_RUNTIME_ENV_FILE`). Reading `scripts/immutable_runtime_lifecycle.py` and proving it with `tests/test_immutable_runtime_lifecycle.py`:

- **Activation applies the file.** `activate` builds the candidate contract from the file as it is at that moment, stops the incumbent by identity (`_stop_exact` checks the singleton, labels, release and image, not its environment), starts the new container with `--env-file`, then verifies that container against the same file. An edit made *before dispatching an owner-approved activation* is therefore applied safely.
- **A committed-runtime restart refuses an edited file.** `restart_committed` re-derives the contract from the current file and runs `_inspect_exact` on the incumbent, which was started from the old text; `container runtime environment is substituted` is raised and the restart is marked `recovery-required`. Tested for initial enablement, adding a key (rotation) and removing one of several keys (revocation). Deleting settings outright is not detected by that check; no step here relies on that gap, and nothing here weakens or works around the check.
- **An edit during an activation** (after the candidate starts, before its health check) is refused the same way.
- **Consequence:** the file must equal what the running container started with except inside an approved activation window. Run `dusk-api-keys.sh` only then. A stray edit does not affect the running app, but arms a failure for the next committed-runtime restart.

**Owner decision: activation-based configuration.** Configuration-only restart or rotation improvements are deferred to [#2235](https://github.com/tonykslee/ClashCookies/issues/2235) until after the first successful ingress; this PR neither changes the immutable lifecycle nor duplicates authentication in Caddy. Limitation as it stands: no supported path changes the environment of the running release between activations. Initial enablement coincides with the first activation of a build containing the API, which is needed anyway. Key rotation takes two activations (add the new key; later remove the old one). Until the owner decides otherwise: emergency revocation is `docker stop dusk-ingress-caddy` (immediate, no lifecycle involvement), then the key is removed at the next activation. Faster routine rotation is tracked in #2235, not here.

Deployment safeguards, resource budgets, the pinned immutable runtime and its exact-container verification are unchanged. No firewall or host package change is part of the repository change.

## Layout presentation privacy (verified before publication)

Layout responses are an allow-list built in `src/services/api/fwaLayoutsResource.ts`; no stored author, guild, channel, message or confirmer column is copied. Free text goes through `publicLayoutPresentation.ts`. This change adds one rule found during review: **Clash player tags are now removed from titles and descriptions**.

Evidence in this repository (`tests/duskApi.presentation.test.ts`, `tests/duskApi.server.test.ts`, `tests/duskApi.ingress.test.ts`): mentions, snowflakes (including look-alike and zero-width variants), Discord links/hosts, emails, handles, URLs, markup, player tags, non-canonical layout links, query-bearing and Discord-hosted images, and all private row columns, run through the real handler with hostile stored rows, then through the same checker used for production.

**Production data is UNKNOWN until a person has read it.** A pattern scanner cannot judge free text or who owns an image host. So, before any key leaves the operator: run `node dusk-api-external-check.js --review` (it prints every layout's title, description, link and image URL, and the distinct image hosts), and have the owner read all of it. The endpoint returns at most 100 layouts per request, so when it reports `truncated` the script re-reads by town hall and refuses (`review incomplete, do not share the key`) unless the pieces add up to the reported total; the automated privacy scan covers the same complete set. Confirm each image host is one the owner is willing to have consumers' visitors load images from; images are third-party URLs members supplied. Then run the automated checks. If anything is wrong, stop the ingress, and fix the presentation code (or the stored data) before retrying; do not hand the key over.

## Preflight (read-only)

Run on the VPS as the operator; none of these change anything. Record UTC time and the output in the issue.

```bash
date -u +%FT%TZ; docker version --format '{{.Server.Version}}'; docker compose version
docker ps --format '{{.Names}}\t{{.Image}}\t{{.Ports}}'
docker inspect clashcookies-app --format '{{.HostConfig.NetworkMode}} {{json .NetworkSettings.Ports}} {{.State.Status}}'
docker network inspect clashcookies-prod_default --format '{{range .Containers}}{{.Name}} {{end}}'
systemctl is-enabled docker     # the ingress returns after a reboot only if the daemon starts at boot
ss -ltnH | awk '{print $4}' | sort
sudo ufw status verbose        # or the firewall tool actually in use
getent hosts api.duskhq.xyz
```

Expected: `clashcookies-app` is on `clashcookies-prod_default` and publishes only `127.0.0.1:8085→8080`; nothing listens on `:80` or `:443` yet (if something does, stop and report); Docker Compose is present (the observability stack already uses it); `api.duskhq.xyz` resolves to `192.99.70.6` (from a second machine also check `dig +short api.duskhq.xyz @1.1.1.1`). **Do not** print `docker inspect` of `Config.Env`: it contains secrets. Docker-published ports bypass `ufw`, which is why the ingress publishes only 80/443 and the API is never published.

Also confirm the running build contains the API (`docker logs clashcookies-app` after activation shows `[dusk-api] event=listening`), i.e. the REST API foundation has been promoted through the normal `dev` → `main` release.

## Activation

Requires explicit owner approval. The ingress itself (steps 5-7) touches no part of the application; the API settings and keys (step 2) do, and that needs a release.

**A new release SHA is required.** The runtime file is read only when an activation starts the candidate (see above). The only supported activation is the owner-operated [`scripts\deploy-prod.cmd`](../deployment.md#owner-operated-windows-entry-point-2235) for a newly promoted `dev` → `main` revision; it derives every release value anew, never reuses historical ones, and does not retry a SHA that was already prepared or released. So enabling the API, rotating a key or fixing a mistake each costs a new promoted SHA containing the API; re-running the launcher for the SHA that is already live is not a way to apply a file edit.

**There is no pause for the file edit.** After the single `y/N` confirmation the launcher runs delivery, preparation, both signed authorities, request publication, dispatch and final verification in one run. The only later stop is a second question when the receiver's binding names a migration the first confirmation did not cover; declining there leaves a prepared operation needing manual reconciliation, not a window for editing. Therefore the runtime file is edited **before** the launcher is invoked, is left alone until it reports final verification, and every launcher step is assumed to read it.

1. **Stage and verify the files from the exact approved commit.** Any failure in this step **stops the procedure**: do not stage, edit, open ports or continue until the cause is understood. On a trusted workstation with the repository, set `SHA` to the commit the owner approved (the promoted `main` SHA, or the `dev` SHA of this change) and build an independent manifest from git itself, not from the files being transferred. Run it as a script or with `set -euo pipefail` so a failure cannot be missed:
   ```bash
   set -euo pipefail
   SHA=<approved-sha>; STAGE=$(mktemp -d)
   git cat-file -e "$SHA^{commit}"
   git archive "$SHA" ops/ingress docs/api/openapi.json | tar -x -C "$STAGE"
   for f in $(git ls-tree -r --name-only "$SHA" -- ops/ingress docs/api/openapi.json | LC_ALL=C sort); do
     printf '%s  %s\n' "$(git show "$SHA:$f" | sha256sum | cut -d' ' -f1)" "$f"
   done > /tmp/ingress.sha256
   (cd "$STAGE" && sha256sum -c /tmp/ingress.sha256)          # exits non-zero on any mismatch or missing file
   (cd "$STAGE/ops/ingress/docs" && sha256sum -c SHA256SUMS)  # the pinned Swagger UI files and page
   sha256sum /tmp/ingress.sha256                              # note this digest
   ```
   Copy `$STAGE/ops/ingress`, `$STAGE/docs/api/openapi.json` and `/tmp/ingress.sha256` to the VPS as the root-owned tree `/opt/dusk-ingress/` (`/opt/dusk-ingress/ops/ingress/…` and `/opt/dusk-ingress/docs/api/openapi.json`; the relative mount in `docker-compose.yml` depends on that layout). On the VPS repeat the check under the same rule (a failed line, a digest that differs from the workstation's, or any output from `diff` means stop):
   ```bash
   set -euo pipefail
   cd /opt/dusk-ingress
   sha256sum /tmp/ingress.sha256            # must equal the digest noted on the workstation (compare over a second channel)
   sha256sum -c /tmp/ingress.sha256         # exits non-zero on any mismatch
   diff <(find ops docs -type f | LC_ALL=C sort) <(awk '{print $2}' /tmp/ingress.sha256 | LC_ALL=C sort)   # no output = no extra or missing file
   ```
   Optionally confirm the Swagger UI package itself: `npm view swagger-ui-dist@5.36.0 dist.integrity` must equal the integrity in `ops/ingress/docs/assets/README.md`. `dusk-api-keys.sh` is run from the staged tree (`ops/ingress/dusk-api-keys.sh`). A checksum that is merely copied alongside the files, or "matches the PR" by eye, proves nothing and is not accepted.
2. **Edit the runtime file before invoking the launcher, with a private recovery copy.** As the user that owns the file (no `sudo`; the immutable runtime refuses a file that is not private and owned by the deploying user). Never print the file, a key or `docker inspect` environment output. Every check below **stops the procedure on failure** (`set -euo pipefail`; an explicit `exit 1`); do not continue past a failed copy, checksum or mode check.
   ```bash
   set -euo pipefail
   ENV_FILE=<DEPLOY_RUNTIME_ENV_FILE>
   umask 077
   RECOVERY=$(mktemp -d "$HOME/.dusk-env-recovery.XXXXXX")                     # mode 0700, private
   cp -p -- "$ENV_FILE" "$RECOVERY/runtime.env.before"
   cmp -- "$ENV_FILE" "$RECOVERY/runtime.env.before"                           # non-zero exit if the copy differs
   sha256sum "$ENV_FILE" | cut -d' ' -f1 > "$RECOVERY/before.sha256"
   stat -c '%a %U:%G' "$ENV_FILE" > "$RECOVERY/before.mode"
   [ "$(cut -d' ' -f1 "$RECOVERY/before.mode")" = 600 ] || { echo "STOP: runtime file is not mode 600" >&2; exit 1; }
   # Identity of the running container the file currently belongs to. No environment is printed.
   docker inspect clashcookies-app --format '{{.Id}} {{.State.StartedAt}}' > "$RECOVERY/container.before"
   bash ops/ingress/dusk-api-keys.sh "$ENV_FILE" generate    # prints the key ONCE on stdout; copy it straight into the secret store
   printf 'DUSK_API_ENABLED=true\nDUSK_API_HOST=0.0.0.0\n' >> "$ENV_FILE"   # skip lines already present
   bash ops/ingress/dusk-api-keys.sh "$ENV_FILE" status      # fingerprints only
   sha256sum "$ENV_FILE" | cut -d' ' -f1 > "$RECOVERY/after.sha256"            # the bytes the launcher will use
   ```
   `DUSK_API_PORT` keeps its default `8081`. The recovery directory holds a full copy of the secrets in the file: keep it `0700`, never commit, copy or paste it, and delete it (`shred -u "$RECOVERY"/*; rmdir "$RECOVERY"`) only once the outcome is settled.
3. **Run the launcher** from the owner's workstation for the new promoted SHA (`scripts\deploy-prod.cmd`, one `y/N` confirmation). Do not touch the runtime file again until it reports final verification.
4. **Decide the outcome from facts, then keep the file, restore it, or reconcile.** Release identity alone never establishes which environment bytes the running container uses: a rollback recreates the incumbent release from the *current* file (`scripts/immutable_runtime_lifecycle.py` rollback, which finalizes its target against the file's current bytes), so an "old release" can be running on the **edited** file. Check `scripts\deploy-prod.cmd --status` and, on the VPS, `docker logs clashcookies-app 2>&1 | grep 'dusk-api'`, `docker port clashcookies-app` and the container identity (`docker inspect clashcookies-app --format '{{.Id}} {{.State.StartedAt}}'`).
   - **The new release is active and verified** (the launcher reported final verification; the log shows `event=listening host=0.0.0.0 port=8081 key_count=1`): keep the file. It now equals what the running container started from. Delete the recovery copy.
   - **Restore only if all three hold:** (a) the container identity equals `$RECOVERY/container.before`, i.e. the original container incarnation was never stopped or recreated, whatever its release; (b) `--status` shows the operation settled with no receiver mutation (declined, or stopped before any mutation), not in progress, `recovery-required` or unresolved; (c) the file still hashes to `$RECOVERY/after.sha256`, so nobody else changed it. Then put the original bytes back; each check stops the procedure on failure, and a failure after the file was replaced means stop and reconcile, not retry:
     ```bash
     set -euo pipefail
     [ "$(docker inspect clashcookies-app --format '{{.Id}} {{.State.StartedAt}}')" = "$(cat "$RECOVERY/container.before")" ] || { echo "STOP: container was recreated; reconcile" >&2; exit 1; }
     [ "$(sha256sum "$ENV_FILE" | cut -d' ' -f1)" = "$(cat "$RECOVERY/after.sha256")" ] || { echo "STOP: file changed since the edit; reconcile" >&2; exit 1; }
     install -m 600 -- "$RECOVERY/runtime.env.before" "$ENV_FILE.restore"
     mv -f -- "$ENV_FILE.restore" "$ENV_FILE"
     [ "$(sha256sum "$ENV_FILE" | cut -d' ' -f1)" = "$(cat "$RECOVERY/before.sha256")" ] || { echo "STOP: restored checksum differs" >&2; exit 1; }
     [ "$(stat -c '%a %U:%G' "$ENV_FILE")" = "$(cat "$RECOVERY/before.mode")" ] || { echo "STOP: restored mode or owner differs" >&2; exit 1; }
     echo "restored and verified"
     ```
     A key generated for that attempt is discarded with the file; do not hand it out.
   - **Anything else** (the container was recreated, including a rollback to the previous release; the operation is unsettled; the identity or status cannot be established; the new release is running but not verified): **do not restore, edit or delete anything.** Use the canonical, owner-approved reconciliation: [runbook section 9](production-immutable-first-release.md) for the named operation, then `scripts\deploy-prod.cmd --resolve-operation <operation-id> --resolution-evidence <file>`. A later release needs a new promoted SHA. Keep the recovery directory until that is settled.
5. **Open the firewall** for `80/tcp` and `443/tcp` to the VPS (host firewall and the OVH network firewall, if used). Leave everything else as it is. Port 80 is required for certificate issuance and renewal.
6. **Start the ingress:**
   ```bash
   cd /opt/dusk-ingress/ops/ingress && docker compose up -d
   docker logs -f dusk-ingress-caddy      # expect "certificate obtained successfully" for api.duskhq.xyz
   ```
   If DNS has not propagated or port 80 is blocked, Caddy retries with back-off and serves nothing; fix the cause and watch the log. Do not repeatedly recreate the container (Let's Encrypt rate limits); the certificate is kept in the `dusk-ingress_caddy_data` volume.
7. **Review, then validate, from a machine that is not the VPS.** Node 18+ is needed, and **no checkout** on that machine: the expected hashes are computed once on a trusted workstation that has the repository, and the external machine only compares against them. Any mismatch **stops the procedure**; the script is never run after one.
   ```bash
   # Trusted workstation, with the repository:
   SHA=<approved-sha>
   git show "$SHA:scripts/dusk-api-external-check.js" | sha256sum | cut -d' ' -f1   # EXPECTED_SCRIPT
   git show "$SHA:docs/api/openapi.json" | sha256sum | cut -d' ' -f1                # EXPECTED_SPEC

   # External machine, with only those two values:
   set -euo pipefail
   EXPECTED_SCRIPT=<digest>; EXPECTED_SPEC=<digest>
   curl -fsSLO https://raw.githubusercontent.com/tonykslee/ClashCookies/<approved-sha>/scripts/dusk-api-external-check.js
   [ "$(sha256sum dusk-api-external-check.js | cut -d' ' -f1)" = "$EXPECTED_SCRIPT" ] || { echo "STOP: script does not match the approved commit" >&2; exit 1; }
   [ "$(curl -fsS https://api.duskhq.xyz/docs/openapi.json | sha256sum | cut -d' ' -f1)" = "$EXPECTED_SPEC" ] || { echo "STOP: served spec differs from the approved commit" >&2; exit 1; }
   read -rs DUSK_API_KEY && export DUSK_API_KEY
   node dusk-api-external-check.js --review              # owner reads every layout and image host
   node dusk-api-external-check.js --ip 192.99.70.6
   ```
   Then open `https://api.duskhq.xyz/docs` in a browser, **Authorize** with the key (pasted only into the page), and **Try it out** `GET /api/v1/commands`; close the tab and reload to see the token is gone. The script checks DNS, certificate trust/expiry/TLS version, http→https redirect, 401 without or with a wrong key, both endpoints' shape, the privacy scan above, unlisted paths and methods, no server disclosure, and that ports 8080, 8081, 8085, 5432, 2019, 3000 and 9428 refuse connections on `192.99.70.6`. Every line must be `PASS`.
8. **Prove outage behavior** (optional, approved window only): `docker stop clashcookies-app`-style actions are production changes. The repository tests already prove the `503` envelope against a real Caddy; if a live drill is wanted, the owner approves it separately.
9. **Credential handoff** (the maintainer of the website, never over chat, issues, or Discord in plaintext): the owner either sets the Vercel project variables themselves or sends the key once through an end-to-end-encrypted one-time share, then deletes it. The website sets `DUSK_API_URL=https://api.duskhq.xyz/api/v1` and `DUSK_API_KEY=<key>` as **server-side, sensitive** variables only (never `NEXT_PUBLIC_*`, never client code). Give each consumer its own key so one can be revoked alone (at most 4 keys). Record only the key's fingerprint in the issue.
10. Record exact SHA, UTC times and the check output in #2292. Close nothing until the website demonstrates a real request through Vercel.

**Logs site overlay:** if [the Grafana ingress](grafana-https-ingress.md) is installed, plain `docker compose up`
here drops `logs.duskhq.xyz` (the API is unaffected). Re-run that installer afterwards.

## War archive for developer applications

`GET /api/v1/fwa/wars` and `/api/v1/fwa/wars/{warId}/roster` answer 404 unless `DUSK_API_ARCHIVE_INGRESS=on` is set for the ingress container. When on, only [developer application](../api/developer-access.md) credentials are forwarded. Turning it on needs its own approval; turning it off closes outside access at once.

## Key rotation and revocation

`ops/ingress/dusk-api-keys.sh ENV_FILE status|generate|revoke FINGERPRINT` edits only the `DUSK_API_KEYS` line (atomic write, mode 0600, other lines byte-identical, never prints a stored key, refuses to remove the last key, refuses a file with duplicate or malformed keys). Key values are handled by shell builtins and pipes only, never as arguments of another process, so they are not visible in the process list. The optional `DUSK_API_BLACKLIST_READ_KEY` is a separate single route-only value and is not managed by this general-key helper; removing or replacing that variable revokes it on the next owner-approved activation. Because the file is applied only by an activation (see above), each change below takes effect at the next owner-approved activation of a new release SHA; edit before invoking the launcher, with the private recovery copy from step 2 of [Activation](#activation), and not at any other time.

- **Rotate (two activations):** activation 1 carries the new key alongside the old one (`generate`); give the new key to the consumer and confirm it works; activation 2 carries `revoke <old fingerprint>`.
- **Revoke a leaked key now:** `docker stop dusk-ingress-caddy`. That cuts all external access immediately without touching the bot (the API also rate-limits repeated bad keys: 30 failed attempts per minute across all callers). Keep the ingress stopped until the next activation removes the key, then `docker start dusk-ingress-caddy`.
- Keys are 256-bit random values. Treat the runtime file like the other secrets in it.

## Rollback

- **Remove public exposure** (instant, bot unaffected): `cd /opt/dusk-ingress/ops/ingress && docker compose down` (never `-v`; that would delete the certificate), then close `80/443` if they were opened only for this.
- **Disable the API:** `docker compose down` above is enough for exposure (the documentation goes with it). Removing `DUSK_API_ENABLED` from the file is applied by the next activation of a new release SHA.
- **Revert the application:** use the normal rollback. No ingress or key change is needed (see the table above).
- The repository change itself reverts as one PR; it has no database, schema, scheduler or runtime-lifecycle change.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| Caddy log repeats ACME errors | DNS not yet public, port 80 not reachable from the internet, or a firewall in front of the VPS |
| `503 data_unavailable` for a long time | the bot is down, in mirror mode, runs a build without the API, or `DUSK_API_ENABLED`/`DUSK_API_HOST` are missing (bot log: `event=not_started`) |
| Activation blocked with `application occupants: …` | The lifecycle's singleton check names each conflicting container by sanitized name, short ID, state and evidence kind. The ingress container (`dusk-ingress-caddy`, image `caddy`, ports 80/443, no ClashCookies labels, command or port) is not an application occupant and needs no exclusion (tested); an occupant named in the message is something else on the host and follows the deployment runbook |
| `401` with the right key | key not yet loaded (activation pending), copied with whitespace, or revoked; compare `status` fingerprints |
| `429` | per-key limit (120/min) or failed-auth limit; honor `Retry-After` |
| `404` on a valid route | wrong path (case, trailing slash) |

## Validation in this repository

| Evidence | What it proves | Where |
| --- | --- | --- |
| `tests/test_immutable_runtime_lifecycle.py` (env tests) | Committed-runtime restart refuses an edited file for enablement, rotation and revocation; a fresh start from the edited file verifies; a mid-activation edit is refused | CI |
| `tests/duskApi.ingress.test.ts` (contract, keys, scanner, hostile data) | Routes, ports, image pin, limits, network/container names read from the deploy script, key script, privacy scanner, real handler end to end | CI |
| `tests/duskApi.ingress.test.ts` (real Caddy group) | Production `Caddyfile` against the real handler: route/method/body/case/traversal variants, log hygiene with the app up and down, outage envelope. Runs when `caddy` is on `PATH` or `CADDY_BIN` is set; skipped in CI | local |
| `tests/test_immutable_runtime_lifecycle.py` (ingress occupant test) | With the current singleton classification, the ingress container beside the production inventory is not an application occupant, and the singleton check still passes | CI |
| `tests/duskApi.ingress.test.ts` (documentation groups) | The five documentation URLs, case/trailing-slash/traversal variants, `405` for non-GET, CSP without third parties or eval, the OpenAPI file mounted not copied, the pinned SHA-256 of every served file, Swagger UI configured without persistence, and that documentation requests never reach the bot or the log | CI (contract) and local (real Caddy) |
| `ops/ingress/validate-compose.sh` | The actual pinned Compose container on an isolated scratch Docker network: hardening, limits, published ports, routing, `503` when the upstream is destroyed, automatic recovery after the upstream is recreated under the same name with a new address, log hygiene, and the documentation (byte-identical spec, pinned asset hashes, served during the outage). Refuses to run where production names exist | scratch Docker host |

Also checked once by hand on this change with a headless browser against the real Caddyfile and a stub upstream: the page loads under its CSP with no console errors, makes requests only to its own origin, **Authorize** + **Try it out** send `Authorization: Bearer <token>` to `/api/v1/commands` and nothing else, and `localStorage`, `sessionStorage` and cookies stay empty. That check is not automated in CI.

Not covered by anything in the repository, only by the live steps above: TLS issuance, public DNS, firewall, Docker starting at boot, production layout data, and the Vercel integration. Unknown-Host requests (for example by IP) receive an empty `200` from Caddy and reach nothing.
