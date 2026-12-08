# Production host transition runbook (#2273)

One-time, owner-operated move of the **same committed production release** from
the current receiver (source) to a new receiver (target). It does not build,
activate, authorize or promote a release. Writing this runbook authorizes no
production action: each step needs the owner's explicit approval at the time.

## How it works

`scripts/host_transition.py` adds two files to the retention publication root:

| File | Written by | Effect |
| --- | --- | --- |
| `host-fence.json` | `fence` on the source | Every activate, restart, rollback and reconcile is refused, on the source and on any copy of its custody. |
| `host-transition.json` | `adopt` on the target | Binds that custody to one machine under the owner's Ed25519 signature. Ordinary operations stay refused until `activate` commits. |

The signed record binds both machine identities, database identities and
Docker-local image/anchor IDs, the release, pointer and state generations, a
digest of retained history and both replay journals, the tooling bytes, and the
hashes of the fence, backup receipt and reconciliation outputs. History is never
rewritten: `activate` uses the ordinary committed-restart path, which appends
target health evidence. The recorded source database identity, image ID and
legacy anchor ID are translated to the target's values only on that machine.

Phases: `adopted` → `writes-possible` (persisted before Docker starts) →
`committed`, or `adopted` → `aborted`. **After `writes-possible` there is no
supported return to the source.**

Preconditions the tool enforces: the active release comes from a successful
operational *activation* (not a rollback); no unresolved activation, restart,
rollback or retention cleanup. Only one transition per custody is supported.

## 1. Prepare the target and install the approved tooling

Tooling is installed from the exact merged `dev` commit of the reviewed PR. No
`main` promotion or new application artifact is involved, and `deploy-prod.sh`,
the adapter, the dispatch script and the workflow pins are unchanged.

1. Record the merged commit SHA. On **both** hosts, install these files from it
   into `~/.local/lib/clashcookies/`, and compare each `sha256sum` with
   `git show <sha>:scripts/<file> | sha256sum`:
   `host_transition.py`, `durable_activation_transaction.py`,
   `durable_artifact_retention.py`, `immutable_runtime_lifecycle.py`,
   `immutable_runtime_preparation.py`, `migration_compatibility.py`,
   `production_wrapper_immutable_runtime.py`, `runtime_artifact_provenance.py`,
   `validate-runtime-artifact.py`.
   Install the other receiver files (`~/deploy-prod.sh`,
   `production_workflow_dispatch.py`,
   `trusted_ssh_artifact_delivery.py`) on the target at the bytes approved for
   `main`. The signed record binds the nine module digests.
2. The installed modules differ from current `main` until the next ordinary
   `dev` → `main` promotion. The launcher's receiver drift check compares with
   the approved `main` being released, so that release must contain this commit.
   Anything built from an older `main` is refused; do not bypass that.
3. Target requirements: the receiver user `tilo` with Docker access; identical
   absolute paths for every custody root; `openssl`; the pinned `gh` verifier;
   PostgreSQL 17; the production network name; free loopback application port.
4. Pull the pinned release image. Pull the legacy image **by digest** (a
   `docker load` loses `RepoDigests`), tag it with the preserved
   `protected_image_ref`, and create the inert anchor. Read the values from
   `<publication root>/legacy-runtime-baseline.json`:

   ```bash
   docker pull <legacy repository>@<identity.image_digest>
   docker tag <legacy repository>@<identity.image_digest> <protected_image_ref>
   docker container create --name <protected_container_name> <protected_image_ref> true
   ```

   Never start the anchor. Do not edit the baseline file.

## 2. Capture current source evidence (read-only)

Set the same environment the receiver uses for immutable `restart` (the same
values on both hosts):

```bash
export CC_IMMUTABLE_RUNTIME_PUBLICATION_ROOT=... CC_IMMUTABLE_RUNTIME_PREPARED_ROOT=...
export CC_IMMUTABLE_RUNTIME_REPOSITORY_ROOT=... CC_IMMUTABLE_RUNTIME_ACTIVATION_JOURNAL=...
export CC_IMMUTABLE_RUNTIME_TRUSTED_ROOT=... CC_IMMUTABLE_RUNTIME_TRUSTED_ROOT_VERSION=...
export CC_RECEIVER_AUTHORIZATION_POLICY=... DEPLOY_LOCK_FILE=... DEPLOY_RUNTIME_ENV_FILE=...
export GH_ATTESTATION_CLI=...
# Set only if the receiver overrides the defaults:
# CC_IMMUTABLE_RUNTIME_CONTAINER_NAME CC_IMMUTABLE_RUNTIME_NETWORK CC_IMMUTABLE_RUNTIME_HOST_PORT
T=~/.local/lib/clashcookies/host_transition.py
python3 "$T" status
```

Record: active release identity, pointer and state generation, latest
operation ID, `docker ps -a`, `free -m`, PostgreSQL server version, and roles
and grants (no passwords):

```bash
pg_dumpall --globals-only --no-role-passwords
psql -X -d <db> -c '\du+' -c '\l+' -c '\dn+' -c '\dp *.*' -c '\ddp'
```

Compare with the target before cutover. The December 4 rehearsal restored with
`--no-owner --no-privileges`, so **role and grant parity is not yet proven**.

## 3. Fence writers and prevent restarts

Downtime starts here.

1. Keep the backup timer and any other scheduled job that writes disabled. Stop
   the mirror or any other client of this database.
2. Review in-flight deliveries and claims you do not want repeated after start.
3. Stop the application without removing it, and clear every automatic restart:

   ```bash
   docker update --restart no <app container>
   docker stop <app container>
   ```

4. `python3 "$T" fence`. It refuses while an application container runs or can
   auto-restart, while any other database session is connected, or if history
   is unresolved. It starts one short-lived inspection container; if memory
   prevents that, stop and resolve it.

Never `docker start` or `docker compose up` the application on a fenced source.
The fence cannot stop a manual Docker command.

## 4. Take the final backup

Run the existing isolated backup **after** the fence
(`ops/backup/README.md`). Keep its admission thresholds (including 334.7 MiB
available memory). If it defers, free memory by stopping non-essential
services; if it still defers, stop and decide with the owner. Do not lower
thresholds.

## 5. Retrieve, verify and restore independently

Follow the Recovery steps in `ops/backup/README.md`: download the encrypted
object with the recovery key, compare SHA-256 with the object metadata,
decrypt, inspect, and restore into the target PostgreSQL 17. Then apply the
roles and grants from step 2 and confirm the application role can connect.
Write the receipt (`archive_*` describe the encrypted object,
`retrieved_sha256` is computed from the independently downloaded bytes):

```json
{"contract":"clashcookies.host-transition-backup","version":1,"archive_sha256":"<hex>","archive_bytes":0,"retrieved_sha256":"<hex>","snapshot_started_at":"YYYY-MM-DDTHH:MM:SSZ"}
```

## 6. Transfer custody and reconcile

1. With the source still fenced, archive and copy: publication root, prepared
   root (includes the legacy runtime), repository root, both replay journals,
   policy, allowlist, public key, trusted root, receiver request and
   expectation roots, and expected-identity/offline-expectation files. Extract
   as `tilo` at the same paths with `tar -xpf ... --no-same-owner`, so UID
   differences are resolved and modes preserved. Create the target runtime env
   file privately (`0600`); do not copy host-only settings blindly.
2. Run `ops/deploy/host-transition-reconciliation.sql` on both databases with
   `psql -X -At -F, -v ON_ERROR_STOP=1 -f ... > <side>.csv`. `cmp` must succeed.

The database identity includes the URL destination and the server's observed
address, port and version. Settle the target PostgreSQL container's version and
network address **before** `plan`; changing them later makes restart and
rollback refuse, as it does today.

## 7. Authorize and activate the target

```bash
E="--backup-receipt backup.json --source-reconciliation source.csv --target-reconciliation target.csv"
python3 "$T" plan --transition-id <id> --tooling-revision <merged dev sha> --record-out authority.json $E
```

The owner reviews `authority.json`, then signs those exact bytes with the
existing release-authorization key, off both servers, and returns the signature:

```bash
openssl pkeyutl -sign -rawin -inkey <owner private key> -in authority.json -out authority.sig
```

```bash
python3 "$T" adopt --record authority.json --signature authority.sig $E
python3 "$T" activate
```

Authority expires after 4 hours by default (`--valid-hours`, at most 24).
Repeating `adopt` with the same signature is safe.

## 8. Recovery

**Before `writes-possible`** (`status` shows `null` or `adopted`):

```bash
python3 "$T" abort --receipt-out abort.json            # target
python3 "$T" release-source --abort-receipt abort.json --confirm-target-never-wrote   # source
```

`abort` retires that target copy permanently. `release-source` only lifts the
fence; start the source yourself with the ordinary wrapper `restart` mode. A
retry needs a new fence, backup and target custody copy.

**After `writes-possible`:** the source is stale. Do not release or start it.

- Interrupted or unhealthy start: fix the cause and rerun `activate`. It is
  idempotent, removes only its own partial container, and may be rerun after
  the authority has expired.
- `committed`: use the ordinary wrapper `restart`, `rollback` and
  reconciliation modes. Rollback still needs its own signed authorization.
- Returning data to the old host is a separate, unsupported operation: it
  requires reconciling target writes first and a newly reviewed plan.

## 9. Verify immediately

1. `python3 "$T" status` shows `committed`.
2. Exactly one application container; `/healthz` reports database and Discord
   `ok` with the expected build SHA.
3. Add the target IP to the Clash of Clans API key allowlist (before activation
   if the bot needs it to become ready).
4. Check representative Discord commands, one scheduled feed or reminder cycle,
   and logs for duplicate deliveries or API errors.
5. Only now repoint the deployment SSH host and pinned known-hosts entry
   (repository workflow secrets and the operator launcher configuration).
6. Re-enable monitoring. Enabling the backup timer on the target remains a
   separate approval.
7. Keep the fenced source intact until the owner accepts the cutover. The next
   release is the ordinary `dev` → `main` procedure, which also restores
   receiver parity.

## Limits

- Docker image-ID behaviour on the real target is verified by `plan`, not by CI.
- Environment-specific paths, secrets, roles and live source state are not
  verified by the repository tests, which use synthetic hosts.
