# ClashCookies production backup automation

This directory contains a disabled-by-default implementation for daily PostgreSQL 17 custom-format backups. It does not provision B2, create credentials, install systemd units, upload the existing Windows backup, alter the production VM, run Prisma migrations, or start a timer.

## November 15, 2026 operator update — real backup and recovery

The November 14 operator checkpoint/checklist below is a **dated historical snapshot**, not the current backup status. On November 15 the operator explicitly approved **one** manual production run. The original isolated runner failed (exit 1) without actionable diagnostic output, but one real encrypted daily object was uploaded, independently HEAD-verified under Governance retention, downloaded using the read-only B2 recovery credentials, SHA-256 verified, decrypted with the primary off-host age identity, inspected by PostgreSQL 17.12 and transactionally restored into a separate disposable Windows PostgreSQL 17.12 cluster. The restore reported 119 public tables, 109 with positive **estimated** row counts (~452,298 estimated rows); the cluster and plaintext recovery files were removed after shutdown. The encrypted local copy remains retained. The complete operator evidence, checksum and precise caveats are in the [production backup readiness roadmap](../../docs/roadmaps/production-backup-readiness.md).

**The original 10:22 UTC attempt failed and produced no weekly object; a separately authorized corrected 21:33 UTC run later succeeded with both daily and weekly objects.** PR [#2001](https://github.com/tonykslee/ClashCookies/pull/2001) was deployed to the isolated runner at `eb955ca5` and exercised in that successful manual run. The operator also confirmed the Healthchecks.io success ping. This is **not** an unattended-cycle test: the timer remains disabled, expected-object monitoring and key custody remain open, and release is blocked. The earlier off-host restore covered a different daily archive, and deeper restore checks (exact counts, constraints, extensions, triggers and isolated application smoke test) were not performed.

## November 15 isolated-runner correction deployment and next controlled-test gate

The operator preserved the Linux-adjusted lockfile and original compiled `dist` (including a private 4.2 MB archive) in `/home/tilo/clashcookies-backup-rollback-20261115/`, checked out the exact reviewed [PR #2001](https://github.com/tonykslee/ClashCookies/pull/2001) merge commit `eb955ca55b89979ecf76d0f7e9f972228b3e7edd` in detached-HEAD state at `/opt/clashcookies`, and compiled with `/opt/clashcookies-node24/bin/node`. TypeScript compilation and both backup-file syntax checks passed; generated JavaScript was inspected for whole-second retention rounding and sanitized error reporting, and tracked Git status was clean. The systemd service's `ExecStart` still targets `/opt/clashcookies/dist/scripts/backup.js`.

At this earlier deployment checkpoint the service's `failed` state reflected the **10:22 UTC November 15 execution**; no corrected service invocation had yet taken place. A separately approved corrected manual run **subsequently succeeded at 21:33 UTC** as documented below. The timer stayed disabled/inactive and production `/healthz` returned HTTP 200. The main production bot checkout, PostgreSQL application data/configuration, and live service deployment were untouched.

**Historical pre-run test plan (completed later that day; not authorization for another run):** before requesting approval, verify current disk/inode headroom for both temporary plaintext and encrypted archives, DB read-only grants, backup staging/account restrictions, B2 object-lock configuration and available unique-key behavior, exact pinned runner revision, systemd/timer state, health, and notification configuration without revealing credentials. After **separate explicit authorization**, a single bounded manual service run may be used to verify process exit, sanitized diagnostic stage, object-specific retention/size/checksum and daily plus expected Sunday weekly coverage, temporary cleanup, and success/failure monitoring. Avoid a second run or upload without authorization, including retries initiated manually. Do **not** enable the timer, unpause monitoring, restart the bot, run migrations, or promote `dev` to `main` based on build-only verification.

## November 15 controlled corrected-run result (operator-verified)

After separate explicit approval, the operator invoked `clashcookies-backup.service` **once** using isolated runner `eb955ca5`. The journal confirms `2026-11-15 21:33:20–21:33:51 UTC`, `backupId=20261115T213320397Z-751ad1dfe1f4`, `objects=2`, and `bytes=29919562`; systemd ended `Result=success`, `inactive/dead`. In B2, both `clashcookies-prod/daily/2026/11/15/` and `clashcookies-prod/weekly/2026/11/15/` contain the same backup ID, each with 29,919,562 bytes. HEAD metadata for each reported SHA-256 `2d28a5aeb6ea2b1e063cba152c232ba304ae6300bbb9c773e4bd3e91c88d543d`, `AES256`, and `GOVERNANCE` Object Lock. Daily retain-until is `2026-11-29T22:33:38+00:00`; weekly is `2027-01-10T22:33:46+00:00`. This verifies object presence and **provider-reported** matching checksum/retention metadata, not an independent download/hash of the new archive. The restricted staging directory contained no leftover dump/encrypted archives or temporary backup directory in the inspected depth. The operator observed an actual Healthchecks.io **success ping** for the run. `clashcookies-backup.timer` remained disabled/inactive and production `/healthz` HTTP 200.

**M5 controlled-run evidence is PASS.** The earlier November 15 daily archive, not this new one, was independently retrieved and restored into disposable off-host PostgreSQL 17 (M6 core PASS). Independent object-freshness/missing-object monitoring, administrative recovery-key custody, independent age escrow, unattended scheduling and production release are **not** cleared. No repeat manual backup or timer activation is authorized. Treat the November 14 setup instructions and original 'first REAL backup' checklist below as dated historical snapshots, not current gates; the [readiness roadmap](../../docs/roadmaps/production-backup-readiness.md) is the current status record.

## Architecture

### Automatic migration releases

An exact approved `main` promotion may proceed with the candidate's expected database migration only after `deploy_prod.py` has delivered and prepared that exact candidate, read the receiver-owned activation binding and database identity, then explicitly started `clashcookies-backup.service` through the fixed command `sudo -n /usr/bin/systemctl start clashcookies-backup.service`. The deploy process never holds the FB-027 deployment lock while starting the unit. The backup runner independently acquires the existing shared lock, reads the effective database/server tuple through the same pg_service connection used for `pg_dump`, repeats that identity query after the dump, and refuses to upload if the identity changed. The identity digest is included in every resulting B2 object's metadata. After all required protected B2 objects and temporary-file cleanup have been verified, and before releasing the shared lock, the runner atomically replaces `/var/lib/clashcookies-backup-receipts/deploy-success.json` with a bounded receipt containing a unique receipt ID, the exact backup ID, bytes, SHA-256, database identity, object keys, and systemd `INVOCATION_ID` when present. The prior receipt is only a freshness baseline: it must be structurally valid, but may be stale. On the first provisioned run, only definitive `ENOENT` may serve as the missing baseline; permission, transport, corrupt, and oversized evidence fail closed. After the fixed start succeeds, the launcher requires a distinct, fresh receipt and backup ID with strictly advancing timestamps, then exact matching backup ID, bytes, SHA-256, database identity, and protected daily object from the read-only B2 verifier before activation can be signed or dispatched. The launcher binds the exact receipt identity, object digest, amount, timestamps, inventory/schema digests, and receiver-observed database identity into the signed activation context; receiver-side mismatch fails closed. A missing post-start receipt means an old or incompletely provisioned receiver and blocks activation. It does not rely on systemd retaining `InvocationID` after a oneshot exits.

This does not run Prisma or any migration during backup, does not enable the backup timer, and does not grant shell, database, service-management, or arbitrary systemctl permission. A timeout or lost start acknowledgment is never retried; the receiver release marker remains for reconciliation and activation does not proceed. The backup's shared deployment lock serializes with concurrent manual/recovery work. Code-only releases retain the existing fresh timer/object gate and do not request a new backup.

The narrow sudoers source is [`clashcookies-backup-deploy.sudoers`](clashcookies-backup-deploy.sudoers). Future receiver setup must verify the configured SSH account is `tilo`, install the file root-owned mode `0440` as `/etc/sudoers.d/clashcookies-backup-deploy`, and validate it with `visudo -cf`. This installation is a rollout prerequisite; this PR does not install it or assume the current receiver has this permission. The installed backup runner/service hashes and `BACKUP_PSQL_PATH` must also be updated from the reviewed build. A missing permission or old runner fails before activation.

The backup and receiver identity probes both use PostgreSQL's textual `server_version_num` setting (for example, `170012`), not the human-readable version; the digest uses compact ASCII-escaped JSON. The service and receiver must observe the same database, schema, address, port, and version over TCP. No target field is normalized away.

The B2 verifier validates provider-reported digest and Object Lock metadata plus this database identity. It does not download or decrypt a fresh object; per-release restore verification still depends on the separately controlled off-host recovery process and existing restore evidence.

The service runs the explicitly configured PostgreSQL 17 `pg_dump` binary with `--format=custom` through a PostgreSQL service file. Startup verifies that the selected binary reports major version 17 and fails closed for any other version. The service selects the libpq service as `service=clashcookies_backup`, so the `dbname=clashcookies` value in `pg_service.conf` remains authoritative. The database password is delivered through a service-account-owned `.pgpass`; no database URL is placed in process arguments. `PGOPTIONS=-c default_transaction_read_only=on` is applied to the dump session.

The completed archive is encrypted locally with `age` to both public recipients. Only public recipient strings are present on the VM. Private identities remain off-host in the operator password manager and emergency escrow.

The encrypted bytes are uploaded to a private Backblaze B2 S3-compatible bucket with Governance Object Lock. A single daily run writes to `daily/`; on the configured UTC weekday it also writes the same encrypted bytes to `weekly/`, and on the configured monthly day it writes to `monthly/`. Each object has a unique key, checksum metadata, and an explicit retention date:

- daily: 14 days
- weekly: 56 days
- monthly: 186 days

The service calculates each Object Lock deadline immediately before its upload, not when database capture begins. It adds a one-hour safety margin to the 14/56/186 full-day periods. The B2 lifecycle rules in `b2-lifecycle.json` hide objects one full day after those periods have elapsed (15/57/187 days), leaving additional safety margin. They delete one day after hiding. B2 lifecycle processing is periodic, so deletion can be delayed; it must never occur earlier than the Object Lock retention. B2 lifecycle rules cannot delete an actively locked object.

The production upload key must not have `bypassGovernance`, `deleteFiles`, bucket-configuration, or lifecycle-rule permissions. It needs only bucket/prefix-scoped list/read/write and per-object retention read/write capabilities required by the chosen B2 API client. Keep a separate read-only recovery key and an off-host administrative key.

## M7b execution hardening

The service receives the receiver-configured FB-027 deployment lock through systemd `OpenFile=` as the named read-only descriptor `fb027-deploy-lock`. The runner verifies the descriptor name, `/proc/self/fd/3` identity, regular-file/link-count/private-mode contract, and the receiver-provided owner UID, then starts a supervised shell that takes a nonblocking shared `flock` in numeric descriptor-only mode on child fd 3. The helper remains alive, reports its PID/name, and explicitly unlocks before exit; deployment retains its exclusive lock, so preparation and activation cannot overlap backup execution without changing the lock file's private permissions or granting backup sudo access. `ProtectHome=true` remains enabled because systemd opens the private lock before applying the service sandbox and only the inherited descriptor is used by the runner.

Before creating a temporary directory, the runner reads fresh `/proc/meminfo`, memory PSI, and staging-filesystem disk/inode counters both before lock acquisition and again after acquiring the shared deployment lock. Admission requires at least 334.7 MiB available memory (`234.7 MiB` historical peak plus a `100 MiB` production reserve), 64 MiB free swap, low memory PSI, 1 GiB free staging-filesystem space, and 10,000 free inodes. Byte/count fields are integral; PSI percentages may be fractional. `MemoryMax=256M` is a bounded service cgroup ceiling, approximately 21.3 MiB above the historical peak and below the host admission threshold; this policy preserves approximately 78.7 MiB of the admission reserve at the cgroup ceiling, but is not a guarantee because the database remains outside the backup cgroup. `MemorySwapMax=64M` is an independent cgroup ceiling. Backup-specific admission remains a separate fresh pressure/resource gate, and high PSI or insufficient headroom defers the run.

`systemd-analyze verify` is syntax-only. Actual `OpenFile=` handoff remains a separate installation acceptance gate: before enabling or activating the unit, run an isolated disposable service as `clashcookies-backup` with the real unit, `ProtectHome=true`, and the real private lock; verify the named descriptor path, owner and mode, shared/exclusive `flock` contention, helper lifetime, and absence of residual processes. This PR does not claim that runtime gate passed.

The unit bounds execution at 15 minutes, termination at 90 seconds, memory at 256 MiB, and swap at 64 MiB. The runner has a 14-minute overall deadline, at most three resource/lock attempts with 5/15-second backoff, and no service-level automatic restart loop. Resource or deployment contention defers with a non-success notification; ordinary upload retries remain bounded by `BACKUP_MAX_ATTEMPTS`. Subprocess termination is confirmed before cleanup and lock release. Cleanup removes only the exact private temporary directory created by the current attempt after rechecking its directory, symlink, owner, device/inode, and marker identity. Positively identified new-format residual attempts cause a fail-closed deferral before another dump; unresolved new-format residuals are also preserved. The three pre-existing unidentified staging entries are never scanned or removed by this runner.

`BACKUP_RUNNER_SHA256` and `BACKUP_SERVICE_SHA256` must match the installed regular `dist/scripts/backup.js` and `dist/backup/BackupService.js` files. The entry script verifies both hashes before dynamically loading backup behavior. `BACKUP_DEPLOYMENT_LOCK_FILE` and `BACKUP_DEPLOYMENT_LOCK_OWNER_UID` must exactly match the `OpenFile=` path, receiver configuration, and lock owner. These values are non-secret installation metadata and belong in the root-owned `0600` environment file, not in Git-populated production configuration.

## M7c independent B2 freshness monitoring

The repository contains a GitHub-hosted verifier at `.github/workflows/backup-freshness.yml` and `scripts/backup-freshness-monitor.js`. Its only trigger is the GitHub `schedule` event at **05:37 UTC** (`37 5 * * *`), after the existing 02:15 UTC backup schedule and three-hour grace period. The workflow is explicitly disabled by default: it exits before checkout or secret exposure unless the protected repository variable `CLASHCOOKIES_M7C_MONITOR_ENABLED` is exactly `true`. GitHub scheduled workflows run from the repository's default branch and may be delayed or dropped; the verifier therefore sends to a separate Healthchecks.io dead-man check whose expected schedule and grace must be configured independently. This workflow has no `pull_request` or `push` trigger, uses `persist-credentials: false`, and exposes monitor secrets only to the verifier step.

For the current UTC date it requires a completed daily object under the date prefix. On Sunday UTC it also requires a weekly copy, and on the first UTC calendar day it requires a monthly copy. The producer's backup ID convention is `YYYYMMDDTHHMMSSmmmZ-<id>`; capture must be a valid timestamp for the expected UTC date and must not be after provider upload or evaluation time. Multiple same-day daily captures are legitimate: the latest valid capture is selected deterministically, due copies must match it exactly, and a newer incomplete capture fails closed rather than allowing an older set to mask it. Each due copy must have the same backup ID, size, and SHA-256 metadata as the daily copy; the key path, `backupid`, `retention`, completed-upload action, B2 `AES256`/`SSE-B2` metadata, and native `fileRetention.value.mode = "governance"` retention deadline are checked. The monitor accepts `contentSha1` as 40 hexadecimal digits, `"none"`, or `"unverified:"` followed by exactly 40 hexadecimal digits. The unverified form is accepted as provider metadata and does not establish SHA-1 verification. The producer’s custom SHA-256 metadata is still required and validated separately. The retention floor is the configured full number of days from provider `uploadTimestamp`; the producer's one-hour safety margin is calculated before upload and is not added again by the verifier. A schedule delayed across UTC midnight fails closed until the expected-date policy is reviewed.
It uses only the B2 Native API: `b2_authorize_account` v4 and bounded `b2_list_file_names` pages. The dedicated monitor key must be restricted to bucket `clashcookies-prod-backups`, prefix `clashcookies-prod/`, and exactly `listFiles` plus `readFileRetentions`. It must not have `readFiles`, write, delete, bucket, sharing, or Governance-bypass capabilities, and must not be the upload or recovery key. No archive is downloaded and no VM or database is contacted.

The workflow expects repository secrets named `CLASHCOOKIES_M7C_B2_KEY_ID`, `CLASHCOOKIES_M7C_B2_APP_KEY`, and `CLASHCOOKIES_M7C_HEALTHCHECKS_URL`. The last value belongs to a new Healthchecks.io check, separate from the backup service heartbeat; successful verification pings the check and any verification/provider/notification failure uses its `/fail` endpoint. Missing verifier execution is detected by the check's own schedule/grace; configuration presence alone is not an independent B2 freshness pass. The verifier bounds each request to five seconds, enforces an absolute overall deadline with five seconds reserved for failure notification, retries transient failures at most twice, caps each listing at eight pages of 1,000 entries, caps JSON responses at 256 KiB, and exits within 45 seconds.

Activation remains a separate gate. After this code is reviewed and merged to the default branch, an authorized operator must create the restricted metadata-only B2 key, confirm its capability/prefix/bucket response, configure the three protected GitHub secrets, create and configure the separate Healthchecks check, and observe one scheduled run with sanitized success/failure behavior. No live credential creation, secret configuration, monitor activation, backup execution, timer activation, production installation, or new infrastructure is performed by this PR. The expected incremental usage is one small daily B2 metadata listing/authorization check and one Healthchecks ping; confirm current provider transaction caps and any Healthchecks plan/quota before activation. The droplet and AI budgets do not change.

## Manual Backblaze setup

An authorized operator must perform these steps in Backblaze before activation:

1. Create a private bucket in the selected region.
2. Enable Object Lock and set a 14-day default retention safety floor. Do not set a 180-day default for every object.
3. Apply `b2-lifecycle.json` to the bucket. Review each prefix and confirm that `daysFromUploadingToHiding` is not less than its retention period.
4. Create a bucket-scoped production key without `bypassGovernance`, delete, lifecycle, or bucket-management capabilities.
5. Create a bucket-scoped read-only recovery key and keep it off the VM.
6. Record the bucket endpoint, bucket name, region, key identifiers, and capability review without recording secret values in Git.
7. Create the primary and emergency age key pairs off-host. Install only the two public recipients in `/etc/clashcookies/backup.env`.
8. Store the private identities in separate off-host recovery locations.
9. Configure an external heartbeat and failure-alert destination that accepts only the non-sensitive event payload documented below.

Do not grant the production key `bypassGovernance`. In Governance mode, that capability is what permits shortening retention or deleting a locked object.

## Provisioning evidence and open recovery gates (operator session, 2026-11-14 UTC)

Detailed VM inspection and **subsequent** role/account provisioning, isolated runner build, monitoring delivery tests, and disabled systemd installation are recorded in the [operator preflight continuation](../../docs/diagnostics/backup-operator-preflight-2026-11-14.md). The [production backup readiness roadmap](../../docs/roadmaps/production-backup-readiness.md) tracks milestone progress; this runbook's checklist is the **canonical activation gate**. All host results are operator-reported snapshots, not proof of a real off-site database restore or production release.

This is an **operator-reported setup, harmless test-object recovery, and subsequent provisioning record**, not a completed real encrypted off-site database backup or a production release authorization. Evidence was checked from the operator's displayed B2/AWS/age command results; GitHub CI did not independently inspect the provider account or private key custody. Do not commit key identifiers, credentials, private age identities, or authentication output.

### Completed and observed

- **Bucket:** `clashcookies-prod-backups` in B2 US West `us-west-004` (`https://s3.us-west-004.backblazeb2.com`), private, SSE-B2 AES-256. B2 `bucket get` reported Object Lock enabled, default **Governance / 14 days**, and revision 5.
- **Lifecycle:** `b2-lifecycle.json` was applied and read back from B2: `clashcookies-prod/daily/` hides after 15 days, `weekly/` after 57 days, `monthly/` after 187 days; all delete one day after hiding and cancel unfinished large uploads after one day. Actual future lifecycle expiration/deletion has **not** been observed.
- **Production upload key:** provider key metadata showed one-bucket and `clashcookies-prod/` prefix restrictions, S3 support, no expiry, and exactly `listBuckets`, `listFiles`, `readFiles`, `writeFiles`, `readFileRetentions`, `writeFileRetentions`. It has no delete, Governance-bypass, or bucket-management capabilities. A scoped S3 list and actual test upload succeeded.
- **Recovery key:** a separate bucket/prefix-restricted, no-expiry S3 key showed exactly `listBuckets`, `listFiles`, `readFiles`, `readFileRetentions`; read-only Object Lock inspection and an actual download succeeded.
- **Encryption custody:** the operator generated independent primary and emergency age v1.3.2 identities off-server and reported storing backup copies separately. Only public age recipients belong on the eventual backup runner. Independent escrow/permissions audit is still pending.
- **Harmless test-object recovery:** an age-encrypted test text object was uploaded with explicit **Governance** retention of 14 days plus one hour. S3 `head-object` and `get-object-retention` verified expected size, SHA-256 metadata, AES-256 encryption, and retain-until **2026-11-28 05:28:14 UTC**. The separate recovery key downloaded the same encrypted bytes; its SHA-256 matched the original; **both** off-server age identities independently decrypted to the original text byte-for-byte. This did **not** execute the production backup script, upload database data, or test PostgreSQL restore.
- **Temporary access cleanup:** temporary administrative bootstrap credentials were reported revoked; three temporary local AWS profiles were removed, and ten named test/authentication files were deleted. Permanent key secrets remain in the operator's password manager, not in Git. The protected test object remains until its retention/lifecycle rules permit cleanup.

### Preflight and activation checklist — first REAL backup and release still BLOCKED

- [x] Private B2 bucket, Governance 14-day default, 14/56/186-day explicit retention policy, 15/57/187-day lifecycle hide rules, scoped keys, and harmless encrypted test-object retrieval/decryption verified from operator output.
- [ ] Independently verify durable **off-host administrative recovery key** custody and both age identity escrow locations and access protections. The earlier temporary admin bootstrap key was revoked; provider administrative recovery must not depend on that key.
- [x] Host PostgreSQL `17` client (`pg_dump` 17.12), `age` 1.1.1, AWS CLI 2.40.3, dedicated Node 24.22.3 and isolated runner compiled from reviewed `dev` commit `15677f03`. Operator checked restricted account tool/read permissions and denied source write permissions.
- [x] Dedicated `clashcookies_backup` PostgreSQL role, scoped `CONNECT`/`USAGE`/`SELECT` on 119 tables and 16 sequences plus default privileges, no write permission, SCRAM login via backup-account-owned `0600` `.pgpass`. Non-login/no-sudo Linux backup account, restricted staging path, root-only `0600` `backup.env` and safe service config verified.
- [x] B2 credentials, `us-west-004` region/endpoint and two age **public** recipients configured; read-only B2 listing succeeded as restricted backup account. **Actual backup upload permission/metadata remains to be exercised only after explicit approval.**
- [x] Reviewed/CI-green code/config PR [#1989](https://github.com/tonykslee/ClashCookies/pull/1989) merged. `systemd-analyze verify` passed and operator installed service and timer as root-owned `0644`, **both inactive**; service static, timer **disabled**.
- [x] External Healthchecks.io cron `15 2 * * *` UTC configured. Restricted backup account delivered harmless `/log` and simulated `/fail` HTTPS POSTs (both HTTP 200); operator saw both events and confirmed failure email. Monitor reported paused afterward.
- [ ] Verify **actual backup success-path notification** and independent expected-object monitoring; manual transport/failure tests and the existence of a scheduled check do not prove successful unattended backups.
- [x] Immediately before this handoff, service inactive, timer disabled, production `/healthz` HTTP 200 and **7.2 GB free** were verified; these are dated checks. **Recheck space/health/active state before any real dump**, allowing both plaintext and encrypted temporary archive space.
- [ ] **Separate explicit approval still required** for first controlled production PostgreSQL 17 `pg_dump`, dual-age encryption and real B2 upload (possibly daily/weekly/monthly object classes according to UTC date). Then verify object-specific SHA-256, size, retention, and cleanup under least privilege; never place unencrypted dumps in shared locations.
- [ ] Independently retrieve **that actual encrypted production database backup**, validate cryptographic checksum and decryption off-host, and restore into disposable PostgreSQL 17 with schema/data/integrity checks. Never restore over live production.
- [ ] Separate explicit approval before **enabling the timer**. Hold release and [draft PR #1983](https://github.com/tonykslee/ClashCookies/pull/1983) until all recovery, migration-failure, staging/waiver and deployment gates are resolved.

**Installed does not mean active:** `systemctl start clashcookies-backup.service` would initiate a real production dump/encrypt/upload and must not be used as a routine diagnostic. `systemctl enable --now clashcookies-backup.timer` is likewise forbidden before authorization.

### Provider/Windows setup lessons

- The initial bucket-console 14-day default appeared as **Compliance**, not Governance. Always inspect actual default mode with the S3 API, and explicitly set/verify **Governance** before relying on the bucket. Object Lock itself remains enabled.
- On the tested Windows B2 CLI **v5.0.2**, `bucket update --lifecycle-rules` failed in its local JSON parser (`GenericAlias` / `__pydantic_config__`) before the update. The operator instead applied the repo's exact native B2 lifecycle JSON using the B2 Native API with an `ifRevisionIs` precondition, then verified the rules through `b2 bucket get`. Do not treat a failed CLI invocation as an applied lifecycle update.
- Time-limited bootstrap keys may expire during setup. Minimize their lifetime and privileges, verify capabilities instead of assuming them, revoke them after setup, and remove temporary plaintext AWS credential profiles. Never paste secrets or private age identities into tickets, chat, logs, or Git.

## Manual VM setup

This section is an operator runbook. The 2026-11-14 operator subsequently executed the approved preparation steps and installed the unit files **inactive/disabled**; the repository itself did not activate the backup. For current results, use the readiness roadmap and operator continuation rather than repeating these installation steps.

**Verified host alignment (2026-11-14):** The service template selects `/opt/clashcookies-node24/bin/node` (Node 24.22.3), not the absent `/usr/bin/node`. The PostgreSQL service example uses `sslmode=disable` only for the verified `127.0.0.1` Docker-published connection (server SSL is off), and the B2 example sets the matching `us-west-004` endpoint/signing region. PR #1989 merged these reviewed changes. The operator built the isolated runner and installed the units **inactive/disabled**, but did not run a database backup or off-site restore. Never use the active production checkout as the backup runner.

1. Install PostgreSQL 17 client tools, `age`, Node.js compatible with the application, and the AWS CLI on the host or approved backup runner.
2. Create a non-login `clashcookies-backup` OS account with no sudo access.
3. Create `/etc/clashcookies` with root ownership and mode `0755`. Install `backup.env` as root-owned mode `0600`; systemd reads this file before dropping to the service account. Install `pg_service.conf` as root-owned mode `0644` because it contains no secret. Install `.pgpass` owned by `clashcookies-backup:clashcookies-backup` with mode `0600`, so the service can read it without relaxing password-file permissions:

   ```sh
   sudo install -d -o root -g root -m 0755 /etc/clashcookies
   sudo install -o root -g root -m 0600 backup.env /etc/clashcookies/backup.env
   sudo install -o root -g root -m 0644 pg_service.conf /etc/clashcookies/pg_service.conf
   sudo install -o clashcookies-backup -g clashcookies-backup -m 0600 .pgpass /etc/clashcookies/.pgpass
   stat -c '%U %G %a %n' /etc/clashcookies /etc/clashcookies/backup.env /etc/clashcookies/pg_service.conf /etc/clashcookies/.pgpass
   ```

4. Set `BACKUP_PG_DUMP_PATH` to the installed PostgreSQL 17 binary, normally `/usr/lib/postgresql/17/bin/pg_dump`. Verify it before activation:

   ```sh
   /usr/lib/postgresql/17/bin/pg_dump --version
   ```

   The service repeats this check and refuses to run unless the reported major version is exactly 17.
5. Use a dedicated PostgreSQL role with `CONNECT`, schema usage, and `SELECT` on tables/sequences only. Do not reuse the application role. Configure default privileges for future tables/sequences through a separately approved database operation.
6. Create `/var/lib/clashcookies-backup`, owned by `clashcookies-backup`, with a disk-space alert threshold and enough room for at least two current dumps. Create a dedicated `clashcookies-backup-read` group and add only the verified deploy account `tilo` to it. Create `/var/lib/clashcookies-backup-receipts` owned by `clashcookies-backup:clashcookies-backup-read` with mode `2750`. The backup service account writes the receipt as mode `0640`; the deploy account can traverse and read this fixed non-secret receipt but cannot write or replace it. Do not put the receipt in the dump staging directory.

   ```sh
   sudo groupadd --system clashcookies-backup-read
   sudo usermod -a -G clashcookies-backup-read tilo
   sudo install -d -o clashcookies-backup -g clashcookies-backup-read -m 2750 /var/lib/clashcookies-backup-receipts
   stat -c '%U %G %a %n' /var/lib/clashcookies-backup-receipts
   ```

   Confirm the deploy account can read the receipt after opening a new SSH session and cannot create or replace files in this directory. The receipt may initially be absent; the launcher permits only this exact missing-file baseline and still requires the post-start receipt and protected B2 match. Do not seed a fake receipt or add this group to the backup service's writable staging directory.

   **Pre-rollout acceptance:** use a disposable Linux host with a real systemd manager and the reviewed oneshot unit. Verify a successful start atomically replaces the receipt only after B2 object verification, the recorded `INVOCATION_ID` matches the service environment when set, the deploy account can read but cannot write the receipt, and a failed or interrupted run leaves the prior receipt unchanged. Validate the exact installed sudoers entry with `visudo -cf` and `sudo -l -U tilo`. Cloud fixture tests do not establish service sandbox, group, sudo, or real manager behavior; do not use the production receiver for this acceptance test.
7. Build the repository so `dist/scripts/backup.js` and `dist/backup/BackupService.js` exist. Record their SHA-256 digests in the protected root-owned `0600` environment file as `BACKUP_RUNNER_SHA256` and `BACKUP_SERVICE_SHA256`; do not derive either value from a Git checkout marker.
8. Install the systemd unit and timer from this directory, but leave the timer disabled until the configuration, B2 capabilities, Object Lock metadata, key custody, exact receiver-configured lock identity, and systemd compatibility validation are reviewed. Do not change the lock file or parent permissions.
9. Perform one operator-approved test run and verify the object metadata and retention with the read-only recovery key.

The service sends only these notification fields:

```json
{"backup_id":"...","event":"backup_succeeded","object_count":2}
```

Deferred notifications may add one allowlisted `reason` such as `deployment_busy` or `resource_admission`. Failure notifications omit command output, database URLs, credentials, row data, and Discord information. Startup integrity/configuration failures emit no success heartbeat and are therefore detected by the separate freshness-monitoring gate; that independent expected-object monitor remains M7c and is not implemented by this runner.

## Recovery

### Player-link ownership history recovery gate

Keep the application and every worker that can read or act on ownership-dependent data **stopped** throughout database recovery. A physical/storage snapshot preserves the ownership-history relation and database identifiers, so a raw snapshot restore is **not automatically detected**; `resolveVerifiedOwner` can return a stale owner as `KNOWN` until the recovery procedure runs. The current container startup runs `prisma migrate deploy` and then starts the application; it cannot identify this restore case or enforce this gate.

Use this order for both dump restores and physical/storage-snapshot restores:

1. Stop the application and all ownership-dependent workers. Keep them stopped.
2. Restore the database and verify that the intended restored database is the one selected for recovery.
3. Establish the verified backup/snapshot time, including its UTC offset. Do not substitute the restore time or an estimated timestamp.
4. On the restored database, run `SELECT reopen_player_link_ownership_history('<verified backup time with offset>');`.
5. Before starting the application or workers, call the deployed `resolveVerifiedOwner` for an affected player at the verified backup time and confirm it returns `UNKNOWN` with reason `RESTORE_GAP`. Record the observed result. If the procedure call fails, the resolver call fails, or the result differs, leave the application and workers stopped and resolve the recovery failure.
6. Start the application and workers only after the procedure and ownership-resolution check both succeed.

This sequence is currently an operator-enforced gate. No startup guard or automated restore detector enforces it, so production rollout remains blocked until the recovery order can be carried out and verified for the applicable restore. Do not infer that a clean startup or successful migration deploy means ownership history was reopened.

1. Retrieve the read-only B2 recovery key and the off-host age private identity.
2. List objects and inspect Object Lock retention before selecting a backup.
3. Download a selected `.dump.age` object and its recorded checksum metadata to an isolated recovery host.
4. Compute SHA-256 over the encrypted file and compare it with the immutable object metadata.
5. Decrypt to a temporary file using the age identity. Never decrypt into the production database host unless separately approved.
6. Inspect the archive with PostgreSQL 17 `pg_restore --list`.
7. Create a new disposable PostgreSQL 17 database using UTF-8 and a `C` locale.
8. Restore with `pg_restore --exit-on-error --no-owner --no-privileges`.
9. Validate table and migration counts, representative aggregates, primary/foreign keys, indexes, extensions, triggers, functions, Prisma `SELECT 1`, and application `/healthz` if an isolated application is started.
10. Keep the live database untouched until every validation passes.

An isolated application test must not receive the production `.env`, Discord token, production guild IDs, or production database credentials. Run database-only validation by default. If an application is required, use mirror/test mode, disable all schedulers and pollers, deny Discord API egress at the network boundary, and verify no Discord messages are attempted.

## Tests

The Vitest suite mocks the dump, age, B2 upload, B2 retention, failure, interrupted-upload, retry, checksum, and temporary-cleanup paths. It does not contact production, Backblaze, Discord, or a live PostgreSQL server.
