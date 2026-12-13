# FWA weight health and submission zones

`GET /api/v1/fwa/weight-health` combines the existing `/fwa weight-health` and Weight Submission Zones views in one bounded, read-only response. It reports one row per tracked FWA clan, using persisted `FwaClanCatalog.weightSubmitDate`; it makes no live FWAStats requests and does not expose player weights, alert settings, Discord IDs or sanctions predictions.

Use optional `tag` for one tracked clan, otherwise `limit` (default 25, maximum 50) and `cursor` for deterministic keyset pagination. The cursor is bound to the all-clans list or normalized tag filter. A tag that is not tracked in the FWA directory returns `404`. `summary.scope` is always `page`; counts never imply an alliance total while a page is partial. One `asOf` timestamp is captured for the response.

Health uses recent through 7 days, outdated above 7 and below 30, severe from 30 days. Submission zones are current below 28 days, yellow from 28 and below 42, and red from 42 days. These are Dusk-derived timing labels, not authoritative admin assignments. Missing, invalid or future submission dates are `unknown` in both classifications. `weightSubmitDate` is the persisted submission date; `sourceObservedAt` is explicitly `null` because the catalog sync timestamp is not proven to be a consistent observation time. No observation freshness is inferred.

## Access

The route requires the dedicated member bearer key and a fresh signed identity with `scope: "fwa-weight-health:read:member"`, followed by a fresh Discord membership check. It has a separate default-off `DUSK_API_WEIGHT_HEALTH_ROLE_IDS` allowlist. Roster and CWL roles do not grant access, and the general service key is refused. Access is disabled until the separate allowlist is configured. A bad allowlist disables this route only.

Use `fetchDuskFwaWeightHealth` from the existing [Rising Dawn member adapter](examples/rising-dawn-member-context.cjs), which returns the HTTP status separately from the response data. Return `Cache-Control: no-store`; on `403`, `404`, `503` or `504`, show unavailable/access-denied state rather than treating the response as empty data. The [synthetic response](examples/fwa-weight-health.json) and local fixture server contain no live clan data.

The endpoint makes bounded directory and bulk catalog reads only. It has no schema change, polling, external API call or domain write. Request telemetry uses the fixed `fwa_weight_health` route label and does not include the tag or response fields.
