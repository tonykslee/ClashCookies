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
- **Only two routes** reach the bot: `GET /api/v1/commands` and `GET /api/v1/fwa/layouts`, matched exactly (case-sensitive, no prefixes, no trailing slash). Everything else, including `/healthz`, is answered by Caddy with the API's JSON error envelope and never forwarded. Other methods get `405`, request bodies `413`.
- **The raw API listener stays private.** The bot listens on `0.0.0.0:8081` *inside its container only* (`DUSK_API_HOST=0.0.0.0`), reachable by container name on the private production Docker network. It is **not** published to the host, so it cannot be reached on `192.99.70.6:8081`, and the immutable lifecycle's single published port (`127.0.0.1:8085→8080`, health) is unchanged. The database and health listener are untouched.
- **The API still authenticates every request** (bearer service key, per-key and failed-auth rate limits, concurrency and size caps). Caddy adds TLS, route allow-listing and size/time bounds; it does not replace the key.
- **Outage behavior:** if the bot is restarting or down, Caddy answers `503` `{"error":{"code":"data_unavailable",…}}` within about 2 seconds (`504` `timeout` for a stalled read). Consumers keep their last good copy, as documented in [the API guide](../api/README.md).
- **Logs:** Caddy writes one JSON line per request to its container log (rotated, 3 × 10 MB) containing only time, status, size, duration, a request ID and, for the two real routes, the fixed route name. The whole request object (target, query, headers, caller address) is dropped from both the access log and the default logger that carries proxy and server errors, because callers control all of it. Real-Caddy regression tests send markers in the path, query, headers, Host, body and raw malformed requests, with the app up and down, and require that none appear. Keys are never logged by either side.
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

Requires explicit owner approval, in this order. Stage 1 and 2 touch no public listener.

1. **Stage the files** from the approved commit (checksum against the PR), root-owned, e.g. `/opt/dusk-ingress/Caddyfile` and `/opt/dusk-ingress/docker-compose.yml`, plus `dusk-api-keys.sh`. No other file is needed.
2. **Edit the runtime file inside the approved activation window, before dispatching it.** As the user that owns the file (no `sudo`; the immutable runtime refuses a file that is not private and owned by the deploying user):
   ```bash
   ENV_FILE=<DEPLOY_RUNTIME_ENV_FILE>
   bash dusk-api-keys.sh "$ENV_FILE" generate      # prints the key ONCE on stdout; copy it straight into the secret store
   printf 'DUSK_API_ENABLED=true\nDUSK_API_HOST=0.0.0.0\n' >> "$ENV_FILE"   # skip lines already present
   bash dusk-api-keys.sh "$ENV_FILE" status        # fingerprints only
   ```
   `DUSK_API_PORT` keeps its default `8081`. Then dispatch the owner-approved `Deploy Production` activation of a build that contains the API. The file is read when the candidate starts. **Do not use a committed-runtime restart to apply it** (it refuses an edited file, see above), and do not edit the file again until this activation has completed. Afterwards verify `docker logs clashcookies-app 2>&1 | grep 'dusk-api'` shows `event=listening host=0.0.0.0 port=8081 key_count=1`, and that `docker port clashcookies-app` is unchanged.
3. **Open the firewall** for `80/tcp` and `443/tcp` to the VPS (host firewall and the OVH network firewall, if used). Leave everything else as it is. Port 80 is required for certificate issuance and renewal.
4. **Start the ingress:**
   ```bash
   cd /opt/dusk-ingress && docker compose up -d
   docker logs -f dusk-ingress-caddy      # expect "certificate obtained successfully" for api.duskhq.xyz
   ```
   If DNS has not propagated or port 80 is blocked, Caddy retries with back-off and serves nothing; fix the cause and watch the log. Do not repeatedly recreate the container (Let's Encrypt rate limits); the certificate is kept in the `dusk-ingress_caddy_data` volume.
5. **Review, then validate, from a machine that is not the VPS** (Node 18+; the script is one file, no checkout needed):
   ```bash
   curl -fsSLO https://raw.githubusercontent.com/tonykslee/ClashCookies/<approved-sha>/scripts/dusk-api-external-check.js
   read -rs DUSK_API_KEY && export DUSK_API_KEY
   node dusk-api-external-check.js --review              # owner reads every layout and image host
   node dusk-api-external-check.js --ip 192.99.70.6
   ```
   It checks DNS, certificate trust/expiry/TLS version, http→https redirect, 401 without or with a wrong key, both endpoints' shape, the privacy scan above, unlisted paths and methods, no server disclosure, and that ports 8080, 8081, 8085, 5432, 2019, 3000 and 9428 refuse connections on `192.99.70.6`. Every line must be `PASS`.
6. **Prove outage behavior** (optional, approved window only): `docker stop clashcookies-app`-style actions are production changes. The repository tests already prove the `503` envelope against a real Caddy; if a live drill is wanted, the owner approves it separately.
7. **Credential handoff** (the maintainer of the website, never over chat, issues, or Discord in plaintext): the owner either sets the Vercel project variables themselves or sends the key once through an end-to-end-encrypted one-time share, then deletes it. The website sets `DUSK_API_URL=https://api.duskhq.xyz/api/v1` and `DUSK_API_KEY=<key>` as **server-side, sensitive** variables only (never `NEXT_PUBLIC_*`, never client code). Give each consumer its own key so one can be revoked alone (at most 4 keys). Record only the key's fingerprint in the issue.
8. Record exact SHA, UTC times and the check output in #2292. Close nothing until the website demonstrates a real request through Vercel.

## Key rotation and revocation

`ops/ingress/dusk-api-keys.sh ENV_FILE status|generate|revoke FINGERPRINT` edits only the `DUSK_API_KEYS` line (atomic write, mode 0600, other lines byte-identical, never prints a stored key, refuses to remove the last key, refuses a file with duplicate or malformed keys). Key values are handled by shell builtins and pipes only, never as arguments of another process, so they are not visible in the process list. Because the file is applied only by an activation (see above), each change below takes effect at the next owner-approved activation; do not run it outside an activation window.

- **Rotate (two activations):** activation 1 carries the new key alongside the old one (`generate`); give the new key to the consumer and confirm it works; activation 2 carries `revoke <old fingerprint>`.
- **Revoke a leaked key now:** `docker stop dusk-ingress-caddy`. That cuts all external access immediately without touching the bot (the API also rate-limits repeated bad keys: 30 failed attempts per minute across all callers). Keep the ingress stopped until the next activation removes the key, then `docker start dusk-ingress-caddy`.
- Keys are 256-bit random values. Treat the runtime file like the other secrets in it.

## Rollback

- **Remove public exposure** (instant, bot unaffected): `cd /opt/dusk-ingress && docker compose down` (never `-v`; that would delete the certificate), then close `80/443` if they were opened only for this.
- **Disable the API:** `docker compose down` above is enough for exposure. Removing `DUSK_API_ENABLED` from the file is applied by the next activation.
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
| `ops/ingress/validate-compose.sh` | The actual pinned Compose container on an isolated scratch Docker network: hardening, limits, published ports, routing, `503` when the upstream is destroyed, automatic recovery after the upstream is recreated under the same name with a new address, log hygiene. Refuses to run where production names exist | scratch Docker host |

Not covered by anything in the repository, only by the live steps above: TLS issuance, public DNS, firewall, Docker starting at boot, production layout data, and the Vercel integration. Unknown-Host requests (for example by IP) receive an empty `200` from Caddy and reach nothing.
