#!/usr/bin/env bash
set -euo pipefail

server="${CC_RELEASE_NOTE_PG_SERVER_URL:?CC_RELEASE_NOTE_PG_SERVER_URL is required}"
server_id="${CC_RELEASE_NOTE_PG_SERVER_ID:?CC_RELEASE_NOTE_PG_SERVER_ID is required}"
container="${CC_RELEASE_NOTE_PG_CONTAINER:?CC_RELEASE_NOTE_PG_CONTAINER must identify the task-owned disposable container}"
if [[ ! "$server" =~ ^postgresql://[^/?#@]+@(127\.0\.0\.1|localhost|\[::1\]):[0-9]+$ ]]; then
  echo "Release-note tests require a loopback PostgreSQL URL without a database" >&2
  exit 1
fi
if [[ ! "$server_id" =~ ^cc-disposable-[0-9a-f]{32}$ ]]; then
  echo "CC_RELEASE_NOTE_PG_SERVER_ID must be cc-disposable-<32 hex digits> from the disposable server startup" >&2
  exit 1
fi
for tool in docker npx; do command -v "$tool" >/dev/null || { echo "Missing required tool: $tool" >&2; exit 1; }; done
if [[ ! "$container" =~ ^cc-release-note-pg-[a-z0-9-]+$ ]]; then echo "Refusing an unrecognized test container name" >&2; exit 1; fi
inspection="$(docker inspect --format '{{index .Config.Labels "clashcookies.test"}}|{{.State.Running}}|{{json .Config.Cmd}}' "$container" 2>/dev/null || true)"
if [[ "$inspection" != *"release-announcement|true|"* || "$inspection" != *"$server_id"* ]]; then
  echo "Refusing the container: it is not running with this task's disposable identity" >&2
  exit 1
fi
identity="$(docker exec "$container" psql -U postgres -d postgres -X -q -A -t -v ON_ERROR_STOP=1 -c \
  "SELECT current_setting('cluster_name') || '|' || (SELECT source FROM pg_settings WHERE name = 'cluster_name') || '|' || (SELECT count(*) FROM pg_database WHERE NOT datistemplate AND datname <> 'postgres')")"
if [[ "${identity%$'\r'}" != "$server_id|command line|0" ]]; then
  echo "Refusing PostgreSQL server: exact disposable identity or empty-server check failed; nothing was written" >&2
  exit 1
fi

database="release_note_test"
url="${server%/}/$database"
docker exec "$container" createdb -U postgres "$database"
cleanup() {
  marker="$(docker exec "$container" psql -U postgres -d postgres -X -q -A -t -v ON_ERROR_STOP=1 -c "SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = '$database'")"
  if [[ "$marker" == "clashcookies:disposable-test-database" ]]; then
    docker exec "$container" dropdb -U postgres "$database"
  fi
}
trap cleanup EXIT
docker exec "$container" psql -U postgres -d postgres -X -q -v ON_ERROR_STOP=1 -c "COMMENT ON DATABASE $database IS 'clashcookies:disposable-test-database'"
docker exec -i "$container" psql -U postgres -d "$database" -X -q -v ON_ERROR_STOP=1 < prisma/migrations/20261222200000_release_announcement_pipeline/migration.sql
docker exec -i "$container" psql -U postgres -d "$database" -X -q -v ON_ERROR_STOP=1 < prisma/migrations/20261228030000_release_note_verified_activation_intake/migration.sql
DATABASE_URL="$url" RELEASE_NOTE_PG_TEST_URL="$url" npx vitest run tests/releaseAnnouncement.postgres.integration.test.ts
