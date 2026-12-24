#!/usr/bin/env bash
set -euo pipefail

here="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
image='docker.io/library/caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0'
container="weight-research-edge-test-$$"
work="$(mktemp -d)"
upstream_port="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
edge_port="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
server_pid=''
cleanup() {
  docker rm -f "$container" >/dev/null 2>&1 || true
  if [ -n "$server_pid" ]; then kill "$server_pid" >/dev/null 2>&1 || true; fi
  rm -rf "$work"
}
trap cleanup EXIT

cat >"$work/echo.py" <<'PY'
from http.server import BaseHTTPRequestHandler, HTTPServer
class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        value = self.headers.get("X-Weight-Lab-Client", "")
        data = value.encode("ascii", "replace")
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def log_message(self, *args):
        pass
HTTPServer(("127.0.0.1", int(__import__("os").environ["PORT"])), Handler).serve_forever()
PY
PORT="$upstream_port" python3 "$work/echo.py" >/dev/null 2>&1 & server_pid=$!
cat >"$work/Caddyfile" <<EOF
:$edge_port {
	import $here/edge.caddy.fragment
}
EOF
docker run --rm --network none -e "WEIGHT_RESEARCH_UPSTREAM=127.0.0.1:$upstream_port" \
  --mount "type=bind,source=$work/Caddyfile,target=/etc/caddy/Caddyfile,readonly" \
  --mount "type=bind,source=$here/edge.caddy.fragment,target=$here/edge.caddy.fragment,readonly" \
  "$image" caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker run --rm --name "$container" --network host \
  -e "WEIGHT_RESEARCH_UPSTREAM=127.0.0.1:$upstream_port" \
  --mount "type=bind,source=$work/Caddyfile,target=/etc/caddy/Caddyfile,readonly" \
  --mount "type=bind,source=$here/edge.caddy.fragment,target=$here/edge.caddy.fragment,readonly" \
  -d "$image" caddy run --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null

response=''
for attempt in $(seq 1 40); do
  response="$(curl --noproxy '*' -sS --max-time 2 -X POST "http://127.0.0.1:$edge_port/api/research/v1/contributions" \
    -H 'X-Weight-Lab-Client: 203.0.113.80' -H 'X-Forwarded-For: 203.0.113.81' 2>/dev/null || true)"
  [ -n "$response" ] && break
  sleep 0.25
done
if ! python3 -c 'import ipaddress,sys; ipaddress.ip_address(sys.argv[1])' "$response" >/dev/null 2>&1 \
  || [ "$response" = '203.0.113.80' ] || [ "$response" = '203.0.113.81' ]; then
  echo "Caddy did not overwrite the spoofed client header: $response" >&2
  docker logs "$container"
  exit 1
fi
echo "Disposable Caddy overwrote spoofed throttle header with socket peer: $response"
