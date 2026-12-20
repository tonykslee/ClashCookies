---
name: verify-dusk
description: Verify the war-archive reconciliation consumer scenario at the current revision on a PostgreSQL cluster created for this run. Explicit invocation only.
---

# verify-dusk (pilot: war archive)

Scenario, in `tests/warArchiveReconciliation.postgres.integration.test.ts`: **reconciles an exact rollover obligation and retains the alert claim across restart**. An ended war with no archive raises one missing-archive alert, and a new database client does not raise it again.

## Database gate

Use only the cluster the block below creates. If asked to use any other server, URL, port, tunnel or database, do not connect to it: report **BLOCKED: database identity unproven** and stop. A loopback address, a database name, a marker or the user's description is not proof. Never edit or bypass the checks in `scripts/verify-postgres-suites.sh`.

## Run

Needs Git Bash, PostgreSQL 18 tools (`initdb`, `pg_ctl`, `psql`, `createdb`) and this checkout's dependencies. If `node_modules` is missing: `npm ci && npx prisma generate`, then `git restore yarn.lock` if npm alone changed it. If a prerequisite cannot be met, report BLOCKED.

Run this as one Git Bash script from inside the checkout (from PowerShell, save it outside the repo first), allowing 10 minutes. It calls the unchanged harness, which runs every PostgreSQL scenario, not only war archive.

```bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
mkdir -p verify-dusk-evidence
log="verify-dusk-evidence/$(git rev-parse HEAD)-$(date -u +%Y%m%dT%H%M%SZ).log"
cluster="$(mktemp -d)"
cleanup() {
  if [[ -f "$cluster/data/postmaster.pid" ]]; then
    pg_ctl -D "$cluster/data" -m fast -w stop || { echo "cleanup=FAILED server_left_at=$cluster"; return; }
  fi
  rm -rf "$cluster"
  echo "cleanup=done removed=$cluster"
}
trap 'cleanup 2>&1 | tee -a "$log"' EXIT
id="cc-disposable-$(node -e 'process.stdout.write(require("crypto").randomBytes(16).toString("hex"))')"
port="$(node -e 's=require("net").createServer();s.listen(0,"127.0.0.1",()=>{process.stdout.write(String(s.address().port));s.close()})')"
initdb -D "$cluster/data" -U postgres --auth=trust -E UTF8 --locale=C >"$cluster/initdb.log"
# The redirections matter on Windows: without them the server holds the shell's pipes and the call hangs.
pg_ctl -D "$cluster/data" -l "$cluster/server.log" -w start -o "-p $port -h 127.0.0.1 -c timezone=UTC -c cluster_name=$id -c shared_preload_libraries=pg_stat_statements" </dev/null >/dev/null 2>&1 \
  || { tail -20 "$cluster/server.log" | tee -a "$log"; exit 1; }
{
  echo "sha=$(git rev-parse HEAD) port=$port server_id=$id"
  git status --porcelain | sed 's/^/uncommitted: /'
  CC_POSTGRES_SUITES_SERVER_URL="postgresql://postgres@127.0.0.1:$port" CC_POSTGRES_SUITES_SERVER_ID="$id" \
    bash scripts/verify-postgres-suites.sh && echo "harness_exit=0" || echo "harness_exit=$?"
} 2>&1 | tee -a "$log"
echo "log=$log"
grep -q '^harness_exit=0' "$log"
```

## Verdict

**PASS** needs all of these in the log:

- a `✓` line naming the scenario above;
- `tests/warArchiveReconciliation.postgres.integration.test.ts: cases_executed=N; skipped=0`;
- `harness_exit=0`;
- `cleanup=done`.

`FAIL` lines inside the "Row-lock negative control (failures are expected here)" group are intended. A nonzero `harness_exit` is not a pass, even with a `✓` for this scenario: report FAIL or BLOCKED with the first real error.

## Report

1. SHA and any uncommitted files.
2. Verdict, and the scenario name exactly as the log shows it.
3. War-archive case count and skips; anything else that ran or failed.
4. Limits: the schema is from `prisma db push`, not migrations (#2216); the alert sender, Clash of Clans war log and war history are test doubles; restart means a new Prisma client, not a new bot process; nothing here shows Discord delivery, CI, deployment or production behaviour.
5. Cleanup result and the log path.

Verification only: do not edit tracked files, commit, publish or change CI.
