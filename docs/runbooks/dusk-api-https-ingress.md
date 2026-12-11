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
- **Logs:** Caddy writes one JSON line per request to its container log (rotated, 3 × 10 MB). Authorization headers, all request headers and caller addresses are removed. Keys are never logged by either side.
- **Resources:** Caddy is capped at 0.5 CPU, 96 MiB RAM, 128 processes and 30 MB of logs. It runs read-only, with no capabilities except binding ports 80/443, and no Docker socket.

### Why it survives deployments, restarts and rollback

| Event | Effect |
| --- | --- |
| Normal deploy / activation (container recreated under the same name on the same network) | Caddy resolves `clashcookies-app` on each new connection. Callers see `503` only while the app is down, then recover without any ingress action. The ingress is a separate Compose project the deploy scripts never touch. |
| Explicit runtime restart or host reboot | Keys and the three `DUSK_API_*` settings live in the existing private runtime configuration file (`DEPLOY_RUNTIME_ENV_FILE`, outside the immutable runtime), which the lifecycle re-reads and hashes on every start. Caddy has `restart: unless-stopped`. |
| Rollback to an older build | The runtime file is unchanged. A build without the API ignores the `DUSK_API_*` settings; Caddy then serves the `503` envelope. Nothing needs editing. |
| `POLLING_MODE=mirror` | The API does not start (`event=not_started reason=mirror_mode`); the ingress answers `503`. Only the active runtime serves it. |

Deployment safeguards, resource budgets, the pinned immutable runtime and its exact-container verification are unchanged. No firewall or host package change is part of the repository change.

## Layout presentation privacy (verified before publication)

Layout responses are an allow-list built in `src/services/api/fwaLayoutsResource.ts`; no stored author, guild, channel, message or confirmer column is copied. Free text goes through `publicLayoutPresentation.ts`. This change adds one rule found during review: **Clash player tags are now removed from titles and descriptions**.

Evidence in this repository (`tests/duskApi.presentation.test.ts`, `tests/duskApi.server.test.ts`, `tests/duskApi.ingress.test.ts`): mentions, snowflakes (including look-alike and zero-width variants), Discord links/hosts, emails, handles, URLs, markup, player tags, non-canonical layout links, query-bearing and Discord-hosted images, and all private row columns, run through the real handler with hostile stored rows, then through the same checker used for production.

**Production data is UNKNOWN until the first authenticated check is run.** [`scripts/dusk-api-external-check.js`](../../scripts/dusk-api-external-check.js) scans the live `/fwa/layouts` and `/commands` responses for these patterns. Do **not** hand the key to anyone until that scan passes and the owner has read the layouts output once (`curl -s -H "Authorization: Bearer $DUSK_API_KEY" https://api.duskhq.xyz/api/v1/fwa/layouts`). If it fails, revoke the key, and fix the presentation code before retrying.

## Preflight (read-only)

Run on the VPS as the operator; none of these change anything. Record UTC time and the output in the issue.

```bash
date -u +%FT%TZ; docker version --format '{{.Server.Version}}'; docker compose version
docker ps --format '{{.Names}}\t{{.Image}}\t{{.Ports}}'
docker inspect clashcookies-app --format '{{.HostConfig.NetworkMode}} {{json .NetworkSettings.Ports}} {{.State.Status}}'
docker network inspect clashcookies-prod_default --format '{{range .Containers}}{{.Name}} {{end}}'
ss -ltnH | awk '{print $4}' | sort
sudo ufw status verbose        # or the firewall tool actually in use
getent hosts api.duskhq.xyz
```

Expected: `clashcookies-app` is on `clashcookies-prod_default` and publishes only `127.0.0.1:8085→8080`; nothing listens on `:80` or `:443` yet (if something does, stop and report); Docker Compose is present (the observability stack already uses it); `api.duskhq.xyz` resolves to `192.99.70.6` (from a second machine also check `dig +short api.duskhq.xyz @1.1.1.1`). **Do not** print `docker inspect` of `Config.Env`: it contains secrets. Docker-published ports bypass `ufw`, which is why the ingress publishes only 80/443 and the API is never published.

Also confirm the running build contains the API (`docker logs clashcookies-app` after activation shows `[dusk-api] event=listening`), i.e. the REST API foundation has been promoted through the normal `dev` → `main` release.

## Activation

Requires explicit owner approval, in this order. Stage 1 and 2 touch no public listener.

1. **Stage the files** from the approved commit (checksum against the PR), root-owned, e.g. `/opt/dusk-ingress/Caddyfile` and `/opt/dusk-ingress/docker-compose.yml`, plus `dusk-api-keys.sh`. No other file is needed.
2. **Create the first key and enable the API** in the runtime configuration file, as the user that owns it (no `sudo`; the immutable runtime refuses a file that is not private and owned by the deploying user):
   ```bash
   ENV_FILE=<DEPLOY_RUNTIME_ENV_FILE>
   bash dusk-api-keys.sh "$ENV_FILE" generate      # prints the key ONCE on stdout; copy it straight into the secret store
   printf 'DUSK_API_ENABLED=true\nDUSK_API_HOST=0.0.0.0\n' >> "$ENV_FILE"   # skip lines already present
   bash dusk-api-keys.sh "$ENV_FILE" status        # fingerprints only
   ```
   `DUSK_API_PORT` keeps its default `8081`. Apply by the existing supported explicit committed-runtime restart or the next owner-approved activation (see [deployment](../deployment.md)); a plain `docker restart` does not re-read the file. Verify `docker logs clashcookies-app 2>&1 | grep 'dusk-api'` shows `event=listening host=0.0.0.0 port=8081 key_count=1`, and that `docker port clashcookies-app` is unchanged.
3. **Open the firewall** for `80/tcp` and `443/tcp` to the VPS (host firewall and the OVH network firewall, if used). Leave everything else as it is. Port 80 is required for certificate issuance and renewal.
4. **Start the ingress:**
   ```bash
   cd /opt/dusk-ingress && docker compose up -d
   docker logs -f dusk-ingress-caddy      # expect "certificate obtained successfully" for api.duskhq.xyz
   ```
   If DNS has not propagated or port 80 is blocked, Caddy retries with back-off and serves nothing; fix the cause and watch the log. Do not repeatedly recreate the container (Let's Encrypt rate limits); the certificate is kept in the `dusk-ingress_caddy_data` volume.
5. **Validate from a machine that is not the VPS** (Node 18+; the script is one file, no checkout needed):
   ```bash
   curl -fsSLO https://raw.githubusercontent.com/tonykslee/ClashCookies/<approved-sha>/scripts/dusk-api-external-check.js
   read -rs DUSK_API_KEY && export DUSK_API_KEY
   node dusk-api-external-check.js --ip 192.99.70.6
   ```
   It checks DNS, certificate trust/expiry/TLS version, http→https redirect, 401 without or with a wrong key, both endpoints' shape, the privacy scan above, unlisted paths and methods, no server disclosure, and that ports 8080, 8081, 8085, 5432, 2019, 3000 and 9428 refuse connections on `192.99.70.6`. Every line must be `PASS`.
6. **Prove outage behavior** (optional, approved window only): `docker stop clashcookies-app`-style actions are production changes. The repository tests already prove the `503` envelope against a real Caddy; if a live drill is wanted, the owner approves it separately.
7. **Credential handoff** (the maintainer of the website, never over chat, issues, or Discord in plaintext): the owner either sets the Vercel project variables themselves or sends the key once through an end-to-end-encrypted one-time share, then deletes it. The website sets `DUSK_API_URL=https://api.duskhq.xyz/api/v1` and `DUSK_API_KEY=<key>` as **server-side, sensitive** variables only (never `NEXT_PUBLIC_*`, never client code). Give each consumer its own key so one can be revoked alone (at most 4 keys). Record only the key's fingerprint in the issue.
8. Record exact SHA, UTC times and the check output in #2292. Close nothing until the website demonstrates a real request through Vercel.

## Key rotation and revocation

`ops/ingress/dusk-api-keys.sh ENV_FILE status|generate|revoke FINGERPRINT` edits only the `DUSK_API_KEYS` line (atomic write, mode 0600, other lines byte-identical, never prints a stored key, refuses to remove the last key). Changes take effect at the next supported restart.

- **Rotate:** `generate` (a second key is valid alongside the first) → restart → give the new key to the consumer and confirm it works → `revoke <old fingerprint>` → restart.
- **Revoke a leaked key now:** run `docker stop dusk-ingress-caddy` first. That cuts all external access immediately without touching the bot; then `revoke`, restart, and `docker start dusk-ingress-caddy`. The API also rate-limits repeated bad keys (30 failed attempts per minute across all callers).
- Keys are 256-bit random values. Treat the runtime file like the other secrets in it.

## Rollback

- **Remove public exposure** (instant, bot unaffected): `cd /opt/dusk-ingress && docker compose down` (never `-v`; that would delete the certificate), then close `80/443` if they were opened only for this.
- **Disable the API:** set `DUSK_API_ENABLED=false` (or remove the line) and restart as above. Keys can stay or be revoked.
- **Revert the application:** use the normal rollback. No ingress or key change is needed (see the table above).
- The repository change itself reverts as one PR; it has no database, schema, scheduler or runtime-lifecycle change.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| Caddy log repeats ACME errors | DNS not yet public, port 80 not reachable from the internet, or a firewall in front of the VPS |
| `503 data_unavailable` for a long time | the bot is down, in mirror mode, runs a build without the API, or `DUSK_API_ENABLED`/`DUSK_API_HOST` are missing (bot log: `event=not_started`) |
| `401` with the right key | key not yet loaded (restart pending), copied with whitespace, or revoked; compare `status` fingerprints |
| `429` | per-key limit (120/min) or failed-auth limit; honor `Retry-After` |
| `404` on a valid route | wrong path (case, trailing slash) |

## Validation in this repository

`tests/duskApi.ingress.test.ts` runs in CI: the ingress configuration contract (routes, published ports, image pin, limits, network and container names read from the deploy script), `dusk-api-keys.sh` behavior, the privacy scanner, and the real API handler with hostile data checked end to end by the external script. When a `caddy` binary is available (`CADDY_BIN` or on `PATH`) the same file also starts a real Caddy with the production `Caddyfile` against the real handler and verifies routes, methods, bodies, case/traversal variants, log hygiene and the outage envelope. TLS issuance, public DNS and the firewall can only be verified live, by step 5.
