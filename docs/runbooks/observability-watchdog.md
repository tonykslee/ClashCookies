# Observability watchdog runbook (#2290)

A systemd timer runs `ops/observability/scripts/health-watchdog.js` every five minutes. It is
independent of Dusk, Grafana and the log pipeline's own reporting: it reads only loopback
endpoints and systemd unit state, runs as a transient unprivileged identity with no Docker
access, 64 MiB and a 60 s runtime cap, and **never restarts, repairs or replays anything**.
It is **not active until an administrator installs and enables it**; nothing here changes
Dusk, VictoriaLogs, Grafana, the forwarder, backups, DNS or public exposure.

## What it checks and what a code means

| Code | Meaning | First look |
|---|---|---|
| `app_down` | Dusk `/healthz` (127.0.0.1:8085) not 200. **An application incident, not an ingestion fault.** Freshness is not judged while the app is down. | Dusk deploy/runtime. |
| `forwarder_inactive`, `forwarder_state_unreadable` | `victorialogs-ingest.service` is not `active`. | `systemctl status victorialogs-ingest` (admin: journal). |
| `store_unavailable` | VictoriaLogs `/health` unreachable or not 200. | `docker ps`, container health. |
| `store_query_failed` | Store healthy but a query or metrics read failed or returned an unexpected shape. | VictoriaLogs query limits/logs. |
| `store_metrics_unavailable` | An expected counter series is missing from `/metrics` (never read as healthy; the baseline is kept). | VictoriaLogs version/flags. |
| `ingest_stale` | App healthy, store up, but the newest Dusk record (forwarder self-events excluded) is older than 300 s or absent for 1 h. | Forwarder, Docker source, redeploy gap. |
| `ingest_loss_reported` | **Loss evidence.** The forwarder reported a nonzero loss counter since the previous successful check. A forwarder replacement re-reports the old process's cumulative counters once. | Compare Docker and VictoriaLogs coverage. |
| `store_rejected_rows` | **Loss evidence.** `vl_rows_dropped_total` (all reasons) or `vl_http_errors_total{path="/insert/jsonline"}` increased since the previous run. Baseline is set on the first run and after a counter reset (store restart). | VictoriaLogs metrics. |
| `disk_low` / `disk_critical` | Free space on `/` below 10 GiB / 4 GiB. VictoriaLogs stops ingesting below its own 2 GiB floor. | Docker/images/backups growth. |
| `disk_unreadable` | Free space could not be read. | Unit sandbox. |

**Availability codes** must appear in two consecutive runs before they open an incident (a
restart or deploy shorter than one interval does not page).

**Loss evidence** is discrete (a counter increment or a forwarder loss event), so it opens an
incident **immediately** and is **latched**: it stays open for `WATCHDOG_LOSS_HOLD_SECONDS`
(default 1 h) after the last sighting, even though the counter does not move again. The loss
query covers everything since the last *successful* check (plus 30 s), so a delayed run, a stopped
timer or a failed query cannot let an event fall between two windows. Metric counters keep their
baseline across failed reads.

An incident that has not been reported **stays open until it is** (a clean probe does not drop it).

Verified against VictoriaLogs v1.55.0 on OVH (read-only, 2026-12-12): `/metrics` exposes
`vl_rows_dropped_total{reason=...}` and `vl_http_errors_total{path="/insert/jsonline"}`; the
count query returns `{"n":"0"}` for an empty window; the freshness query returns **HTTP 200 with an
empty body** when no rows match (read as "no records", not as a failure).

## Notifications (Healthchecks.io semantics)

The existing backup alerting is Healthchecks.io, with URLs in the root-owned backup environment
file. That file also holds backup credentials and the backup check means "backup succeeded or
failed", so the watchdog **does not read it and does not share that check**. It uses the same
provider with a **separate new check** and its own secret file,
`/etc/clashcookies/observability-watchdog.env` (root, mode 0600; template `watchdog.env.example`).
The owner creates the check and keeps the URL; it must stay within the provider's free tier.

Healthchecks.io notifies on **down and up transitions only**. Repeated `/fail` pings while a check
is already down do **not** send another notification, and this watchdog does not pretend
otherwise:

- Healthy: `POST <url>` heartbeat each run (configure period 5 min, grace ~10 min). A missing
  heartbeat is the only way a host-wide outage, power or network loss or a stopped timer is
  detected, because an on-host watchdog cannot report its own death.
- Incident opens: one `POST <url>/fail` (the down notification). If a different code set appears
  later, one further `/fail` is sent as an **informational update to the check's log, not a new
  page**.
- While the incident persists: nothing is sent. There is no 12 h reminder from the watchdog. If the
  owner wants periodic reminders for a long-lived down state, use the provider's own reminder
  setting where the account offers it (verify in the account; no service is added here).
- Recovery: one success ping `POST <url>` (the up notification). The watchdog never sends a success
  ping to force another down transition.
- A failed delivery of the opening failure or the recovery keeps it pending, is retried every run,
  and makes the unit exit 1 with `reason=notify_*` and a failure count in the journal. Informational
  updates are best effort. With no URL configured an incident exits 1 (journal only), clears locally
  once clean, and a healthy run exits 0.
- The URL must be `https` (loopback `http` only in tests) and is never logged.

## Install (administrator, from a root-owned staging directory)

1. **Stage from the reviewed revision.** Create a root-owned directory such as
   `/opt/clashcookies-staging-watchdog-<sha8>` (mode 0755 or tighter, not writable by anyone else,
   with root-owned parents) and populate it with `git archive <reviewed-sha> ops/observability`.
   The installer refuses a staging path, or any parent, that is not root-owned or is group/other
   writable, and refuses symlinks. Do not run it from an operator-writable checkout.
2. **Pin every file from the reviewed revision, on a trusted workstation.** These digests must
   not be derived from the staged copy:

   ```bash
   for f in ops/observability/watchdog/install.sh ops/observability/scripts/health-watchdog.js \
            ops/observability/watchdog/clashcookies-observability-watchdog.service \
            ops/observability/watchdog/clashcookies-observability-watchdog.timer; do
     printf '%s  %s\n' "$(git show <reviewed-sha>:$f | sha256sum | cut -d' ' -f1)" "$f"
   done
   ```
3. **On the host as root**, verify `install.sh` against its pinned digest (`sha256sum`), then:

   ```bash
   sudo bash <staging>/ops/observability/watchdog/install.sh --preflight
   sudo bash <staging>/ops/observability/watchdog/install.sh --apply \
     --sha256-script=<hex> --sha256-service=<hex> --sha256-timer=<hex>
   ```

   `--apply` requires all three pinned digests, copies the files into a root-only work directory,
   verifies the **copies** against the pinned digests, installs a release under
   `/opt/clashcookies-observability-watchdog/releases/<sha12>`, repoints `current` atomically, backs
   up the previous units, release link and **timer enabled/active state** into a uniquely named
   checkpoint, reloads systemd and runs `systemd-analyze verify` on the installed units (a failure
   exits 2 and tells you to `--rollback`). It **does not change the timer's state** and never
   creates, reads or overwrites the env file. Running it again with identical content is a no-op
   (`ALREADY INSTALLED`) and **does not replace the rollback checkpoint**.
4. **Verify the actual sandbox before enabling.** Create the env file (owner custody), then:

   ```bash
   sudo systemctl start clashcookies-observability-watchdog.service
   journalctl -u clashcookies-observability-watchdog -n 5 --no-pager   # expect status=ok
   systemd-analyze security clashcookies-observability-watchdog.service --no-pager | tail -3
   ```
5. **Enable explicitly** (this is the only step that activates it):
   `sudo systemctl enable --now clashcookies-observability-watchdog.timer`. Do not re-run `--apply` to
   enable it.

## Service account

The unit runs as the static system account `clashcookies-watchdog`, **not** `DynamicUser=yes`: on the
production host a dynamic identity could not query unit state over the system bus (the first manual
run reported `forwarder_state_unreadable`; the bisect isolated `DynamicUser`). `install.sh --apply`:

- creates the account if absent (`useradd --system --user-group --no-create-home --home-dir /nonexistent
  --shell /usr/sbin/nologin`): no login, no home, its own group only, never in `docker`, `sudo` or `adm`;
- **validates** an existing account and refuses to use it unless it is a non-root system account (uid < 1000)
  with a nologin/false shell, primary group of the same name and gid, no other group members and no
  supplementary groups; it also refuses a same-named group that has no account;
- migrates state left by a DynamicUser install (`/var/lib/clashcookies-observability-watchdog` was a link
  into `/var/lib/private`) back to a real directory owned by the account, mode 0700, only while the
  service is not running; `--rollback` restores the link layout and root ownership for the older unit;
  the rollback checkpoint is published **before** the account or state is touched, so a failure partway
  (for example a failed `chown` after the move) leaves a selectable checkpoint: run `--rollback` to restore
  the original layout, or fix the cause and re-run `--apply`;
- never deletes the account (`--remove` and `--rollback` keep it; remove it manually with `userdel` if wanted).

The unit also no longer sets `RuntimeMaxSec=` (it is ineffective for `Type=oneshot`);
`TimeoutStartSec=45s` bounds a run. A failing probe now records a short sanitized reason in the journal
(`detail.forwarderError`, `storeError`, `appError`: error code, exit status, first 200 characters of stderr with
URLs and control characters removed).

## Rollback and removal

```bash
sudo bash <staging>/ops/observability/watchdog/install.sh --rollback   # restores the previous units, release link and timer state
sudo bash <staging>/ops/observability/watchdog/install.sh --remove     # removes units and releases; keeps env file and state
```

`--rollback` first stops and disables the timer (if that fails it exits 2 **before restoring
anything**), restores and digest-verifies each unit (or removes it if it did not exist before),
restores the release link, reloads systemd, and then **restores the timer to its recorded
enabled/active state** (a timer that was enabled and active is enabled and started again; one that
was disabled stays disabled) and verifies it. Any failed step exits 2 with `rollback incomplete` and
never prints `ROLLBACK OK`. The checkpoint is consumed on success, so a second rollback fails
rather than flipping state. `--remove` exits 2 if the timer cannot be stopped. Neither touches
Dusk, VictoriaLogs, Grafana or the forwarder.

## Tests

`tests/observabilityWatchdog.test.ts` covers: healthy/unconfigured and heartbeat; two-run
confirmation; deduplication, informational update and recovery without repeated or fake pings;
single-increment loss and latch; undelivered failure and recovery preserved through clean probes;
loss window continuity across missed runs; metrics read failures, missing series and counter
reset; app-down versus stale versus store-down versus query failure; disk thresholds; notification
outage and retry; missing or insecure URL; secret non-disclosure; and the installer's untrusted
staging, pinned digests and tamper rejection, no timer change, idempotent re-apply, upgrade and
rollback with enabled/active timer restoration, rollback and remove failure paths,
same-second checkpoints and failed verification. The untrusted-staging test runs on Linux CI only.

## Limits

- Host-wide outage is detectable only through the missing heartbeat.
- It detects forwarder- and store-side loss indicators, not exact coverage. Docker-versus-store
  coverage, boundary and long-term retention comparisons remain separate #2290 acceptance items.
- `tilo` cannot read the forwarder journal; reasons for `forwarder_inactive` need an administrator.
- A store restart resets its counters; rows rejected immediately before it are not visible.
- Thresholds are defaults; override them in the env file.

## Backup coexistence evidence (record after each scheduled run)

A post-run snapshot is not peak-memory evidence. Capture, read-only, across the backup window:
`/proc/meminfo` `MemAvailable` every 5 s, container memory every 30 s, and the unit's
`Result`, `ExecMainStartTimestamp`, `ExecMainExitTimestamp`; then confirm Dusk health,
forwarder continuity and `source_gap`/`ingest_loss` events during the window. Record results in #2290.
