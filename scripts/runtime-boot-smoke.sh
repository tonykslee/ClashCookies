#!/usr/bin/env bash
# Boot the compiled application from an extracted runtime artifact with no
# network and placeholder credentials. Passing means every startup module loads,
# the health server answers and Discord login is retrying. It cannot reach
# Discord, Clash of Clans or any database, and it runs no migrations.
set -euo pipefail

runtime_root="${1:?extracted runtime root}"
image="${2:?runtime image}"
platform="${3:?runtime platform}"
container="${4:?disposable container name}"

cleanup() { docker rm -f "$container" >/dev/null 2>&1 || true; }
trap cleanup EXIT

docker run -d --name "$container" \
  --platform "$platform" \
  --network none \
  --workdir /runtime \
  -v "$runtime_root:/runtime:ro" \
  -e DISCORD_TOKEN=boot-smoke-placeholder \
  -e COC_API_TOKEN=boot-smoke-placeholder \
  -e DATABASE_URL=postgresql://boot-smoke:boot-smoke@127.0.0.1:1/boot_smoke \
  -e POLLING_MODE=mirror \
  "$image" node dist/ClashCookies.js >/dev/null

probe='
  const check = async (path, status) => {
    const response = await fetch(`http://127.0.0.1:8080${path}`);
    const body = await response.json();
    if (response.status !== status || body.service !== "clashcookies" || body.checks.discord !== "not_ready") {
      throw new Error(`unexpected ${path} response: ${response.status} ${JSON.stringify(body)}`);
    }
  };
  check("/livez", 200).then(() => check("/healthz", 503)).catch((error) => { console.error(error.message); process.exit(1); });
'

for _attempt in $(seq 1 30); do
  sleep 1
  test "$(docker inspect -f '{{.State.Running}}' "$container")" = true || break
  logs="$(docker logs "$container" 2>&1)"
  if grep -Fq '[startup:login] retry' <<< "$logs" && docker exec "$container" node -e "$probe"; then
    echo "runtime application boot smoke: PASS"
    exit 0
  fi
done

echo "runtime application boot smoke: FAIL" >&2
docker logs "$container" >&2 || true
exit 1
