# DB-C M2 weight resolution

This change introduces a shared, read-only weight resolver for `/accounts`, `/compo`, `/link list`, `/roster`, `/defer`, CWL roster display, and ticket approval. It is a no-schema cutover. The resolver does not issue upstream requests; consumers batch-read existing FWA, deferment, external-weight, war, and PlayerCurrent rows.

## Approved precedence

1. Match positive FWA member evidence to the consumer's current clan where available. If no positive current member weight resolves, use positive catalog weight as labeled last-known FWA evidence.
2. Match active deferment by guild and clan scope. A clan-specific deferment wins over a guild-wide one. Without clan context, only the explicit guild-wide scope matches. With no guild context, no deferment matches.
3. When FWA and the selected active deferment both exist, FWA wins at equality or above; otherwise the deferment wins.
4. If neither authoritative source resolves a positive weight, preserve war evidence with its clan/war context, then labeled external cached evidence, then generic PlayerCurrent. A PlayerCurrent record marked as a prior `WeightInputDeferment` write is rejected as stale deferment residue.

Observation time is populated only when the source supplies an observation timestamp. Snapshot sync/ingest timestamps are reported as `recordedAt`; missing source provenance remains `unknown`. External and PlayerCurrent evidence remain last-known fallback and cannot override current FWA/deferment evidence.

## Consumer trace and deliberate display changes

| Consumer | Evidence and behavior |
| --- | --- |
| `/accounts` and ticket approval | Account rows use the shared resolver; ticket review uses those same rows and approval commits no longer write deferred weights into PlayerCurrent. |
| `/compo` | Current FWA, selected deferment, contextual same-clan/war evidence, then labeled cached fallbacks. Old totals can change when a previous source ordering let generic cache evidence mask current/war evidence. |
| `/link list` | Adds explicit guild-wide defer matching when clan context is absent; clan-specific scope wins when supplied. |
| `/roster` | External/manual cached weights are fallback only; current FWA/deferment take precedence. FWA sync time is not presented as source observation time. |
| `/defer check` and scheduler | Both use the same FWA `>=` defer threshold. Profile refresh and approval leave PlayerCurrent weight and provenance untouched, preventing removed deferments from reappearing through that cache. |
| CWL | Resolver receives the actual invoking guild and the actual CWL clan. No guild context means no deferment match. Source reads are bulk queries, not per-member reads. |

The cutover intentionally changes visible source labels/totals where external or generic PlayerCurrent data previously masked an authoritative source, where no-clan consumers ignored explicit guild deferments, and where old feed timestamps were presented as source observation times. War-specific values remain usable but are identified as contextual evidence.

## Verification record

Regression coverage is synthetic and local; no production database or external API is accessed. Relevant suites cover source precedence, tie resolution, guild/clan scope, removed-defer cache rejection, CWL context, ticket approval, and PlayerCurrent provenance. Focused suite results and the exact published revision are recorded in issue #2287 and the associated draft pull request.

No migration or schema edit is included. Shadow diagnostics remain opt-in and aggregate-only.
