# M7e operator packet — backup installation and activation

Prepared locally from verified `dev` revision
`171ab3fecdb16e86b7f8430ddefcf6029c582eda`. This packet is local-only: it
contains no credentials, contacts no VM or provider, and leaves the timer
disabled.

## Pre-install readiness

| Check | State before a fresh preflight | Evidence boundary |
| --- | --- | --- |
| M7b/M7c repository acceptance | PASS | Retained #2151 checkpoints at the verified `dev` revision. |
| M7d recovery custody | PASS, owner-reported | Retained owner evidence; secret values are not copied here. |
| Receiver deployment lock identity | PASS, retained evidence | `/home/tilo/apps/clashcookies-prod-deploy.lock.flock`, regular empty file, `tilo:tilo`, `0600`; parent `/home/tilo/apps`, `tilo:tilo`, `0775`; backup user denied access. Retained canonical deployment evidence says the shared lock covers preparation and activation. |
| Current VM readiness | UNKNOWN/BLOCKED until collected | No current VM probe is executed by this packet. |
| M7b admission | BLOCKED until fresh probe | Exact thresholds: `MemAvailable >= 350958388` bytes, free swap `>= 67108864` bytes, PSI some `avg10 <= 1`, PSI full `avg10 <= 0.1`, staging free disk `>= 1073741824` bytes, free staging inodes `>= 10000`. These are separate from `MemoryMax=256M` and `MemorySwapMax=64M`. |
| OpenFile runtime handoff | UNKNOWN | Static unit verification is not runtime proof; the disposable credential-free probe below is a post-install gate. |
| Independent M7c freshness monitoring | UNKNOWN | Configuration, delivery, and independent B2 freshness are separate; no live monitor activation is assumed. |

The retained #2151 checkpoint attributes the successful backup peak to the
backup itself: `234.7 MiB` RAM and `2.6 MiB` swap, captured at
`2026-12-04T18:26:04.069Z`, with off-host restore PASS. Preserve all three
existing unidentified staging entries; do not read, follow, classify by
contents, rename, or remove them.

## Windows CMD: build the exact reviewed package

Run locally from `C:\Projects\ClashCookies>` with Node 24 and the approved
repository access. The archive has no `.git` directory, so the immutable
revision is recorded from `REV`; no checkout identity is inferred after
extraction. Every command fails immediately, and the package is constructed
from an empty, unique directory. `node_modules` is never copied or transferred.

```cmd
set "REV=171ab3fecdb16e86b7f8430ddefcf6029c582eda"
for /f "delims=" %%D in ('powershell -NoProfile -Command "Join-Path $env:TEMP ('clashcookies-m7e-' + [guid]::NewGuid().ToString('N'))"') do set "PKG=%%D"
if not defined PKG exit /b 1
if exist "%PKG%" exit /b 1
mkdir "%PKG%" || exit /b 1
git fetch --no-tags origin "%REV%" || exit /b 1
git cat-file -e "%REV%" || exit /b 1
git cat-file -t "%REV%" | findstr /x /c:"commit" >nul || exit /b 1
mkdir "%PKG%\source" || exit /b 1
git archive --format=tar --output="%PKG%\source.tar" "%REV%" || exit /b 1
tar -xf "%PKG%\source.tar" -C "%PKG%\source" || exit /b 1
cd /d "%PKG%\source" || exit /b 1
node --version | findstr /r /c:"^v24\." >nul || exit /b 1
corepack yarn install --frozen-lockfile --ignore-scripts || exit /b 1
corepack yarn build || exit /b 1
node --check dist\scripts\backup.js || exit /b 1
node --check dist\backup\BackupService.js || exit /b 1
if not exist ops\backup\systemd\clashcookies-backup.service exit /b 1
if not exist ops\backup\systemd\clashcookies-backup.timer exit /b 1
mkdir package\dist\scripts package\dist\backup package\systemd || exit /b 1
copy /y dist\scripts\backup.js package\dist\scripts\backup.js >nul || exit /b 1
copy /y dist\backup\BackupService.js package\dist\backup\BackupService.js >nul || exit /b 1
copy /y ops\backup\systemd\clashcookies-backup.service package\systemd\clashcookies-backup.service >nul || exit /b 1
copy /y ops\backup\systemd\clashcookies-backup.timer package\systemd\clashcookies-backup.timer >nul || exit /b 1
node -e "const fs=require('fs'),crypto=require('crypto');const h=p=>crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');const out=['source_revision='+process.env.REV,'node_version='+process.version,'backup_runner_sha256='+h('package/dist/scripts/backup.js'),'backup_service_sha256='+h('package/dist/backup/BackupService.js'),'service_unit_sha256='+h('package/systemd/clashcookies-backup.service'),'timer_unit_sha256='+h('package/systemd/clashcookies-backup.timer')].join('\n')+'\n';fs.writeFileSync('package/m7e-provenance.txt',out,{encoding:'utf8',flag:'wx'});" || exit /b 1
findstr /r /c:"^source_revision=%REV%$" package\m7e-provenance.txt >nul || exit /b 1
findstr /r /c:"^backup_runner_sha256=[0-9a-f][0-9a-f]*$" package\m7e-provenance.txt >nul || exit /b 1
findstr /r /c:"^backup_service_sha256=[0-9a-f][0-9a-f]*$" package\m7e-provenance.txt >nul || exit /b 1
if exist package\node_modules exit /b 1
dir /b /s package\node_modules >nul 2>&1 && exit /b 1
certutil -hashfile package\dist\scripts\backup.js SHA256 || exit /b 1
certutil -hashfile package\dist\backup\BackupService.js SHA256 || exit /b 1
type package\m7e-provenance.txt
```

Transfer only `package\dist\scripts\backup.js`,
`package\dist\backup\BackupService.js`, the two reviewed unit files, and
`package\m7e-provenance.txt`. Do not transfer Windows `node_modules`, the
source checkout, or replace unrelated runner files.

## Read-only preflight command

The collector emits only `M7e check=` and `M7e summary=` records. It uses the
retained lock identity above, exact M7b measurements, bounded regular-file
reads, canonical runtime evidence, and sanitized staging metadata. It does not
open or acquire a lock, start a unit, enable a timer, run a backup, or print
configuration, journal, process, or credential contents.

```cmd
set "TARGET=<approved-ssh-target>"
set "OUT=m7e-readiness-171ab3f.txt"
ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes "%TARGET%" "bash -s --" < ops\backup\production-readiness-preflight.sh > "%OUT%" || exit /b 1
findstr /r /c:"^M7e check=" /c:"^M7e summary=" "%OUT%" || exit /b 1
```

Interpretations are strict: failed or unavailable probes are `UNKNOWN` or
`BLOCKED`; empty output is never PASS. Runtime candidate observation is not
canonical singleton proof, HTTP 200 is not health identity binding, and a
checkout SHA or source keyword is not deployed-runtime or lock coordination
proof.

## Installation, prepared but not authorized here

Use the exact package files only. Before replacement, verify the existing
owner-preserved rollback directory is a regular-directory path and record its
metadata; do not guess a new rollback path. The following is a prepared
Windows CMD-compatible sequence and must not be run from this packet:

```cmd
set "TARGET=<approved-ssh-target>"
set "ROLLBACK_DIR=<already-verified-existing-rollback-directory>"
ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes "%TARGET%" "sudo -n install -d -m 0700 /tmp/clashcookies-m7e-package && sudo -n sh -c 'test -z \"$(find -P /tmp/clashcookies-m7e-package -mindepth 1 -maxdepth 1 -print -quit)\"'" || exit /b 1
scp -T package\dist\scripts\backup.js package\dist\backup\BackupService.js package\systemd\clashcookies-backup.service package\systemd\clashcookies-backup.timer package\m7e-provenance.txt "%TARGET%:/tmp/clashcookies-m7e-package/" || exit /b 1
ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes "%TARGET%" "sudo -n test -d '%ROLLBACK_DIR' && sudo -n test ! -L '%ROLLBACK_DIR' && sudo -n test -f /tmp/clashcookies-m7e-package/backup.js && sudo -n test -f /tmp/clashcookies-m7e-package/BackupService.js && sudo -n test -f /tmp/clashcookies-m7e-package/clashcookies-backup.service && sudo -n test -f /tmp/clashcookies-m7e-package/clashcookies-backup.timer && sudo -n test -f /tmp/clashcookies-m7e-package/m7e-provenance.txt" || exit /b 1
ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes "%TARGET%" "sudo -n install -o root -g root -m 0644 /tmp/clashcookies-m7e-package/backup.js /opt/clashcookies/dist/scripts/backup.js && sudo -n install -o root -g root -m 0644 /tmp/clashcookies-m7e-package/BackupService.js /opt/clashcookies/dist/backup/BackupService.js && sudo -n install -o root -g root -m 0644 /tmp/clashcookies-m7e-package/m7e-provenance.txt /opt/clashcookies/dist/.clashcookies-backup-provenance && sudo -n install -o root -g root -m 0644 /tmp/clashcookies-m7e-package/clashcookies-backup.service /etc/systemd/system/clashcookies-backup.service && sudo -n install -o root -g root -m 0644 /tmp/clashcookies-m7e-package/clashcookies-backup.timer /etc/systemd/system/clashcookies-backup.timer && sudo -n systemctl daemon-reload && sudo -n systemctl is-enabled clashcookies-backup.timer 2>/dev/null | findstr /r /c:"^disabled$" >nul" || exit /b 1
```

The installation must preserve `/etc/clashcookies/backup.env` root-owned
`0600`, `pg_service.conf` root-owned `0644`, `.pgpass` owned by
`clashcookies-backup` mode `0600`, the private deployment lock and all
unrelated runner files. Do not enable or start the timer. Post-install
acceptance begins only after exact installed hashes/provenance, effective
properties, and the runtime descriptor probe pass.

## Post-install OpenFile/flock acceptance gate

Run only with separate approval, using no database/B2 environment. This uses a
transient helper and the existing private lock; it does not run the backup.
The probe must verify descriptor name, exact path, owner/mode/link metadata,
and lifetime, then test shared/exclusive contention with disposable holder
processes. Missing or ambiguous handoff is `BLOCKED`. Do not create a lock
file or use `clashcookies-backup.service` for this probe.

```cmd
ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes "%TARGET%" "sudo -n systemd-run --quiet --wait --pipe --collect -p User=clashcookies-backup -p Group=clashcookies-backup -p ProtectHome=true -p NoNewPrivileges=true -p 'OpenFile=/home/tilo/apps/clashcookies-prod-deploy.lock.flock:fb027-deploy-lock:read-only' --property=Environment=LC_ALL=C /bin/sh -c 'set -eu; test \"\${LISTEN_FDS:-0}\" = 1; test \"\${LISTEN_FDNAMES:-}\" = fb027-deploy-lock; test \"\$(readlink /proc/self/fd/3)\" = /home/tilo/apps/clashcookies-prod-deploy.lock.flock; /usr/bin/flock -n -s 3 true; sleep 2'" || exit /b 1
```

For contention, use the canonical deployment verifier’s disposable holder
procedure and retained owner-local evidence; do not rerun a terminal verifier
that acquires production locks. Confirm an exclusive disposable holder makes
the shared probe defer, and a shared probe makes an exclusive test defer; then
confirm both processes exit and no lock state or file was created. This is an
installation acceptance result, not pre-install readiness.

## Controlled run and verification, prepared only

After post-install acceptance, a fresh resource PASS, no active deployment,
no unresolved owned residual artifact, and explicit approval for exactly one
production run, use one bounded service invocation. The service’s finite
`TimeoutStartSec=15min`, `TimeoutStopSec=90s`, `MemoryMax=256M` and
`MemorySwapMax=64M` remain separate from the M7b admission gate.

```cmd
ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes "%TARGET%" "sudo -n systemctl start clashcookies-backup.service && sudo -n systemctl show clashcookies-backup.service --no-pager --property=Result,ExecMainStatus,ActiveState,SubState,MemoryPeak,MemorySwapPeak,TimeoutStartUSec,TimeoutStopUSec" || exit /b 1
```

Retain only sanitized evidence: service result/status, allowlisted backup ID,
object count/bytes, fresh host and cgroup peaks, PSI, B2 object keys and
metadata (size, producer SHA-256, completed action, encryption metadata and
Governance retention), cleanup inventory, notification outcome, health
identity, and canonical runtime identity. Verify off-host checksum/decrypt
using the existing owner procedure. A deferred, interrupted, incomplete,
upload-failed, notification-failed, cleanup-uncertain, or unverified run is
not success. Do not retry automatically.

## Rollback and later timer activation

If post-install acceptance or the controlled run fails, leave the timer
disabled, preserve staging and all three unidentified entries, stop before a
retry, and use the already verified rollback directory to restore only the
previous two compiled files, provenance file, and reviewed units. Run
`systemctl daemon-reload`, verify the timer is still disabled/inactive, and
rerun the read-only collector. Do not remove unrelated runner files or
configuration.

Only after controlled-run evidence and independent M7c activation approval:

```cmd
ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes "%TARGET%" "sudo -n systemctl show clashcookies-backup.timer --no-pager --property=LastTriggerUSec,NextElapseUSecRealtime,Persistent,TimersCalendar,RandomizedDelayUSec,ActiveState,UnitFileState && sudo -n systemctl enable --now clashcookies-backup.timer && sudo -n systemctl show clashcookies-backup.timer --no-pager --property=LastTriggerUSec,NextElapseUSecRealtime,Persistent,TimersCalendar,RandomizedDelayUSec,ActiveState,UnitFileState" || exit /b 1
```

Because `Persistent=true` can catch up a missed activation, `enable --now`
is a possible immediate backup. Preserve the first scheduled-run evidence and
M7c success/failure/missed-execution evidence. This packet adds no
infrastructure, dependencies, provider spend, or AI spend and preserves the
`$6/month` droplet and `$20/month` AI budgets.
