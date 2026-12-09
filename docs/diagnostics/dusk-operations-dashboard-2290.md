# Dusk Operations dashboard — #2290 next slice

Status: implemented on the dev branch as a reviewed, independently optional
Grafana/VictoriaLogs slice. No production activation, deployment, database
connection, or Dusk restart is included.

## Delivered boundary

- `ops/observability/scripts/stream-docker-logs.js` is a bounded host-side
  forwarder. It follows the existing `clashcookies-app` `json-file` stream,
  retains the complete application message and generic structured fields,
  sends at most 100 records or 256 KiB per request, and never writes a second
  raw-log queue to disk. Failed batches are dropped; the Docker log remains the
  recovery source. This is normalization, not ingestion filtering.
- `ops/observability/victorialogs-ingest.service` is an installable systemd
  template. The operator must substitute the existing least-privileged
  `docker logs` identity. The unit is not enabled by this change.
- Grafana is built from the pinned official Grafana image and the exact
  official VictoriaMetrics `victorialogs-datasource` v0.35.0 release. The
  Dockerfile verifies the published tarball SHA-256 before installing it.
- `grafana/dashboards/dusk-operations.json` is provisioned read-only and uses
  only LogsQL against the internal VictoriaLogs datasource. PostgreSQL is not a
  Grafana dependency.

## Logging source audit

- `src/helper/dozzleLogger.ts` owns the application log envelope and is installed
  before runtime startup. All `console.*` output is routed through the same
  source redaction boundary, so the forwarder can preserve the resulting
  operational message without adding a second ingestion filter.
- `src/helper/formatError.ts` is the common exception formatter used by command,
  scheduler, queue, API, and listener error paths. The change retains message,
  code, HTTP status, and safe error-description details, redacts credential
  material, and replaces arbitrary response-body serialization with
  `unstructured_response`.
- The audited command and scheduler records intentionally emit command names,
  Discord/guild/user IDs, clan/player tags, war/sync/correlation IDs, timings,
  queue state, and failure details. No source inspected intentionally logs
  Discord message content or authentication credentials. Explicit private
  payload keys are still redacted as defense-in-depth because exception text
  and third-party errors are not fully schema-controlled.
- A small number of legacy direct `String(error)` paths remain. They are
  covered by the installed console redaction boundary; future cleanup should
  migrate them to `formatError` where the path needs structured error context.
  This slice does not replace the application logging architecture or create a
  massive event allowlist.

Example source input/output and the search patterns for command, user, clan,
player, war, sync, and exception investigation are recorded in
`docs/observability.md`.

## Evidence and state ownership

| Operational question | Current evidence | Authoritative owner / limitation |
| --- | --- | --- |
| Command latency and failures | `TelemetryIngestService` records bounded command, stage, API and user aggregates in PostgreSQL; command lifecycle logs are sampled/failed-path logs. | PostgreSQL telemetry aggregates are authoritative. The Grafana dashboard intentionally does not query them, so it shows complete source-redacted log evidence. |
| API congestion | `CoCRequestQueueService` emits queue depth, in-flight count, penalty, spacing, wait, rate-limit, degraded-delay, and stale-background events; `fetchTelemetry` records API/cache timing. | Queue service owns runtime queue state; persisted API aggregates remain DB-first. The forwarder retains these fields without a per-event allowlist. |
| Scheduler execution | Scheduler start/cycle/failure records plus `BotPollJobStatus` rows (`lastStartedAt`, `lastFinishedAt`, `lastSuccessAt`, `nextDueAt`, error counters). | `BotPollJobStatus` is the status owner. Logs are execution evidence and do not replace status rows. Mirror mode remains disabled for active pollers. |
| Player freshness | Activity observe summaries and player-current refresh summaries are already emitted. `PlayerCurrent.lastSeenAt` and activity source timestamps are the actual data evidence. | `PlayerCurrent` / activity services own player freshness. The dashboard labels log completion as evidence, not as a current-row guarantee. |
| War freshness | War-event polling and FWA feed jobs emit bounded cycle/job records. | `CurrentWar` identity/lifecycle belongs to the war-event poller; ended war evidence belongs to `ClanWarHistory`; FWA feed freshness belongs to `FwaFeedSyncState`. |
| Raid freshness | Existing CoC raid calls and raid-state consumers are present, but no uniform freshness timestamp is emitted for every raid source. | Raid source/state owners remain unchanged. Grafana does not infer raid freshness from scheduler success. |
| Sync freshness | Feed scheduler state includes attempt/success/status/row counts and next eligibility; sync/readiness owners are separate from delivery claims. | `FwaFeedSyncState`, `FwaClanWarsWatchState`, `SyncCycle`, and readiness snapshot owners remain authoritative per the architecture contract. |

## Missing metrics and minimal proposals

The following are gaps, not silently invented dashboard values:

1. Host metrics: CPU, memory/swap, disk bytes/inodes, Docker health/restarts,
   VictoriaLogs ingest lag, and actual log-volume growth are not emitted by the
   application. Add a small host-owned read-only collector only if the owner
   approves its identity, cadence, and budget; do not add Netdata or a second
   metrics stack in this slice.
2. Backup metrics: last successful backup, expected-object freshness, restore
   verification, and recovery-key custody remain owned by the backup readiness
   workflow. Expose a sanitized status artifact or existing monitor output to
   Grafana later; do not make Grafana query backup storage or PostgreSQL.
3. Application freshness: the smallest future addition is one bounded summary
   per existing owner (`feed_type`, `scope`, `status`, `last_success_at`,
   `row_count`, and safe error code) for FWA feeds, player-current observation,
   active war, and raid source. That should be added at owner write boundaries,
   not by a dashboard-side query or a new database table.
4. Ingestion health: the collector currently reports bounded counters and
   failed-batch events to stderr/systemd only. A later optional host metric can
   export accepted/discarded/dropped-busy/last-success age without exporting
   raw log content. No new application instrumentation is required here.

## Dashboard behavior and cost controls

- The default window is six hours; quick ranges are 5 minutes through 7 days.
- Refresh is 5 minutes, bounded by VictoriaLogs retention and query limits.
- VictoriaLogs remains capped at 14 days, 5 GiB cleanup threshold, 256 MiB
  internal memory, two concurrent searches, 5 seconds queueing, and 10 seconds
  query duration. Grafana remains capped at 512 MiB.
- Queries use stream filtering on `app`, bounded event sets, 5-minute range
  intervals, and a 100-line incident view. No unbounded raw-log panel or
  PostgreSQL datasource is provisioned.
- No-data text explicitly distinguishes missing ingestion from a quiet window;
  freshness descriptions distinguish log arrival/completed observation from
  authoritative persisted data freshness.

## Operational acceptance plan

Run only in a disposable dev/evaluation environment after review:

1. Verify `docker compose ... config` and build the Grafana image. Confirm the
   build downloads the official v0.35.0 asset and rejects a deliberate checksum
   mismatch in an isolated copy of the Dockerfile.
2. Start only the existing VictoriaLogs service and optional Grafana profile.
   Confirm Grafana reports the provisioned datasource healthy, the dashboard is
   present after restart, and the dashboard has no PostgreSQL datasource.
3. Feed representative source-redacted records through the collector with a
   mock `docker` executable and a loopback HTTP receiver. Verify bounded
   batches, generic field retention, no raw payload in stderr, and failed-batch
   dropping. Run the source-redaction and forwarding tests.
4. Verify Docker's existing `json-file` driver and rotation configuration are
   unchanged, VictoriaLogs retention/query limits remain configured, and
   stopping Grafana leaves VictoriaLogs and its volume available.
5. Review no-data and stale-data states by selecting an empty window and a
   window older than the last forwarded record. Confirm scheduler panels do not
   claim data freshness.
6. Record exact image/plugin digests, query screenshots or exported panel
   results, resource observations, and rollback evidence. Do not enable a host
   unit, touch production data, deploy, or restart Dusk as part of acceptance.

Rollback for this slice is limited to stopping/removing the optional collector
unit and Grafana/VictoriaLogs evaluation services. Preserve the existing
Docker log driver and named volumes; do not run `down -v`.
