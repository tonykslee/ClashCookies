#!/usr/bin/env bash
set -euo pipefail

head_sha="${1:?exact checked-out SHA}"
scratch="${2:?isolated scratch directory}"
group="${3:-all}"
runtime_image="node:20-bookworm@sha256:8f693eaa7e0a8e71560c9a82b55fd54c2ae920a2ba5d2cde28bac7d1c01c9ba5"
runtime_platform="linux/amd64"
postgres_image="postgres:17-alpine"
namespace="cc-lifecycle-${CI_JOB_ID:-local}-$$"
network="${namespace}-network"
postgres="${namespace}-postgres"
artifact_root="$scratch/runtime-artifact"
fixture_root="${CC_LIFECYCLE_ARTIFACT_ROOT:-$scratch/runtime-artifact}/fixture"
runtime_root="$scratch/migration-runtime"

mkdir -m 700 -p "$scratch"
cleanup() {
  for prefix in cc-legacy-custody- cc-legacy-incumbent- cc-public-lifecycle- cc-real-lifecycle; do
    mapfile -t ids < <(docker ps -aq --filter "name=^/${prefix}")
    if ((${#ids[@]})); then docker rm -f "${ids[@]}" >/dev/null 2>&1 || true; fi
  done
  docker rm -f "$postgres" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  rm -rf -- "$scratch"
}
trap cleanup EXIT

test "$(git rev-parse HEAD)" = "$head_sha"
test -f "$fixture_root/lifecycle-test-artifact-service.zip"
test -f "$fixture_root/lifecycle-test-identity.json"
python3 scripts/prepare-deployment-lifecycle-fixture.py \
  --service-zip "$fixture_root/lifecycle-test-artifact-service.zip" \
  --identity "$fixture_root/lifecycle-test-identity.json" \
  --output-root "$artifact_root" --expected-sha "$head_sha"
archive="$artifact_root/clashcookies-runtime-${head_sha}.tar.gz"
if [[ ! -f "$archive" ]]; then
  echo "exact-head lifecycle runtime artifact missing: $archive" >&2
  exit 1
fi
(cd "$artifact_root" && sha256sum --check --status "$(basename "$archive").sha256")
mkdir -m 700 "$runtime_root"
tar -xzf "$archive" -C "$runtime_root"

# Each custom-executor guest starts with a clean Docker daemon. Re-pull both
# runtime inputs in this guest; the artifact-build job's daemon is separate.
bash scripts/prepare-lifecycle-test-images.sh "$runtime_platform" "$runtime_image" "$postgres_image"
docker network create "$network" >/dev/null
docker run --detach --name "$postgres" --network "$network" \
  --label "clashcookies.ci.lifecycle-job=${CI_JOB_ID:-local}" \
  --env POSTGRES_PASSWORD=artifact-test-password \
  --env POSTGRES_DB=artifact_probe "$postgres_image" >/dev/null
ready=false
for attempt in $(seq 1 45); do
  if docker exec -e PGPASSWORD=artifact-test-password "$postgres" pg_isready -h 127.0.0.1 -p 5432 -U postgres -d artifact_probe >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
test "$ready" = true

baseline_db=artifact_migration_template
docker exec -e PGPASSWORD=artifact-test-password "$postgres" createdb -h 127.0.0.1 -U postgres "$baseline_db"
baseline_schema="$scratch/migration-baseline.prisma"
git show 14a4f1b88c60ba657f4e5e0202c3d8c8b5591e09^:prisma/schema.prisma > "$baseline_schema"
test -s "$baseline_schema"
seed_sql="$scratch/migration-history-baseline.sql"
python3 - "$runtime_root" "$seed_sql" <<'PY'
import sys
from pathlib import Path
sys.path.insert(0, "scripts")
import migration_compatibility as migrations

runtime_root = Path(sys.argv[1])
output = Path(sys.argv[2])
inventory = migrations.migration_inventory(runtime_root)
baseline = [item for item in inventory if item["name"] < migrations.SUPPORTED_BASELINE_FIRST_DELTA]
def sql(value):
    return "'" + value.replace("'", "''") + "'"
lines = [
    'CREATE TABLE IF NOT EXISTS "_prisma_migrations" (id VARCHAR(36) PRIMARY KEY NOT NULL, checksum VARCHAR(64) NOT NULL, finished_at TIMESTAMP(3), migration_name VARCHAR(255) NOT NULL, logs TEXT, rolled_back_at TIMESTAMP(3), started_at TIMESTAMP(3) NOT NULL, applied_steps_count INTEGER NOT NULL DEFAULT 0);',
    'TRUNCATE TABLE "_prisma_migrations";',
]
for index, item in enumerate(baseline, 1):
    checksum = migrations.HISTORICAL_CWL_BASELINE_CHECKSUM if item["name"] == migrations.HISTORICAL_CWL_BASELINE else item["sha256"]
    identifier = f"{index:032x}"
    lines.append(f'INSERT INTO "_prisma_migrations" (id, checksum, finished_at, migration_name, logs, rolled_back_at, started_at, applied_steps_count) VALUES ({sql(identifier)}, {sql(checksum)}, TIMESTAMP \'2026-11-29 00:00:00\' + INTERVAL \'{index} seconds\', {sql(item["name"])}, NULL, NULL, TIMESTAMP \'2026-11-29 00:00:00\' + INTERVAL \'{index} seconds\', 1);')
output.write_text("\n".join(lines) + "\n", encoding="utf-8")
PY

template_url="postgresql://postgres:artifact-test-password@${postgres}:5432/${baseline_db}?schema=public"
docker run --rm --pull=never --platform "$runtime_platform" --network "$network" \
  --env "DATABASE_URL=$template_url" \
  --volume "$runtime_root:/app:ro" --volume "$baseline_schema:/baseline/schema.prisma:ro" \
  --entrypoint /app/node_modules/.bin/prisma "$runtime_image" \
  db push --schema /baseline/schema.prisma --skip-generate --accept-data-loss
docker exec -i -e PGPASSWORD=artifact-test-password "$postgres" psql -h 127.0.0.1 -U postgres -d "$baseline_db" -v ON_ERROR_STOP=1 < "$seed_sql"
docker exec -e PGPASSWORD=artifact-test-password "$postgres" psql -h 127.0.0.1 -U postgres -d "$baseline_db" -v ON_ERROR_STOP=1 \
  -c 'CREATE UNIQUE INDEX IF NOT EXISTS "CwlEventClan_current_clan_key" ON "CwlEventClan"("clanTag") WHERE "isCurrent" = true;'

for database in lifecycle_incompatible lifecycle_interruption lifecycle_activation lifecycle_migration_baseline; do
  docker exec -e PGPASSWORD=artifact-test-password "$postgres" createdb -h 127.0.0.1 -U postgres -T "$baseline_db" "$database"
done

export CC_REAL_RECEIVER=1
export CC_REAL_RUNTIME_LIFECYCLE=1
export CC_RECEIVER_SERVICE_ZIP="$fixture_root/lifecycle-test-artifact-service.zip"
export CC_RECEIVER_EXPECTED_IDENTITY="$fixture_root/lifecycle-test-identity.json"
export CC_PREPARED_CANDIDATE_DOCKER_NETWORK="$network"
export CC_RUNTIME_ARTIFACT_POSTGRES="$postgres"
export RUNTIME_ARTIFACT_IMAGE="$runtime_image"
export CC_REAL_MIGRATION_REHEARSAL=1
export CC_RUNTIME_ARTIFACT_DOCKER_NETWORK="$network"

migration_environment="$scratch/migration-runtime.env"
printf 'DATABASE_URL=postgresql://postgres:artifact-test-password@%s:5432/lifecycle_migration_baseline?schema=public\n' "$postgres" > "$migration_environment"
chmod 600 "$migration_environment"
export CC_MIGRATION_RUNTIME_ROOT="$runtime_root"
export CC_MIGRATION_ENV_FILE="$migration_environment"

run_required() {
  python3 scripts/run_required_unittest.py "$@"
  for prefix in cc-legacy-custody- cc-legacy-incumbent- cc-public-lifecycle- cc-real-lifecycle; do
    mapfile -t ids < <(docker ps -aq --filter "name=^/${prefix}")
    if ((${#ids[@]})); then docker rm -f "${ids[@]}" >/dev/null; fi
  done
}

export CC_PREPARED_CANDIDATE_DATABASE_URL="$template_url"
case "$group" in
  state-runtime)
    echo "Required group: rollback pointer, retained artifacts, pinned runtime readiness"
    run_required tests.test_durable_activation_transaction.DurableActivationBoundaryTests.test_post_activation_rollback_restores_prior_previous_known_good_pointer \
      tests.test_durable_artifact_retention.DurableRetentionTests.test_unknown_or_conflicting_material_is_retained \
      tests.test_durable_artifact_retention.DurableRetentionTests.test_missing_state_requires_explicit_initialization_and_existing_material_is_not_adopted \
      tests.test_immutable_runtime_lifecycle.ImmutableRuntimeLifecycleTests.test_real_pinned_image_prebuilt_start_and_fresh_identity_health \
      tests.test_immutable_runtime_lifecycle.ImmutableRuntimeLifecycleTests.test_real_pinned_legacy_custody_anchor_uses_inherited_entrypoint ;;
  coordinator)
    echo "Required group: coordinator journal recovery and rollback pointer history"
    export CC_PREPARED_CANDIDATE_DATABASE_URL="$template_url"
    run_required tests.test_durable_activation_transaction_integration.DurableActivationIntegrationTests.test_real_coordinator_reconciliation_and_interrupted_rollback \
      tests.test_durable_activation_transaction_integration.DurableActivationIntegrationTests.test_real_coordinator_subprocess_termination_at_journal_boundaries \
      tests.test_durable_activation_transaction_integration.DurableActivationIntegrationTests.test_real_coordinator_failed_rollback_recovers_with_same_authority \
      tests.test_durable_activation_transaction_integration.DurableActivationIntegrationTests.test_real_coordinator_three_successive_activations_and_subsequent_rollback ;;
  migration-baseline)
    echo "Required group: existing schema baseline and historical migration recovery"
    run_required tests.test_migration_compatibility.MigrationCompatibilityContractTests.test_real_existing_schema_baseline_and_repeated_deployment \
      tests.test_migration_compatibility.MigrationCompatibilityContractTests.test_real_docker_historical_failure_and_rename_idempotence ;;
  migration-rollback)
    echo "Required group: incompatible rollback refusal and interrupted migration recovery"
    export CC_PREPARED_CANDIDATE_DATABASE_URL="postgresql://postgres:artifact-test-password@${postgres}:5432/lifecycle_incompatible?schema=public"
    run_required tests.test_durable_activation_transaction_integration.DurableActivationIntegrationTests.test_real_public_lifecycle_incompatible_rollback_reaches_migration_boundary
    export CC_PREPARED_CANDIDATE_DATABASE_URL="postgresql://postgres:artifact-test-password@${postgres}:5432/lifecycle_interruption?schema=public"
    run_required tests.test_durable_activation_transaction_integration.DurableActivationIntegrationTests.test_real_public_lifecycle_migration_interruption_reconciles ;;
  migration-activation)
    echo "Required group: migration activation, readiness, restart, and rollback"
    export CC_PREPARED_CANDIDATE_DATABASE_URL="postgresql://postgres:artifact-test-password@${postgres}:5432/lifecycle_activation?schema=public"
    run_required tests.test_durable_activation_transaction_integration.DurableActivationIntegrationTests.test_real_public_lifecycle_migration_activation_restart_code_only_and_rollback ;;
  all) echo "Use one named lifecycle group per GitLab job" >&2; exit 2 ;;
  *) echo "unknown required lifecycle group: $group" >&2; exit 2 ;;
esac
