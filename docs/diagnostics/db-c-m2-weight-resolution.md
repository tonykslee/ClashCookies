# DB-C M2 weight resolution

This change introduces a shared, read-only weight resolver for `/accounts`, `/compo`, `/link list`, `/roster`, `/defer`, CWL roster display, and ticket approval. It is a no-schema cutover. The resolver does not issue upstream requests; consumers batch-read existing FWA, deferment, external-weight, war, and PlayerCurrent rows.

## Approved precedence

1. Match positive FWA member evidence to the consumer's requested clan. A conflicting row for another clan is never treated as current. If no matching current row exists, select active deferment by guild and clan scope; clan-specific beats guild-wide, and without clan context only explicit guild-wide qualifies.
2. When matching current FWA and the selected active deferment both exist, FWA wins at equality or above; otherwise the deferment wins. An off-clan FWA row is labeled last-known and cannot override either.
3. With neither current FWA nor applicable active deferment, use positive FWA catalog weight as last-known fallback, followed by contextual war evidence, labeled external cached evidence, then generic PlayerCurrent.
4. A PlayerCurrent record explicitly marked as a prior `WeightInputDeferment` write is rejected. If provenance is unknown, a value matching a retained resolved/cleared defer row is also rejected; unrelated generic cache weights and values with known non-defer provenance remain eligible.

Observation time is populated only when the source supplies an observation timestamp. Snapshot sync/ingest timestamps are reported as `recordedAt`; missing source provenance remains `unknown`. External and PlayerCurrent evidence remain last-known fallback and cannot override current FWA/deferment evidence. CWL and link-list show `~` for last-known/contextual weights and `?` for unknown weights.

## PlayerCurrent weight provenance

A PlayerCurrent refresh writes weight, source and timestamp together, and only when it supplies the weight. A retained weight keeps its existing metadata. For a weight filled from the FWA catalog, `currentWeightMeasuredAt` holds the catalog sync time, not a time the player's weight was measured.

Known limits, with no historical cleanup:

- Older rows can carry a legacy defer value labeled `FWA`, either because legacy ticket approval replaced only the weight or because an earlier refresh labeled an unsourced leftover. Stored data cannot tell these from genuine FWA values. They can still appear as last-known weights and are not verified fresh FWA evidence.
- CWL, link-list and compo pass `currentWeightMeasuredAt` to the resolver as `observedAt`, and `/roster` displays it as the weight age for a PlayerCurrent fallback. That age can reflect a catalog sync, not a measurement.

## Consumer trace and deliberate display changes

| Consumer | Evidence and behavior |
| --- | --- |
| `/accounts` and ticket approval | Account rows use the shared resolver; ticket review uses those same rows and approval commits no longer write deferred weights into PlayerCurrent. |
| `/compo` | Current FWA, selected deferment, contextual same-clan/war evidence, then labeled cached fallbacks. Old totals can change when a previous source ordering let generic cache evidence mask current/war evidence. |
| `/link list` | Adds explicit guild-wide defer matching when clan context is absent; clan-specific scope wins when supplied. |
| `/roster` | External/manual cached weights are fallback only; current FWA/deferment take precedence. FWA sync time is not presented as source observation time. |
| `/defer check` and scheduler | Both use the same FWA `>=` defer threshold. Profile refresh and approval leave PlayerCurrent weight and provenance untouched. Approval creates profile-only PlayerCurrent data only when missing, locks and compares the cached weight to the review snapshot, then changes the deferment in the same transaction. |
| CWL | Resolver receives the actual invoking guild and the actual CWL clan. No guild context means no deferment match. Source reads are bulk queries, not per-member reads. |

The cutover intentionally changes visible source labels/totals where external or generic PlayerCurrent data previously masked an authoritative source, where a different-clan member row was treated as current, where no-clan consumers ignored explicit guild deferments, and where old feed timestamps were presented as source observation times. Catalog/off-clan/cache weights display as last-known where shown; unknown weights display `?`. War-specific values remain usable but are identified as contextual evidence.

## Verification record

Regression coverage is synthetic and local; no production database or external API is accessed. Relevant suites cover source precedence, tie resolution, guild/clan scope, removed-defer cache rejection, CWL context, ticket approval, and PlayerCurrent provenance. Focused suite results and the exact published revision are recorded in issue #2287 and the associated draft pull request.

No migration or schema edit is included. Shadow diagnostics remain opt-in and aggregate-only.
