# FB-028B-3e — Frozen-scope migration compatibility rehearsal

**Status:** supported existing-schema deployment path corrected; production remains **NO-GO**. Full historical clean initialization, WarAttacks repair, and historical CWL bootstrap are deferred to #2216 under the FB-028B-3e scope freeze. CI efficiency work remains deferred to #2217.

## Supported path

The production-path contract now requires an authenticated, non-empty existing Prisma history and a verified schema baseline. Empty-database historical replay fails closed with an explicit `#2216` diagnostic. The supported CI rehearsal creates separate disposable databases, builds the historical existing-schema baseline from the recorded pre-delta schema, seeds only the authenticated baseline history, and runs the actual subsequent migration delta through the pinned runtime Docker adapter. A second deployment is required to be a no-op.

The mandatory workflow retains artifact integrity and attestation, SSH delivery, the migration-bearing wrapper, interruption/reconciliation, restart, code-only follow-up, rollback/refusal, backup/recovery, retention/GC, and exact-head verification. The former fresh-chain/WarAttacks/CWL-bootstrap invocation is not a supported-path criterion.

## Historical provenance and CWL compatibility

Raid is restored exactly to the owner-authorized successful bytes:

| Migration | Recorded successful SHA-256 | Restored/authenticated SHA-256 | Result |
| --- | --- | --- | --- |
| `20260508110000_add_raid_intel_layout_marks` | `269a22b47ed9eee2c9c214217ec31190c6af3d82b9a914946fa2fa9a7f3344cd` | `269a22b47ed9eee2c9c214217ec31190c6af3d82b9a914946fa2fa9a7f3344cd` | Exact match; only the three documented generated index names differ from visible Git introduction `9b7f49716a88b93100a14c37803c01c9539582ef`. |
| `20260618120000_add_cwl_event_instances` | `55e55315cd7825d98ae5291d352bbe8320dfc4ff7c7172beb856572600ce6692` | `147ef25e67e46d84c4c799bd9bb0dd544f8fb427c7a02406fac5708ccdad9889` | Exact bytes not recovered. |

The bounded CWL reconstruction investigation covered the introduction revision `2c8c6020dde911254e52c6bb911cc3ee2a37bcf5`, the later correction `bfee0df336dc96a97c4a7e52767cf23346de9e5f`, line-ending/trailing-newline variants, the out-of-scope `legacy_event_bounds` CTE, the `eventInstanceId` window reference, alternate reuse of populated event tables, and the partial unique index. No candidate matched the stored checksum, so reconstruction stopped. Semantic equivalence is not claimed as byte provenance.

The supported compatibility contract accepts the exact stored CWL checksum only when all of the following are observed by the authenticated retained runtime against the bound database identity: `CwlEventClan` has the required non-null `eventInstanceId`/`clanTag` text columns and `isCurrent` boolean column; relation `public."CwlEventClan"` has valid, ready unique index `CwlEventClan_current_clan_key` on exactly `clanTag` with predicate `("isCurrent" = true)`; the named validated foreign key to `CwlEventInstance(id)` is present; current-clan duplicates are zero; and event-instance orphans are zero. This is an exact named migration binding, not a working-directory lookup or broad checksum allowlist. The binding is carried in the authenticated migration inventory and revalidated during admission, execution, startup, restart, interruption reconciliation, and rollback. Unfinished Prisma history is rejected by default at every operational inspection; only the interruption diagnostic explicitly opts into observation. Supported execution requires an authenticated exact prefix at or beyond the approved boundary immediately before `20261121120000_add_heatmapref_bucket_targets`; older, unknown, and interrupted histories are refused. The operational mutation boundary separately requires the exact current incumbent history.

## Authorized representative inspection

The authorized isolated cluster was started only from `%LOCALAPPDATA%\ClashCookies\M1a-pg17-test\data` on `127.0.0.1:55433` with PostgreSQL 17.12 and role `m1a_migration_admin`, then stopped. No default service, port 5432, protected baseline, production system, Prisma resolve, or migration-history mutation was used.

Read-only inspection of `clashcookies_m1_validation_disposable_20261129` confirmed:

- current/session role and database owner: `m1a_migration_admin`;
- server identity: PostgreSQL `170012` (`17.12`), `127.0.0.1`, port `55433`;
- both named migrations have one rolled-back historical row and one completed row; the completed CWL row has the authorized stored checksum, and the completed Raid row has the restored checksum;
- `CwlEventInstance` and `CwlEventClan` have the required non-null columns and are owned by `m1a_migration_admin`;
- relation `public."CwlEventClan"` has valid/ready unique index `CwlEventClan_current_clan_key` on exactly `clanTag` with predicate `("isCurrent" = true)`, plus a validated `eventInstanceId -> CwlEventInstance(id)` foreign key;
- 177 current CWL rows have 177 distinct clan tags, zero duplicate current tags, and zero orphan event-instance references.

The retained M1b-clone rehearsal evidence remains representative only: five outstanding migrations were applied, repeated deployment was a no-op, 126 pre-existing table row counts were preserved, the HeatMapRef fingerprint remained unchanged, and HeatMapRefBucketTarget had 126/126 expected rows including 15 zero-count buckets. The CI baseline-history fixture is synthetic seeded history used to exercise the supported wrapper boundary; it is not evidence that those SQL bytes were applied to the CI database. The M1b-clone evidence is separate restored-database evidence. Neither is a claim of full application-data fingerprint preservation or strict operational admission.

## Retention and cleanup

Authorization-envelope fixtures are created private (`0600`) before delivery registration. Coordinated GC now retires only terminal operations whose restart/rollback subphases are complete and whose candidate/incumbent/previous/rollback references are not current pointers. Retired records preserve signed authorization, replay, migration, and recovery evidence; obsolete physical references are detached so prepared-runtime and publication GC can run through their actual coordinated APIs. Missing preparation metadata is recovered only from exact owned state, and owned symlinks are removed without following them. Unresolved operations, pending reservations, current/previous pointers, and live recovery material remain protected.

## Regression-first evidence

- `tests.test_migration_compatibility`, `tests.test_durable_artifact_retention`, `tests.test_immutable_runtime_lifecycle`, `tests.test_production_wrapper_immutable_runtime`, and the non-Docker fixture-preparation regression: **80 passed, 18 explicit Windows/POSIX or Docker-environment skips**.
- The bounded inspector now reports only an allowlisted query stage, Prisma code, SQLSTATE, and error class when the retained Node/Prisma boundary fails; raw error/detail/environment text is discarded.
- The Docker regression calls the real `DockerClient.run` keyword interface with the generated inspector, verifies the script is one line and passes the CR/LF argument guard, and retains `input`/`timeout`, `--interactive`, `--pull=never`, exact ownership inspection, stale-mutator reconciliation, and daemon-error refusal.
- Focused migration regressions cover exact Raid bytes, CWL invariant-bound stored checksum acceptance/refusal including `event_instance_fk_valid`, safe SQLSTATE/migration diagnostics, default unfinished-history refusal with diagnostic-only observation, refusal of history before the supported baseline, a second migration-bearing release from a later authenticated prefix, interrupted-history classification, and existing-schema delta/no-op orchestration.
- Focused retention regressions cover private authorization evidence, ninth-activation capacity, actual coordinated cleanup, pre/post-retirement reference protection, durable reload and continued activation, obsolete-reference detachment, metadata-loss recovery, and owned symlinks on POSIX.
- Review 6103877165's public lifecycle failure in job 141417887149 was confirmed inside the real Node inspector after the newline correction: `stage=cwl-catalog`, Prisma `P2010`, PostgreSQL `42883`, `PrismaClientKnownRequestError`. The catalog comparison was between PostgreSQL `name[]` from `array_agg(pg_attribute.attname)` and `text[]`; the corrected query casts `attname::text` while preserving the exact relation, index keys, predicate, validity and foreign-key checks. The exact-head cycle-2 public lifecycle job `141427037361` then reached the migration-bearing wrapper and exposed a separate retention defect: migration phases had no bounded observation-progress case. Independent review 6104037718 then confirmed that delivery consumption was sequenced only at `incumbent-stop-intent`, although retention requires it at `migration-intent`. The current correction consumes and durably records exact delivery authorization before `migration-intent`, preserves observation bounds `migration-intent=0` and `migration-observed=1`, and covers signed-fixture retry after journal consumption before state persistence. The interruption regression expects the shared `unfinished migration` refusal. No PostgreSQL restart was performed; the previously reported local authentication limitation is preserved.
- Exact-head cycle 1 after review 6104037718 passed the delivery-sequencing gate and reached rollback compatibility in public lifecycle job `141437874328`. Its refusal was instead `post-activation rollback generation is not bound to the activation commit`, because the regression reused an older operation after a later activation/rollback. The regression now isolates a fresh migration-bearing activation, creates the rollback authorization from the current pointer generation, and asserts the intended `rollback target is not compatible with the actual migrated database state` boundary. This is a test-fixture correction only; the generation safeguard remains unchanged.
- The updated focused local lifecycle suite passed `3` tests with `22` Linux/Docker skips; retention passed `24` with `10` environment skips and `2` subtests. Compile and diff checks passed. The fresh Linux public lifecycle result is required to validate the actual Docker/Prisma path.
- `python -m compileall -q scripts tests` passed. `git diff --check` and `bash -n scripts/prepare-runtime-artifact-integration.sh` passed. Linux-only destructive and Docker paths remain required CI evidence and were not represented as local Windows passes.

## Remaining blockers

The PR remains pre-merge and production remains **NO-GO**. Full clean initialization, WarAttacks historical repair, and exact CWL historical-byte provenance remain deferred to #2216. Production identity/authorization, live SSH/VM readiness, installed-wrapper parity, production migration execution, and promotion approval remain unverified and prohibited. No historical migration repair or database checksum modification was performed.
