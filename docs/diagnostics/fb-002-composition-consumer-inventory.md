# Composition consumers after `/compo fill` moved to the shared reference (FB-002, #2164)

Static inventory of the code at the #2164 branch, 2026-12-12. It classifies consumers; it changes none of them and says
nothing about production behaviour.

## On the shared operational reference (`CompoOperationalReferenceService`)

| Consumer | Owner |
| --- | --- |
| `/compo advice` (ACTUAL and WAR) | `CompoAdviceService` |
| `/compo place` and replacement drill-down | `CompoPlacementService`, `CompoReplacementService` |
| `/compo fill` | `CompoFillService`, `compoFillAllocation.ts` |

## Still on legacy HeatMapRef targets or deviation

| Consumer | Code | Kind | What it uses | Note |
| --- | --- | --- | --- | --- |
| `/link list` Compo column and freshness label | `Link.ts`, `readTrackedClanCurrentComposition` | Informational indicator | Per-bucket surplus/deficit against the selected band | Shows a placeholder where no target exists. Presentation is coordinated with #2128. |
| Sync-time FWA readiness list | `SyncTimeFwaClanListViewService` | Informational readiness | Deviation score against warning/SOS thresholds | Operator-facing health signal; migrating it needs an owner-approved health rule, since the native score is not a deviation. |
| Scheduled sync clan readiness snapshot | `SyncClanGoalService` | Persisted evidence | `deviationScore` in `SyncClanReadinessSnapshot` | Feeds the rows below. |
| `SYNC_ZERO_DEVIATION` clan goal | `ClanGoalService` | Goal evaluation | Persisted deviation must equal 0 | Semantics are deviation-specific; a change is a product decision. |
| Clan health and sync retrospective | `ClanHealthSnapshotService`, `ClanHealthTrendService`, retrospective views | Historical reporting | Persisted deviation values and trends | Mixing scoring methods would make trends incomparable. |

## Descriptive or separate by design

| Consumer | Note |
| --- | --- |
| `/compo state` (ACTUAL and WAR) and `/compo heatmapref` | Display of factual counts, legacy/native reference tables and labelled comparisons; authorizes nothing. |
| `/compo heatmapref mode:blacklist`, `/fwa blacklist-profile` | Separate blacklist profile, not a composition target. |
| `/force refresh heatmapref` and the scheduled rebuild | Writer of legacy `HeatMapRef`, still needed by the consumers above. |

## Follow-up

Retiring HeatMapRef as a writer requires the readiness, goal and health consumers to get an approved replacement rule
first. That is outside #2164.
