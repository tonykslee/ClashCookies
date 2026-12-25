#!/usr/bin/env bash
set -euo pipefail

repo_root="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
intake_dir="$repo_root/ops/weights/research-intake"
weights_dir="$repo_root/ops/weights"
(cd "$weights_dir" && sha256sum -c SHA256SUMS)
image='docker.io/library/caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0'
container="weight-research-integration-$$"
backend_container="weight-research-service-$$"
research_volume="weight-research-data-test-$$"
tombstone_volume="weight-research-tombstones-test-$$"
control_volume="weight-research-control-test-$$"
evidence_volume="weight-research-evidence-test-$$"
work="$(mktemp -d)"
research_site="$work/research-ui"
mkdir -p "$research_site/research-intake"
cp "$weights_dir/research-index.html" "$research_site/index.html"
sed "s|'./research-import.mjs'|'./import.mjs'|" "$weights_dir/research-app.mjs" >"$research_site/app.mjs"
cp "$weights_dir/research-import.mjs" "$research_site/import.mjs"
cp "$weights_dir/import-core.mjs" "$research_site/import-core.mjs"
cp "$weights_dir/model.mjs" "$weights_dir/weight-data.mjs" "$weights_dir/inventory-weight-data.mjs" "$weights_dir/styles.css" "$research_site/"
cp "$weights_dir/research-intake/research-catalog.json" "$weights_dir/research-intake/evidence-crop.html" \
  "$weights_dir/research-intake/evidence-crop.css" "$weights_dir/research-intake/evidence-crop.mjs" \
  "$weights_dir/research-intake/evidence-crop-ui.mjs" "$research_site/research-intake/"
backend_port="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
edge_port="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
origin="https://127.0.0.1:$edge_port"
cleanup() {
  docker rm -f "$container" "$backend_container" >/dev/null 2>&1 || true
  docker volume rm "$research_volume" "$tombstone_volume" "$control_volume" "$evidence_volume" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

build_args=(--file "$intake_dir/Dockerfile" --tag dusk-weight-research-intake:reviewed-candidate)
if [ -n "${CODEX_PROXY_CERT:-}" ]; then
  build_args+=(--secret "id=proxy_ca,src=$CODEX_PROXY_CERT")
fi
docker build "${build_args[@]}" "$repo_root"

cat >"$work/Caddyfile" <<'EOF'
{
	admin off
	log {
		output discard
	}
}
import /etc/caddy/weight-research.caddy.fragment
EOF

docker run --rm --network none -e DUSK_API_SITE=http://127.0.0.1:18080 -e DUSK_API_UPSTREAM=127.0.0.1:1 \
  --mount "type=bind,source=$repo_root/ops/ingress/Caddyfile,target=/etc/caddy/Caddyfile,readonly" \
  --mount "type=bind,source=$repo_root/ops/ingress/weight-research.caddy.fragment,target=/etc/caddy/weight-research.caddy.fragment,readonly" \
  "$image" caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile

if docker run --rm --network none dusk-weight-research-intake:reviewed-candidate python app.py >"$work/disabled-service.log" 2>&1; then
  echo "Default-off intake unexpectedly started." >&2
  exit 1
fi
if ! rg -q 'Weight research intake is disabled' "$work/disabled-service.log"; then
  cat "$work/disabled-service.log" >&2
  echo "Default-off intake failed for an unexpected reason." >&2
  exit 1
fi

export WEIGHT_RESEARCH_TOKEN_SECRET='synthetic-integration-secret-32-bytes-minimum'
export WEIGHT_EVIDENCE_DEDUPE_SECRET='synthetic-evidence-secret-32-bytes-minimum'
export WEIGHT_EVIDENCE_ADMISSION_SECRET='synthetic-admission-secret-32-bytes-minimum'
python3 - "$work/redacted.png" <<'PY'
import sys
from PIL import Image
Image.new("RGB", (128, 128), (20, 40, 60)).save(sys.argv[1], format="PNG")
PY

docker volume create "$research_volume" >/dev/null
docker volume create "$tombstone_volume" >/dev/null
docker volume create "$control_volume" >/dev/null
docker volume create "$evidence_volume" >/dev/null
docker run --name "$backend_container" --network host \
  -e WEIGHT_RESEARCH_ENABLED=1 -e "WEIGHT_RESEARCH_ALLOWED_ORIGIN=$origin" \
  -e WEIGHT_RESEARCH_TOKEN_SECRET="$WEIGHT_RESEARCH_TOKEN_SECRET" -e WEIGHT_RESEARCH_BIND=127.0.0.1 \
  -e "WEIGHT_RESEARCH_PORT=$backend_port" -e WEIGHT_RESEARCH_TRUSTED_PROXY_ADDR=127.0.0.1 \
  -e WEIGHT_RESEARCH_DB=/var/lib/weight-research/research.sqlite3 \
  -e WEIGHT_RESEARCH_TOMBSTONES=/var/lib/weight-research-tombstones/tombstones.log \
  -e WEIGHT_RESEARCH_TOMBSTONE_WITNESS=/var/lib/weight-research-control/ledger.sha256 \
  -e WEIGHT_RESEARCH_LIFECYCLE_LOCK=/var/lib/weight-research-control/lifecycle.lock \
  -e WEIGHT_EVIDENCE_DEDUPE_SECRET="$WEIGHT_EVIDENCE_DEDUPE_SECRET" \
  -e WEIGHT_EVIDENCE_ADMISSION_ENABLED=1 \
  -e WEIGHT_EVIDENCE_ADMISSION_SECRET="$WEIGHT_EVIDENCE_ADMISSION_SECRET" \
  -e WEIGHT_EVIDENCE_ADMISSION_DB=/var/lib/weight-research-control/evidence-claims.sqlite3 \
  -e WEIGHT_EVIDENCE_DB=/var/lib/weight-research-private/evidence.sqlite3 \
  -e WEIGHT_EVIDENCE_OBJECTS=/var/lib/weight-research-private/objects \
  -v "$research_volume:/var/lib/weight-research" \
  -v "$tombstone_volume:/var/lib/weight-research-tombstones" \
  -v "$control_volume:/var/lib/weight-research-control" \
  -v "$evidence_volume:/var/lib/weight-research-private" \
  -d dusk-weight-research-intake:reviewed-candidate >/dev/null

WEIGHT_RESEARCH_SITE="$origin" WEIGHT_RESEARCH_UPSTREAM="127.0.0.1:$backend_port" \
  docker run --rm --network host \
  -e "WEIGHT_RESEARCH_SITE=$origin" -e "WEIGHT_RESEARCH_UPSTREAM=127.0.0.1:$backend_port" \
  --mount "type=bind,source=$work/Caddyfile,target=/etc/caddy/Caddyfile,readonly" \
  --mount "type=bind,source=$weights_dir/weight-research.caddy.fragment,target=/etc/caddy/weight-research.caddy.fragment,readonly" \
  --mount "type=bind,source=$intake_dir/edge.caddy.fragment,target=/etc/caddy/weight-research-edge.fragment,readonly" \
  --mount "type=bind,source=$research_site,target=/srv/dusk-weights/current,readonly" \
  "$image" caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile

docker run --rm --name "$container" --network host \
  -e "WEIGHT_RESEARCH_SITE=$origin" -e "WEIGHT_RESEARCH_UPSTREAM=127.0.0.1:$backend_port" \
  --mount "type=bind,source=$work/Caddyfile,target=/etc/caddy/Caddyfile,readonly" \
  --mount "type=bind,source=$weights_dir/weight-research.caddy.fragment,target=/etc/caddy/weight-research.caddy.fragment,readonly" \
  --mount "type=bind,source=$intake_dir/edge.caddy.fragment,target=/etc/caddy/weight-research-edge.fragment,readonly" \
  --mount "type=bind,source=$research_site,target=/srv/dusk-weights/current,readonly" \
  -d "$image" caddy run --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null

ready=0
for attempt in $(seq 1 60); do
  if curl --noproxy '*' --insecure -fsS --max-time 2 "$origin/" >/dev/null 2>&1; then ready=1; break; fi
  if [ "$(docker inspect -f '{{.State.Running}}' "$backend_container" 2>/dev/null || true)" != true ]; then echo "Disposable intake exited before Caddy became ready." >&2; docker logs "$backend_container" >&2; exit 1; fi
  sleep 0.25
done
[ "$ready" = 1 ] || { echo "Disposable Caddy did not become ready." >&2; docker logs "$container" >&2; exit 1; }

WEIGHT_LAB_INTEGRATION_URL="$origin" WEIGHT_LAB_TEST_IMAGE="$work/redacted.png" WEIGHT_LAB_BACKEND_CONTAINER="$backend_container" \
WEIGHT_LAB_BACKEND_URL="http://127.0.0.1:$backend_port" WEIGHT_EVIDENCE_ADMISSION_SECRET="$WEIGHT_EVIDENCE_ADMISSION_SECRET" \
NODE_PATH=/opt/codex/runtimes/codex-primary-runtime/dependencies/node/node_modules \
  node --test "$intake_dir/integration-browser.test.mjs"

docker run --rm -i --network none -v "$research_volume:/var/lib/weight-research:ro" \
  -v "$evidence_volume:/var/lib/weight-research-private:ro" \
  -v "$control_volume:/var/lib/weight-research-control:ro" dusk-weight-research-intake:reviewed-candidate \
  python - <<'PY'
import sqlite3
with sqlite3.connect("/var/lib/weight-research/research.sqlite3") as db:
    count = db.execute("SELECT count(*) FROM contributions").fetchone()[0]
assert count == 0, f"deleted disposable record remains active: {count}"
print("Disposable active-store deletion confirmed: 0 active rows")
with sqlite3.connect("/var/lib/weight-research-private/evidence.sqlite3") as db:
    status = db.execute("SELECT status FROM evidence").fetchone()[0]
assert status == "WITHDRAWN", f"expected deleted evidence to be withdrawn, saw {status}"
assert not list(__import__("pathlib").Path("/var/lib/weight-research-private/objects").glob("*")), "private screenshot bytes remain after receipt deletion"
print("Disposable cross-store cleanup confirmed: evidence withdrawn and object removed")
with sqlite3.connect("/var/lib/weight-research-control/evidence-claims.sqlite3") as db:
    row = db.execute("SELECT status, accepted_at FROM claims").fetchone()
assert row == ("PURGED", None), f"expected opaque claim tombstone after deletion, saw {row}"
print("Disposable admission cleanup confirmed: opaque claim tombstone only")
PY
