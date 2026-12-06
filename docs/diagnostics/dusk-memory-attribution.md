# Dusk memory attribution — #2259 M1

## Scope

This diagnostic records aggregate, non-production application memory evidence at the verified development revision `1c2b2e995cc7511ca8a379d350daa7df8ee8c2d3`. It does not optimize caches, change scheduler cadence or concurrency, cap the heap, flush caches, take heap snapshots, or access production.

The runtime emits one startup baseline and bounded workload-completion records with the `[memory-attribution]` prefix. Workloads covered are the activity-observe cycle, war-event poll cycle, and each FWA feed job. Existing queue status and telemetry/cache owners supply numeric values; no payloads, IDs, cache contents, or Discord objects are logged.

## Measurement contract

- `rss_bytes` is the process resident-set envelope.
- `heap_used_bytes` is live V8 heap usage at the sample point; `heap_total_bytes` is the V8 heap allocation envelope and includes heap used.
- `external_bytes` is Node-managed memory outside the V8 heap. `array_buffers_bytes` is reported separately and can be included in external memory, so these fields must not be added.
- Discord fields are cache cardinalities only: guilds, users, channels, aggregate guild members/roles/channels/threads/presences, and message-cache count.
- Application cache fields are map/set cardinalities only. Queue fields are depths and in-flight count.
- Before/after deltas are workload-correlated observations, not ownership or allocation proofs. A positive delta can include unrelated concurrent work; a negative delta can reflect garbage collection or cache release.
- Concurrent workload counts are aggregate counts. The global peak is retained only in process memory and is not persisted.

Sampling is controlled by `MEMORY_ATTRIBUTION_SAMPLE_EVERY` and defaults to every workload. Increase it for long non-production runs when log volume matters. Sampling does not alter scheduler behavior.

## Reproducible non-production procedure

1. Start from a clean checkout at the intended SHA and record `git rev-parse HEAD`, Node version, runtime mode, and the test/database fixture identity. Use a disposable non-production database and credentials outside the repository.
2. Run the applicable local checks: `npx vitest run tests/memoryAttribution.service.test.ts`, `npx tsc --noEmit`, changed-file ESLint, and `git diff --check`.
3. Start Dusk in development or mirror mode using the existing non-production startup procedure. Do not enable production polling, backup timers, deployment, or external monitoring.
4. Capture at least one startup baseline after Discord readiness, then allow one complete activity-observe cycle and one complete war-event poll cycle. If FWA feed jobs are enabled in the fixture, capture one complete run of each enabled job. Preserve only aggregate log lines matching `[memory-attribution]` and the existing CWL/CoC aggregate records.
5. Repeat the same workload window at least three times if the fixture is stable. Report minimum, median, and maximum RSS; heap used/total; external; array buffers; cache cardinalities; queue depths; and observed concurrent-workload peak by workload. Never sum RSS, heap total, external, or array buffers.
6. Compare steady-state samples after the workload settles with workload-completion samples. A suspected contributor is only a ranked candidate until a controlled before/after measurement isolates it without changing unrelated behavior.

This procedure was not run against production. The repository-local execution available for this slice is the deterministic attribution test; a representative Discord/database workload requires owner-provided non-production runtime access and remains an operational follow-up.

## Current evidence and limitations

Observed operator evidence for the M1 scope reports Dusk working set around 297–299 MiB, Node PSS around 289–291 MiB, PostgreSQL around 142–145 MiB, and available host memory around 197–209 MiB before the separate backup admission requirement of 334.7 MiB. These are host/accounting observations, not measurements from the new application log format, and PSS, RSS, cgroup working set, and host available memory are not additive categories.

No confirmed application leak has been established. The current source review identifies these hypotheses, in rank order for the next measured slice:

1. Todo refresh materialization and overlapping activity/war/feed work; the new workload snapshots and queue/concurrency counts are intended to test this first.
2. Discord.js default cache cardinality, especially guild members and message-related caches; the new aggregate cardinalities show scale but not per-object byte cost.
3. Telemetry rollup and sample-counter map cardinality during long intervals; the exposed counts show retention pressure without estimating object size.
4. CoC backlog and in-flight request overlap; queue counts distinguish backlog from process memory but do not attribute response payloads.
5. FWA opponent-cache retention. The service now exposes its numeric cache/in-flight cardinality for isolated tests and future runtime wiring; the current runtime does not instantiate `FwaStatsService`, so no live application count is claimed for it.
6. Backup checksum buffering remains a separate #2151/#2259 M3 concern. This M1 change does not alter `BackupService` or execute a backup.

The measurements cannot distinguish retained versus transient allocations, identify an individual object, attribute PostgreSQL memory to Dusk, prove a leak, or establish backup coexistence. Those require repeated comparable workload evidence and separately authorized operational checks.

