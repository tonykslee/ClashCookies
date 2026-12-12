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
| `ingest_stale` | App healthy, store up, but the newest Dusk record (forwarder self-events excluded) is older than 300 s or absent for 1 h. | Forwarder, Docker source, redeploy gap. |
| `ingest_loss_reported` | The forwarder reported a nonzero loss counter in the last 15 min. **A forwarder replacement re-reports the old process's cumulative counters once**, so expect one bounded incident after an approved forwarder rollout. | Compare Docker and VictoriaLogs coverage. |
| `store_rejected_rows` | VictoriaLogs dropped rows or `/insert/jsonline` errors increased since the previous run (baseline is set on the first run and after a store restart). | VictoriaLogs metrics. |
| `disk_low` / `disk_critical` | Free space on `/` below 10 GiB / 4 GiB. VictoriaLogs stops ingesting below its own 2 GiB floor. | Docker/images/backups growth. |
| `disk_unreadable` | Free space could not be read. | Unit sandbox. |

A code must appear in **two consecutive runs** before it opens an incident (a redeploy or
restart shorter than one interval does not page). Recovery is reported on the first clean run.

## Notifications

The existing backup alerting is Healthchecks.io, with URLs in the root-owned backup environment
file. That file also holds backup secrets and the backup's check semantics are "backup
succeeded/failed", so the watchdog **does not read it and does not share that check**. It uses the
same provider and mechanism with a **separate, new check** whose URL lives only in
`/etc/clashcookies/observability-watchdog.env` (root, mode 0600; template `watchdog.env.example`).
No new service or spend (the check count stays within the provider's free tier; verify on the
account before relying on it).

- Healthy run: `POST <url>` heartbeat. Configure the check with a 5-minute period and ~10-minute
  grace. **A missing heartbeat is the only way a host-wide outage, a stopped timer or a dead
  host is detected**, because an on-host watchdog cannot report its own death.
- New or changed incident: `POST <url>/fail` with reason codes only (no URLs, tokens or log text).
  A persistent unchanged incident is not repeated except as a reminder every 12 h.
- Recovery: one `POST <url>` with `recovered; previous=<codes>`.
- A failed delivery keeps the incident unnotified, is retried every run, and makes the unit exit
  1 (visible in `systemctl --failed`) with `reason=notify_*` and a failure count in the journal.
  With no URL configured an incident also exits 1 (journal only); a healthy run exits 0.
- The URL must be `https` (loopback `http` is allowed for tests). It is never logged.

## Install (administrator, from an exact reviewed checkout or archive)

```bash
sudo bash ops/observability/watchdog/install.sh --preflight
sudo bash ops/observability/watchdog/install.sh --apply --script-sha256=<sha printed by preflight>
# create /etc/clashcookies/observability-watchdog.env from watchdog.env.example (root, 0600)
sudo systemctl start clashcookies-observability-watchdog.service   # one manual run
journalctl -u clashcookies-observability-watchdog -n 5 --no-pager  # expect status=ok
sudo bash ops/observability/watchdog/install.sh --apply --enable-timer   # or: systemctl enable --now …timer
```

`--apply` installs a checksum-verified release under `/opt/clashcookies-observability-watchdog/releases/<sha12>`,
repoints `current`, backs up any prior unit files and `current`, reloads systemd and leaves the
timer **disabled** unless `--enable-timer` is given. It never creates, reads or overwrites the env file.

## Rollback and removal

```bash
sudo bash ops/observability/watchdog/install.sh --rollback   # restores the previous units and release; timer left disabled
sudo bash ops/observability/watchdog/install.sh --remove     # removes units and releases; keeps env file and state
```

Neither touches Dusk, VictoriaLogs, Grafana or the forwarder.

## Failure-path tests

`tests/observabilityWatchdog.test.ts` covers healthy/unconfigured, heartbeat, two-run confirmation,
deduplication, reminder, recovery, app-down vs ingestion-stale vs store-down vs query-failure,
loss events and store counters, disk thresholds, notification outage with retry, missing or
insecure URL, secret non-disclosure, state-directory failure, and the installer's apply, checksum
mismatch, enable-on-request, rollback (first install and upgrade) and remove paths.

## Limits

- Host-wide outage, power loss or network loss are detectable only through the missing heartbeat.
- It detects VictoriaLogs and forwarder-side loss indicators, not exact coverage. Docker-versus-store
  coverage and boundary comparisons stay a separate acceptance activity under #2290.
- `tilo` cannot read the forwarder journal; failure reasons for `forwarder_inactive` need an administrator.
- Thresholds are defaults; override in the env file.

## Backup coexistence evidence (record after each scheduled run)

A post-run snapshot is not peak-memory evidence. Capture, read-only, across the backup window:
`/proc/meminfo` `MemAvailable` every 5 s, container memory every 30 s, and the unit's
`Result`, `ExecMainStartTimestamp`, `ExecMainExitTimestamp`; then confirm Dusk health,
forwarder continuity and `source_gap`/`ingest_loss` events during the window. Record results in #2290.
