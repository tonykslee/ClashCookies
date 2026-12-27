#!/usr/bin/env bash
set -euo pipefail

weights_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
image='docker.io/library/caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0'
container="dusk-weights-caddy-check-$$"
weights_port=18765
weightlab_port=18766
redirect_port=18767
weights_temp_dir="$(mktemp -d)"

# Remove the disposable container and temporary site on success or failure.
cleanup() {
  docker rm -f "$container" >/dev/null 2>&1 || true
  rm -rf "$weights_temp_dir"
}
trap cleanup EXIT

for fragment in weights-route.caddy.fragment weight-research.caddy.fragment weight-site.caddy.fragment; do
  if ! grep -Fq '/local-assets/private-art.mjs' "$weights_dir/$fragment"; then
    echo "$fragment does not allow the app's local-assets module import." >&2
    exit 1
  fi
  if ! grep -Fq '/local-assets/public-art.mjs' "$weights_dir/$fragment"; then
    echo "$fragment does not allow the public asset module import." >&2
    exit 1
  fi
  if grep -Eq '/local-assets/(manifest\.json|file/)' "$weights_dir/$fragment"; then
    echo "$fragment unexpectedly allows private asset routes." >&2
    exit 1
  fi
done
if ! grep -Eq '/assets/weight-lab/manifest\.json' "$weights_dir/weight-site.caddy.fragment" \
  || ! grep -Eq '@weightlab_art path_regexp \^/assets/weight-lab/\[a-f0-9\]\{64\}\\\.\(avif\|png\|webp\)\$' "$weights_dir/weight-site.caddy.fragment"; then
  echo "The website-only route must allow its exact sanitized manifest and hash-named image route." >&2
  exit 1
fi

sed "s/^weights.duskhq.xyz {/:$weights_port {/" "$weights_dir/weights-route.caddy.fragment" > "$weights_temp_dir/Caddyfile"
sed -e "s/^weightlab.duskhq.xyz {/:$weightlab_port {/" -e "s/^weights.duskhq.xyz {/:$redirect_port {/" "$weights_dir/weight-site.caddy.fragment" >> "$weights_temp_dir/Caddyfile"
mkdir -p "$weights_temp_dir/releases/test"
mkdir -p "$weights_temp_dir/releases/test/local-assets"
cp "$weights_dir/index.html" "$weights_dir/app.mjs" "$weights_dir/account.mjs" "$weights_dir/account-config.mjs" "$weights_dir/active-build-art.mjs" "$weights_dir/active-build-format.mjs" "$weights_dir/measurement.mjs" "$weights_dir/import.mjs" "$weights_dir/import-core.mjs" "$weights_dir/recommend.mjs" "$weights_dir/asset-map.mjs" "$weights_dir/model.mjs" "$weights_dir/weight-data.mjs" "$weights_dir/inventory-weight-data.mjs" "$weights_dir/level-art.mjs" "$weights_dir/dusk.css" "$weights_dir/lab.css" "$weights_dir/favicon.svg" "$weights_dir/styles.css" "$weights_temp_dir/releases/test/"
cp "$weights_dir/local-assets/private-art.mjs" "$weights_temp_dir/releases/test/local-assets/private-art.mjs"
cp "$weights_dir/local-assets/public-art.mjs" "$weights_temp_dir/releases/test/local-assets/public-art.mjs"
mkdir -p "$weights_temp_dir/releases/test/fonts"
cp "$weights_dir"/fonts/*.woff2 "$weights_temp_dir/releases/test/fonts/"
mkdir -p "$weights_temp_dir/releases/test/assets/fankit"
cp "$weights_dir/assets/fankit/manifest.json" "$weights_dir"/assets/fankit/*.webp "$weights_temp_dir/releases/test/assets/fankit/"
mkdir -p "$weights_temp_dir/releases/test/assets/weight-lab"
fixture_image='synthetic-public-webp-bytes'
fixture_hash="$(printf %s "$fixture_image" | sha256sum | cut -d ' ' -f 1)"
printf %s "$fixture_image" > "$weights_temp_dir/releases/test/assets/weight-lab/$fixture_hash.webp"
cat > "$weights_temp_dir/releases/test/assets/weight-lab/manifest.json" <<EOF
{"schema":"weight-lab-public-assets/v1","assets":[{"key":"cannon","level":1,"animation":{"url":"/assets/weight-lab/$fixture_hash.webp","mediaType":"image/webp","sha256":"$fixture_hash","bytes":${#fixture_image},"animated":true},"still":null}]}
EOF
ln -s releases/test "$weights_temp_dir/current"
test -s "$weights_temp_dir/releases/test/local-assets/private-art.mjs"
if [ -e "$weights_temp_dir/releases/test/local-assets/manifest.json" ] || [ -d "$weights_temp_dir/releases/test/local-assets/file" ]; then
  echo "Private asset routes must not be included in the public candidate package." >&2
  exit 1
fi
DUSK_WEIGHTS_DIR="$weights_temp_dir/releases/test" docker compose \
  -f "$weights_dir/../ingress/docker-compose.yml" \
  -f "$weights_dir/../ingress/docker-compose.weight-lab-site.yml" config -q
if ! docker image inspect "$image" >/dev/null 2>&1; then
  docker pull "$image"
fi
docker run --rm --network none \
  --mount "type=bind,source=$weights_temp_dir/Caddyfile,target=/etc/caddy/Caddyfile,readonly" \
  "$image" caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile

docker run --rm --name "$container" \
  --publish "127.0.0.1:$weights_port:$weights_port" \
  --publish "127.0.0.1:$weightlab_port:$weightlab_port" \
  --publish "127.0.0.1:$redirect_port:$redirect_port" \
  --mount "type=bind,source=$weights_temp_dir/Caddyfile,target=/etc/caddy/Caddyfile,readonly" \
  --mount "type=bind,source=$weights_temp_dir,target=/srv/dusk-weights,readonly" \
  -d "$image" caddy run --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null

ready=false
for attempt in $(seq 1 40); do
  if curl -fsS --max-time 2 "http://127.0.0.1:$weights_port/" >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 0.25
done
if [ "$ready" != true ]; then
  docker logs "$container"
  echo "Disposable Caddy did not become ready." >&2
  exit 1
fi
for port in "$weightlab_port" "$redirect_port"; do
  ready=false
  for attempt in $(seq 1 40); do
    if curl -sS --max-time 2 -o /dev/null "http://127.0.0.1:$port/"; then
      ready=true
      break
    fi
    sleep 0.25
  done
  if [ "$ready" != true ]; then
    docker logs "$container"
    echo "Disposable Caddy did not become ready on port $port." >&2
    exit 1
  fi
done

# Fail with request context when a Caddy route status differs from the contract.
assert_status() {
  expected="$1"
  method="$2"
  path="$3"
  if [ "$method" = HEAD ]; then
    actual="$(curl -sS --head --max-time 3 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$weights_port$path")"
  else
    actual="$(curl -sS --max-time 3 -o /dev/null -w '%{http_code}' -X "$method" "http://127.0.0.1:$weights_port$path")"
  fi
  if [ "$actual" != "$expected" ]; then
    echo "$method $path returned $actual; expected $expected." >&2
    docker logs "$container"
    exit 1
  fi
}

for path in / /index.html /app.mjs /account.mjs /account-config.mjs /active-build-art.mjs /active-build-format.mjs /measurement.mjs /import.mjs /import-core.mjs /recommend.mjs /asset-map.mjs /local-assets/private-art.mjs /local-assets/public-art.mjs /model.mjs /weight-data.mjs /inventory-weight-data.mjs /level-art.mjs /dusk.css /lab.css /favicon.svg /fonts/anybody.woff2 /fonts/instrument.woff2 /styles.css /assets/fankit/manifest.json /assets/fankit/firecrackerTower-1.webp /assets/fankit/firecrackerTower-2.webp /assets/fankit/scattershot-1.webp /assets/fankit/scattershot-2.webp /assets/fankit/scattershot-3.webp /assets/fankit/scattershot-4.webp /assets/fankit/scattershot-5.webp /assets/fankit/scattershot-6.webp /assets/fankit/scattershot-7.webp /assets/fankit/spikyTower-1.webp /assets/fankit/spikyTower-2.webp /assets/fankit/xBow-13.webp /assets/fankit/xBow-14.webp; do
  assert_status 200 GET "$path"
  assert_status 200 HEAD "$path"
done

site_status() {
  expected="$1"
  method="$2"
  path="$3"
  if [ "$method" = HEAD ]; then
    actual="$(curl -sS --head --max-time 3 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$weightlab_port$path")"
  else
    actual="$(curl --path-as-is -sS --max-time 3 -o /dev/null -w '%{http_code}' -X "$method" "http://127.0.0.1:$weightlab_port$path")"
  fi
  if [ "$actual" != "$expected" ]; then
    echo "$method $path on website-only route returned $actual; expected $expected." >&2
    docker logs "$container"
    exit 1
  fi
}

redirect_status() {
  expected="$1"
  method="$2"
  path="$3"
  if [ "$method" = HEAD ]; then
    actual="$(curl -sS --head --max-time 3 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$redirect_port$path")"
  else
    actual="$(curl --path-as-is -sS --max-time 3 -o /dev/null -w '%{http_code}' -X "$method" "http://127.0.0.1:$redirect_port$path")"
  fi
  if [ "$actual" != "$expected" ]; then
    echo "$method $path on reserved weights host returned $actual; expected $expected." >&2
    docker logs "$container"
    exit 1
  fi
}

for path in / /index.html /app.mjs /level-art.mjs /dusk.css /lab.css /favicon.svg /fonts/anybody.woff2 /fonts/instrument.woff2 /local-assets/public-art.mjs /assets/weight-lab/manifest.json; do
  site_status 200 GET "$path"
  site_status 200 HEAD "$path"
done
site_status 200 GET "/assets/weight-lab/$fixture_hash.webp"
site_status 200 HEAD "/assets/weight-lab/$fixture_hash.webp"
if ! curl -fsSI "http://127.0.0.1:$weightlab_port/assets/weight-lab/$fixture_hash.webp" | grep -Eiq '^Content-Type: image/webp'; then
  echo "Hash-named public art did not receive its declared image/webp content type." >&2
  docker logs "$container"
  exit 1
fi
if ! curl -fsSI "http://127.0.0.1:$weightlab_port/assets/weight-lab/manifest.json" | grep -Eiq '^Cache-Control: no-store'; then
  echo "Sanitized public manifest must not be cached as immutable art." >&2
  docker logs "$container"
  exit 1
fi
site_status 404 GET "/assets/weight-lab/$(printf b%.0s $(seq 1 64)).webp"
site_status 404 GET /assets/weight-lab/not-a-hash.webp
site_status 404 GET "/assets/weight-lab/$fixture_hash.gif"
site_status 404 GET /assets/weight-lab/
site_status 404 GET /assets/weight-lab/%2e%2e%2fmanifest.json
site_status 404 GET /local-assets/manifest.json
site_status 404 GET "/local-assets/file/$fixture_hash"
site_status 405 POST /
site_status 405 POST /guide
redirect_status 302 GET /
redirect_status 302 HEAD /
redirect_status 404 GET /guide
redirect_status 404 HEAD /guide
redirect_status 404 GET /index.html
redirect_status 405 POST /
redirect_status 405 POST /guide
site_headers="$weights_temp_dir/redirect-headers.txt"
curl -sS --max-time 3 -D "$site_headers" -o /dev/null "http://127.0.0.1:$redirect_port/"
site_location="$(grep -i '^Location:' "$site_headers" | sed -E 's/^[^:]*:[[:space:]]*//; s/\r$//')"
if ! grep -Eiq '^HTTP/[^ ]+ 302' "$site_headers" || [ "$site_location" != 'https://weightlab.duskhq.xyz/' ]; then
  echo "Old weights hostname must redirect only its root with an explicit temporary redirect." >&2
  cat "$site_headers" >&2
  docker logs "$container"
  exit 1
fi
curl -fsSI "http://127.0.0.1:$weights_port/assets/fankit/scattershot-7.webp" | grep -Ei '^Content-Type: image/webp' >/dev/null
assert_status 405 POST /
assert_status 404 GET /api
assert_status 404 GET /anything
assert_status 404 GET /favicon.ico
assert_status 404 GET /assets/fankit/xBow-12.webp
assert_status 404 GET /local-assets/manifest.json
assert_status 404 GET /local-assets/file/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
curl -fsSI "http://127.0.0.1:$weights_port/" | grep -F "Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" >/dev/null
curl -fsSI "http://127.0.0.1:$weightlab_port/" | grep -F "font-src 'self'" >/dev/null
echo "Disposable Caddy config and route checks passed (GET/HEAD allowlist, POST 405, invalid paths 404, CSP present)."
