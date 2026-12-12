# Composition weight-scheme foundation (FB-002 T1 / #2162 slice 1)

Status: implemented on the feature branch; not merged, deployed or activated. Authority of native references remains UNKNOWN_UNVERIFIED.

## What changed
- `src/helper/compoWeightScheme.ts` is the authoritative, versioned scheme (default `fwa-defensive-weight` v1 = the verified ranges, including the 1,000-wide gaps that classify as UNKNOWN).
- Derived from it: `COMPO_WAR_WEIGHT_BANDS`/classification, native bucket registry, bucket-definition fingerprint, native calculation profile (scoring policy `NATIVE_PROVISIONAL_POLICY_V1` is separate data), zeroed count shapes, state/WAR/heatmapref columns.
- Generations are read with the scheme resolved from their persisted `bucketDefinitionFingerprint`; unregistered or mismatching definitions are UNKNOWN. `readCurrent` now reports `weightScheme` and `eligibility` (readable vs operationally eligible; the latter is always false here).
- The native adapter no longer fabricates legacy `th*Count: 0` columns or `contributingClanCount`; the projection engine takes a minimal band reference, and a native-generation profile never falls back to legacy columns. Profile identity checks (`=== NATIVE_PROVISIONAL_COMPOSITION_PROFILE`) became a `referenceSource` marker.

## Review correction (consumer wiring)
- Scheme-to-policy resolution is central: `nativeProvisionalPolicyRegistry.ts` (policy per scheme version) and `resolveNativeProvisionalCompositionProfile` (never throws; no policy = UNKNOWN). Activating a registered scheme plus its policy needs no consumer change and cannot fail module initialization. `NATIVE_PROVISIONAL_COMPOSITION_PROFILE` remains the v1 baseline.
- ACTUAL/WAR classify member weights with the active scheme, so a generation built under a different weight definition is **withheld** from roster comparison (`resolveNativeComparisonInterpretation`) rather than compared with mismatched counts. It stays readable: `/compo heatmapref` renders it with its own scheme columns. Reclassifying under the generation's scheme is not done (would need raw weights at the service layer).
- Optional display groups are shown when any optional group's bucket is observed (not only TH19).

## Final correction (legacy fallback under a non-v1 scheme)
Legacy HeatMapRef targets are v1-shaped. When the active scheme is not exactly v1 (`isLegacyHeatMapRefCompatible`), ACTUAL and WAR never match them to active-scheme counts: ACTUAL runs in the existing "reference unavailable" mode, and WAR drops the legacy band match. Factual active-scheme counts stay visible (RAW; optional groups such as TH20/TH21 as observed counts) and every delta is UNKNOWN (`?`). WAR headers and rows are built from the active scheme's display columns, so observed newer buckets are not omitted. v1 behavior is unchanged.

## Compatibility
- v1 outputs are byte-identical: the v1 bucket-definition fingerprint (`96fa5cf0…f4ba`) and the derived native profile are pinned by tests against the previous values. Legacy-v1 profile, deferment precedence and roster-evidence code are untouched.
- Types: `HeatMapRef` parameters in the projection/advice engines widened to `CompoProjectionReference` (a structural supertype); legacy rows still satisfy it.

## Schema and migration risk
No schema change and no migration. Residual risks:
1. A scheme version must never be edited or removed once any generation used it (append-only registry, pinned by test); doing so turns those generations UNKNOWN (fail closed, no mis-interpretation). Rollback of this code is safe: data is untouched.
2. Interpretation is by fingerprint rather than an explicit persisted scheme id. If an explicit `weightSchemeId/version` column is later wanted, it must be an additive nullable column with legacy rows resolved as v1; deliberately deferred.
3. A historical scheme without a scoring policy is readable but not scorable (comparison UNKNOWN) until a policy is registered.
4. Legacy (`legacy-v1`) display paths stay v1-shaped by design; a scheme with new buckets does not make legacy targets supported.

## Not in this slice
Dynamic bands (#2296), replaceable scoring and incomplete-roster planning, operational activation, advice restore.
