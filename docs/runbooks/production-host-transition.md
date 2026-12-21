# Production host transition runbook (#2273)

One-time, owner-operated move of the **same committed production release** from
the current receiver (source) to a new receiver (target). It does not build,
activate, authorize or promote a release. Writing this runbook authorizes no
production action: each step needs the owner's explicit approval at the time.

## How it works

`scripts/host_transition.py` adds two files to the retention publication root:

| File | Written by | Effect |
| --- | --- | --- |
| `host-fence.json` | `fence` on the source | The receiver refuses activate, restart, rollback and reconcile on the source, and on copies of its custody taken while fenced that have no committed transition. |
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

**What these files cannot do:** they only stop receiver operations that read
them. They do not stop `docker start`, `docker compose up`, a host reboot with
an automatic restart policy, edited files, or a custody copy taken before the
fence. No command can know how many copies exist, so no command releases a
fenced source.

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

Create the same roles, memberships, database owner, database grants and
role/database settings on the target before restoring. The December 4 rehearsal
restored with `--no-owner --no-privileges`, so **role and grant parity is not
yet proven**; step 6 proves it. Record no passwords or connection strings.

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
object with the recovery key (not the staging copy), compute its SHA-256 and
size, and compare them with the object metadata. Record the object's version ID,
Object Lock mode and retain-until time from the read-only `head-object` result.
Decrypt, inspect, and restore into the target PostgreSQL 17 **keeping owners and
privileges** (roles first; no `--no-owner` or `--no-acl`):

```bash
pg_restore -d <db> --exit-on-error --single-transaction <decrypted dump>
```

## 6. Transfer custody and reconcile

1. With the source still fenced, archive and copy: publication root, prepared
   root (includes the legacy runtime), repository root, both replay journals,
   policy, allowlist, public key, trusted root, receiver request and
   expectation roots, and expected-identity/offline-expectation files. Extract
   as `tilo` at the same paths with `tar -xpf ... --no-same-owner`, so UID
   differences are resolved and modes preserved. Create the target runtime env
   file privately (`0600`); do not copy host-only settings blindly.
2. On the fenced source Linux host, run this as a database superuser against
   the source database and save `source.txt`:

   ```bash
   psql -X -q -At -v ON_ERROR_STOP=1 -d <source-db> -f ops/deploy/host-transition-reconciliation.sql > source.txt
   ```

   On the restored target Linux host, run the same command as a database
   superuser against the target database and save `target.txt`:

   ```bash
   psql -X -q -At -v ON_ERROR_STOP=1 -d <target-db> -f ops/deploy/host-transition-reconciliation.sql > target.txt
   ```

   Each query returns one text column whose values contain literal pipe
   markers. Keep this canonical unaligned text output; `-F` does not turn
   those markers into CSV. Record `sha256sum source.txt` on the source host and
   `sha256sum target.txt` on the target host. Transfer both files in binary-safe
   mode to the same trusted Linux shell, then verify each copied file's SHA-256
   matches the value recorded on its originating host. Do not pass either file
   through an editor or any text-mode conversion. In that same trusted Linux
   shell, run `cmp source.txt target.txt`; it must succeed byte for byte. Both
   outputs must be complete and retain the SQL's ordered section markers.
   The output compares exact row counts and content hashes for every table (claims,
   delivery records and ledgers included), sequences, migrations, schema
   objects, roles, memberships, settings, owners and grants. The output has
   names and hashes only. Resolve every difference; never edit an output file.
   It reads every row, so allow time on the memory-limited source.
3. On the target, run `python3 "$T" status` for `host_sha256`, then write the
   receipt from observed values:

```json
{"contract":"clashcookies.host-transition-backup","version":1,
 "snapshot_started_at":"YYYY-MM-DDTHH:MM:SSZ",
 "object":{"bucket":"<name>","key":"daily/...dump.age","version_id":"<id>","bytes":0,"sha256":"<hex>","retention_mode":"GOVERNANCE","retain_until":"YYYY-MM-DDTHH:MM:SSZ"},
 "retrieval":{"bytes":0,"sha256":"<hex>","retrieved_at":"YYYY-MM-DDTHH:MM:SSZ"},
 "restore":{"archive_sha256":"<hex>","target_host_sha256":"<status host_sha256>","pg_restore_exit_status":0,"completed_at":"YYYY-MM-DDTHH:MM:SSZ","reconciliation_sha256":"<sha256sum target.txt>"}}
```

`object`, `retrieval` and `restore.archive_sha256` describe the encrypted
object. The tool checks that they agree, that the snapshot follows the fence,
and that Object Lock lasts at least 14 days from the snapshot. It does **not**
contact B2, read the archive or observe the restore: the owner verifies those
values before signing. No credentials, URLs or row data belong in any file here.

The database identity includes the URL destination and the server's observed
address, port and version. Settle the target PostgreSQL container's version and
network address **before** `plan`; changing them later makes restart and
rollback refuse, as it does today.

## 7. Authorize and activate the target

```bash
E="--backup-receipt backup.json --source-reconciliation source.txt --target-reconciliation target.txt"
python3 "$T" plan --transition-id <id> --tooling-revision <merged dev sha> --record-out authority.json $E
```

The owner reviews `authority.json` together with the receipt and both
reconciliation files (the record holds their hashes), then signs those exact bytes with the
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

**After `writes-possible` or `committed` on any copy:** the source is stale. Do
not release or start it.

- Interrupted or unhealthy start: fix the cause and rerun `activate`. It is
  idempotent, removes only its own partial container, and may be rerun after
  the authority has expired. A failed flush or write is also fixed by rerunning
  it: nothing starts until the record is proven durable.
- `committed`: use the ordinary wrapper `restart`, `rollback` and
  reconciliation modes. Rollback still needs its own signed authorization.
- Returning data to the old host is a separate, unsupported operation: it
  requires reconciling target writes first and a newly reviewed plan.

**Before any copy reached `writes-possible`: owner recovery of the source.**
There is deliberately no command for this. The owner completes and records
every check; if any is uncertain, the source stays fenced.

1. List every place the fenced custody was copied: target extraction paths,
   transfer archives, other hosts and workstations.
2. On the target, `python3 "$T" status` must show `null`, `adopted` or
   `aborted`. Run `python3 "$T" abort`. It retires that copy only.
3. Verify the target cannot start: `docker ps -a` has no application container,
   no compose project, unit or job can create one, and no manual start has
   happened. Check the target database shows no application writes since the
   restore (rerun reconciliation and `cmp` with the signed result).
4. Delete every other custody copy and transfer archive, the signed
   `authority.json` / `authority.sig`, and the target runtime env file.
5. Wait until the authority's `expires_at` has passed (printed by `abort`).
   Until then a restored copy could adopt or activate with that signature.
6. Only then, on the source, with the application still stopped:

   ```bash
   mv <publication root>/host-fence.json <publication root>/host-fence.released-$(date -u +%Y%m%dT%H%M%SZ).json
   sync
   ```

7. Start the source with the ordinary wrapper `restart` mode. A later attempt
   needs a new fence, backup, custody copy and signature.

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
