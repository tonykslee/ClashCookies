#!/usr/bin/env bash
set -euo pipefail

scenario="Roster continuation migration PostgreSQL scenario"
container="cc-roster-migration-$RANDOM-$$"
password="roster-test-only"
scratch="$(mktemp -d)"
cleanup() {
  docker rm -f "$container" >/dev/null 2>&1 || true
  rm -rf "$scratch"
}
trap cleanup EXIT

docker run -d --rm --name "$container" -e "POSTGRES_PASSWORD=$password" postgres:17.12 >/dev/null
for _ in $(seq 1 60); do
  if docker exec "$container" pg_isready -U postgres >/dev/null 2>&1; then break; fi
  sleep 0.25
done
docker exec "$container" pg_isready -U postgres >/dev/null

# This is an isolated disposable PostgreSQL instance with a representative pre-migration Roster row.
docker exec -i "$container" psql -U postgres -d postgres -X -q -v ON_ERROR_STOP=1 <<'SQL'
CREATE TABLE "Roster" (
  "id" TEXT PRIMARY KEY,
  "postedChannelId" TEXT,
  "postedMessageId" TEXT,
  "postedMessageUrl" TEXT
);
INSERT INTO "Roster" VALUES ('existing-roster', 'channel-1', 'primary-1', 'https://discord.invalid/primary-1');
SQL
docker exec -i "$container" psql -U postgres -d postgres -X -q -v ON_ERROR_STOP=1 \
  < prisma/migrations/20270102050000_add_roster_continuation_message_ids/migration.sql
docker exec -i "$container" psql -U postgres -d postgres -X -q -v ON_ERROR_STOP=1 <<'SQL'
DO $$
BEGIN
  IF (SELECT count(*) FROM "Roster") <> 1 THEN RAISE EXCEPTION 'existing roster row was lost'; END IF;
  IF (SELECT "postedChannelId" FROM "Roster" WHERE "id" = 'existing-roster') <> 'channel-1' THEN
    RAISE EXCEPTION 'existing post channel changed';
  END IF;
  IF (SELECT "postedMessageId" FROM "Roster" WHERE "id" = 'existing-roster') <> 'primary-1' THEN
    RAISE EXCEPTION 'existing primary message changed';
  END IF;
  IF (SELECT "postedContinuationMessageIds" FROM "Roster" WHERE "id" = 'existing-roster') <> ARRAY[]::TEXT[] THEN
    RAISE EXCEPTION 'existing roster continuation default is not empty';
  END IF;
  INSERT INTO "Roster" ("id") VALUES ('new-roster');
  IF (SELECT "postedContinuationMessageIds" FROM "Roster" WHERE "id" = 'new-roster') <> ARRAY[]::TEXT[] THEN
    RAISE EXCEPTION 'new roster continuation default is not empty';
  END IF;
END $$;
SQL
echo "$scenario: actual migration SQL passed; existing row, primary post fields and empty non-null defaults verified."
