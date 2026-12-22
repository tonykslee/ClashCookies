#!/usr/bin/env bash
# Provider-independent CI entry point. Run in a disposable checkout with CI tooling.
set -euo pipefail

context="${1:?validation context}"
base="${2?base argument (empty for scheduled validation)}"
head_sha="${3:?head commit}"
test "$(git rev-parse HEAD)" = "$head_sha"
test ! -e .env
if [[ -n "${DATABASE_URL+x}${PGHOST+x}${PGSERVICE+x}${PGPASSFILE+x}" ]]; then
  echo "Use an isolated checkout without inherited database settings." >&2
  exit 1
fi
export PYTHONDONTWRITEBYTECODE=1
export CI=true
if command -v pg_config >/dev/null; then
  export PATH="$(pg_config --bindir):$PATH"
fi

profile="$(python3 scripts/ci_validation.py verify-profile --context "$context" --base "$base" --head "$head_sha")"
printf 'Verification context=%s base=%s head=%s profile=%s\n' "$context" "$base" "$head_sha" "$profile"
deployment_lifecycle_required=false
if [[ "$profile" == full ]]; then
  deployment_lifecycle_required="$(python3 scripts/ci_validation.py requires-deployment-lifecycle --base "$base" --head "$head_sha")"
fi
case "$deployment_lifecycle_required" in
  true|false) ;;
  *) echo "deployment lifecycle verification selection is invalid" >&2; exit 1 ;;
esac
python3 -m unittest tests.test_gitlab_verify
case "$profile" in
  docs) exit 0 ;;
  deployment)
    test "$(yarn --version)" = 1.22.22
    scratch="$(mktemp -d)"
    trap 'rm -rf -- "$scratch"' EXIT
    printf 'yarn-offline-mirror "%s"\n' "${CI_YARN_MIRROR_DIR:-$PWD/.ci-yarn-mirror}" > "$scratch/yarnrc"
    yarn install --frozen-lockfile --non-interactive --use-yarnrc "$scratch/yarnrc" --cache-folder "$scratch/yarn"
    yarn vitest run tests/deploy-prod-readiness.test.ts -t "slow rollback"
    exit
    ;;
  application|database|observability|application+database|application+deployment|application+observability|database+deployment|database+observability|deployment+observability|application+database+deployment|application+database+observability|application+deployment+observability|database+deployment+observability|application+database+deployment+observability|full) ;;
  *) exit 1 ;;
esac

test "$(yarn --version)" = 1.22.22
# Use the runtime artifact's resolution. postinstall generates Prisma once.
scratch="$(mktemp -d)"
cleanup() {
  if [[ -n "${build_pid:-}" ]]; then
    wait "$build_pid" || true
    cat "$scratch/build.log"
  fi
  if [[ -f "$scratch/db/postmaster.pid" ]]; then
    pg_ctl -D "$scratch/db" -m immediate -w stop >/dev/null
  fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT
printf 'yarn-offline-mirror "%s"\n' "${CI_YARN_MIRROR_DIR:-$PWD/.ci-yarn-mirror}" > "$scratch/yarnrc"
yarn install --frozen-lockfile --non-interactive --use-yarnrc "$scratch/yarnrc" --cache-folder "$scratch/yarn"
if [[ "$profile" == full ]]; then
  yarn lint
else
  git diff --name-only -z "$base" "$head_sha" > "$scratch/changed"
  ts_files=()
  while IFS= read -r -d '' path; do
    if [[ "$path" == src/*.ts || "$path" == tests/*.ts ]]; then
      ts_files+=("$path")
    fi
  done < "$scratch/changed"
  if (( ${#ts_files[@]} )); then
    yarn eslint -- "${ts_files[@]}"
  fi
fi
node --test tests/ci-test-selection.test.cjs

db_required=true
if [[ "$profile" == application ]]; then
  db_required="$(node scripts/ci-test-selection.cjs "$base" "$head_sha")"
fi
case "$db_required" in
  false|true) ;;
  *) exit 1 ;;
esac

# Compile once while tests use the already generated Prisma client.
node scripts/compile-typescript.js > "$scratch/build.log" 2>&1 &
build_pid=$!

# Docker tests are invoked explicitly in the full profile. DB tests get only
# fixture URLs, supplied by a loopback-only cluster created for this job.
db_files="$(git ls-files 'tests/*.postgres.test.ts' 'tests/cwlEventInstance.migration.test.ts' | paste -sd, -)"
export CI_VITEST_EXCLUDE="tests/deploy-prod-docker.integration.test.ts,tests/deploy-prod-worktree.integration.test.ts"
if [[ "$db_required" == false ]]; then
  export CI_VITEST_EXCLUDE="$CI_VITEST_EXCLUDE,$db_files"
  yarn test
else
  for tool in initdb pg_ctl postgres createdb psql; do command -v "$tool" >/dev/null; done
  port="$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')"
  initdb -D "$scratch/db" --auth=trust --username=postgres --no-locale > /dev/null
  if ! pg_ctl -D "$scratch/db" -l "$scratch/postgres.log" \
      -o "-h 127.0.0.1 -p $port -c unix_socket_directories= -c timezone=UTC -c shared_preload_libraries=pg_stat_statements" -w start; then
    tail -n 20 "$scratch/postgres.log"
    exit 1
  fi
  create_fixture() {
    local db="$1" variable="$2" url="postgresql://postgres@127.0.0.1:$port/$1"
    createdb -h 127.0.0.1 -p "$port" -U postgres "$db"
    psql -X -h 127.0.0.1 -p "$port" -U postgres -d "$db" -v ON_ERROR_STOP=1 \
      -c "COMMENT ON DATABASE $db IS 'clashcookies:disposable-test-database'"
    DATABASE_URL="$url" yarn prisma db push --skip-generate
    export "$variable=$url"
  }
  create_fixture autorole_replay AUTOROLE_PG_TEST_URL
  create_fixture platform_guild_test PLATFORM_GUILD_PG_TEST_URL
  create_fixture blacklist_registry_test BLACKLIST_REGISTRY_PG_TEST_URL
  create_fixture heatmapref_regen_test_population HEATMAPREF_POPULATION_PG_TEST_URL
  create_fixture heatmapref_regen_test_regeneration HEATMAPREF_REGEN_PG_TEST_URL
  create_fixture player_current PLAYER_CURRENT_PG_TEST_URL
  yarn test
  if [[ "$profile" != full ]]; then
    python3 -m unittest tests.test_migration_compatibility
  fi
fi

build_status=0
wait "$build_pid" || build_status=$?
build_pid=
cat "$scratch/build.log"
test "$build_status" -eq 0

if [[ "$profile" == full ]]; then
  docker info >/dev/null
  REQUIRE_DOCKER_LIFECYCLE=1 CI_VITEST_EXCLUDE= yarn test tests/deploy-prod-docker.integration.test.ts tests/deploy-prod-worktree.integration.test.ts
  python3 -m unittest discover -s tests -p 'test_*.py'
  # Deployment lifecycle is enforced by the named GitLab lifecycle jobs. Keep
  # standard validation independent so a slow Docker rehearsal can be retried
  # without repeating this suite.
  bash ops/observability/scripts/accept-disposable-runtime.sh
  bash ops/observability/ingress/accept-disposable.sh
fi
