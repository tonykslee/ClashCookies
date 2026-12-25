# Weight Lab site activation and rollback checklist

**Status: prepared, not activated.** This checklist is for a future owner-approved change to the existing `dusk-ingress` Caddy project. It does not authorize production access, a route change, data intake, DNS changes, or payouts. No live host, DNS, backup job, or production container was inspected or changed while preparing it. Stop if any preflight fact differs from the existing [Dusk API ingress runbook](../../../docs/runbooks/dusk-api-https-ingress.md).

## Preflight gates

1. Confirm the owner approved activation of the exact reviewed commit and the required exact-head checks are green. Confirm PRs #2734, #2735, #2741, and the data-completeness PR have landed in the prescribed order. Complete the static data/Fan Content Policy redistribution review already called out in [the Weight Lab README](../README.md).
2. On the operator host, verify `weights.duskhq.xyz` already resolves to this existing ingress and the existing Caddy certificate behavior is correct. Do not edit DNS or expose a second listener. If the address or owner of the current site is unclear, stop.
3. Verify `172.30.89.0/24` does not overlap host routes, Docker networks, or another private service network. The overlay uses fixed proxy/backend addresses `172.30.89.2` and `.3`; change them only in a separately reviewed package if they conflict.
4. Verify `/opt/dusk-ingress/ops/ingress` is still the existing Compose project tree and that the package can add `/opt/dusk-ingress/ops/weights` without replacing unrelated files. Verify the configured `DUSK_WEIGHTS_DIR` will point to the reviewed static release directory. Do not inspect or print any secret values.
5. Confirm no backup job includes `dusk-weight-research-private-evidence` or any evidence object directory. The evidence database and image bytes must not be backed up or restored. Confirm the accepted-research retention and tombstone maintenance plan is ready before accepting data.

## Stage and validate the exact package

On a trusted workstation, replace `<approved-sha>` with the owner-approved commit. Stage the base ingress files, the complete static site package, and the API specification at the same layout required by the existing ingress runbook:

```bash
set -euo pipefail
SHA=<approved-sha>
STAGE=$(mktemp -d)
git cat-file -e "$SHA^{commit}"
git archive "$SHA" ops/ingress ops/weights docs/api/openapi.json | tar -x -C "$STAGE"
for f in $(git ls-tree -r --name-only "$SHA" -- ops/ingress ops/weights docs/api/openapi.json | LC_ALL=C sort); do
  printf '%s  %s\n' "$(git show "$SHA:$f" | sha256sum | cut -d' ' -f1)" "$f"
done > /tmp/weight-lab-package.sha256
(cd "$STAGE" && sha256sum -c /tmp/weight-lab-package.sha256)
(cd "$STAGE/ops/weights" && sha256sum -c SHA256SUMS)
(cd "$STAGE" && docker compose -f ops/ingress/docker-compose.yml -f ops/ingress/docker-compose.weight-research.yml --profile weight-research config -q)
```

Transfer `$STAGE/ops/ingress`, `$STAGE/ops/weights`, `$STAGE/docs/api/openapi.json`, and the manifest into the existing root-owned `/opt/dusk-ingress/` layout. Repeat both manifest checks there. Confirm the package tree has no extra or missing files. Build the intake image from that exact staged tree with the pinned Dockerfile and run the disposable integration suite before scheduling activation:

```bash
cd /opt/dusk-ingress
sha256sum -c /tmp/weight-lab-package.sha256
(cd ops/weights && sha256sum -c SHA256SUMS)
docker compose -f ops/ingress/docker-compose.yml -f ops/ingress/docker-compose.weight-research.yml --profile weight-research config -q
```

Do not run the real contribution form against the live host as a canary. The receipt, screenshot and deletion flow is already proven with disposable stores in `ops/weights/research-intake/integration-test.sh`.

## Owner-approved activation

This section runs only after a separate explicit activation approval. It assumes a private environment file outside the release tree, mode `0600`, containing the exact approved values for `WEIGHT_RESEARCH_ENABLED=1`, `WEIGHT_RESEARCH_ALLOWED_ORIGIN=https://weights.duskhq.xyz`, `WEIGHT_RESEARCH_SITE=weights.duskhq.xyz`, `DUSK_WEIGHTS_DIR=/opt/dusk-ingress/ops/weights`, `WEIGHT_RESEARCH_TOKEN_SECRET`, and `WEIGHT_EVIDENCE_DEDUPE_SECRET`. These secrets must be unique random values of at least 32 bytes. Keep `WEIGHT_EVIDENCE_ADMISSION_ENABLED=0` and leave `WEIGHT_EVIDENCE_ADMISSION_SECRET` unset unless the separate bot adapter change is reviewed and approved with this intake version. If both sides are later approved, provision the same third distinct 32-byte-or-longer secret only to the intake and the Dusk worker; never provide it to Caddy or a browser. Never print the environment file or pass secrets as command-line arguments.

```bash
set -euo pipefail
cd /opt/dusk-ingress/ops/ingress
ENV_FILE=<private-weight-research-env-file>
test "$(stat -c '%a' "$ENV_FILE")" = 600
docker compose --project-name dusk-ingress --env-file "$ENV_FILE" \
  -f docker-compose.yml -f docker-compose.weight-research.yml --profile weight-research config -q
docker compose --project-name dusk-ingress --env-file "$ENV_FILE" \
  -f docker-compose.yml -f docker-compose.weight-research.yml --profile weight-research build weight-research-intake
docker compose --project-name dusk-ingress --env-file "$ENV_FILE" \
  -f docker-compose.yml -f docker-compose.weight-research.yml --profile weight-research up -d weight-research-intake caddy
```

Confirm Caddy is healthy and the existing API/docs paths still work. Check the static root and catalog JSON, the no-store/security headers, unknown paths, and unsupported methods. Check that Caddy has no request/body/address logging and the intake has no published host port or bot-network route. Do not submit a live contribution, evidence upload, identity, or reward. Any live data acceptance is a separate owner decision.

## Rollback without disturbing the Dusk API

1. From the same ingress directory and private environment file, stop only the intake service; keep its persistent volumes for valid retention and deletion obligations:

   ```bash
   docker compose --project-name dusk-ingress --env-file "$ENV_FILE" \
     -f docker-compose.yml -f docker-compose.weight-research.yml --profile weight-research stop weight-research-intake
   ```

2. Recreate Caddy from the base Compose file only. This mounts the empty research import placeholder and removes the Weight Lab site while preserving the API site and certificate volume:

   ```bash
   docker compose --project-name dusk-ingress -f docker-compose.yml up -d --no-deps --force-recreate caddy
   ```

3. Verify the Dusk API/docs routes still respond, the Weight Lab hostname no longer serves the contribution package from this Caddy config, and the intake container is stopped. Keep the database, tombstone/control volumes, and private evidence volume; never use `down -v` or delete evidence as a rollback shortcut. Keep DNS unchanged.
4. If Caddy or neighboring API health fails, follow the existing ingress runbook’s Caddy recovery steps. Do not stop shared Caddy, alter certificates, change DNS, or roll back the bot runtime to remove this site.

After rollback, record the exact commit and check outputs. Keep evidence-store deletion/retention service available only through an owner-approved private operator process; do not re-enable public intake just to inspect or clean it.
