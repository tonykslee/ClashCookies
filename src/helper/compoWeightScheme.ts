import { createHash } from "node:crypto";

/**
 * Authoritative, versioned defensive-weight scheme for composition tooling.
 *
 * A scheme is pure data: ordered weight bands plus the native-bucket and compact
 * display group each band belongs to. Classification, native bucket registries,
 * calculation profiles, ordering, display columns and historical interpretation
 * are all derived from it. Adding a town hall or changing ranges is a new scheme
 * version, never consumer-specific logic. Actual town hall level is a separate
 * concept: a weight bucket is a defensive-weight range, not a town hall.
 */
export type CompoWeightSchemeBand = Readonly<{
  /** Factual weight-bucket id (for example `TH19` meaning the 181k-190k range). */
  bucket: string;
  minInclusive: number;
  maxInclusive: number;
  /** Native reference/calculation bucket that owns this factual bucket. */
  nativeBucketId: string;
  /** Compact `/compo state` display column that owns this factual bucket. */
  displayGroupId: string;
}>;

export type CompoWeightScheme = Readonly<{
  schemeId: string;
  version: string;
  /** Persisted label carried by native candidates; v1 keeps its historical value. */
  bucketDefinitionVersion: string;
  /** Bands ordered from highest weight to lowest, non-overlapping (gaps stay unsupported), lowest min is 0. */
  bands: readonly CompoWeightSchemeBand[];
  /** Display groups only shown when observed or when a native comparison is active. */
  optionalDisplayGroupIds: readonly string[];
}>;

export type CompoWeightSchemeBandInput = Omit<CompoWeightSchemeBand, "nativeBucketId" | "displayGroupId"> &
  Partial<Pick<CompoWeightSchemeBand, "nativeBucketId" | "displayGroupId">>;

/** Minimal reference-column shape shared by profile-derived and scheme-derived displays. */
export type CompoReferenceColumnLike = Readonly<{ id: string; label: string; referenceBucketIds: readonly string[] }>;

export type CompoNativeBucketDefinition = Readonly<{
  id: string;
  sourceBuckets: readonly string[];
}>;

export type CompoSchemeDisplayColumn = Readonly<{
  id: string;
  nativeBucketIds: readonly string[];
  sourceBuckets: readonly string[];
  optional: boolean;
}>;

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => stableValue(entry));
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, stableValue(record[key])]));
  }
  return value ?? null;
}

/** Ids a group can occupy only as one contiguous run so ordering stays well defined. */
function contiguousRunsError(
  bands: readonly CompoWeightSchemeBand[],
  pick: (band: CompoWeightSchemeBand) => string,
  label: string,
): string | null {
  const closed = new Set<string>();
  let current: string | null = null;
  for (const band of bands) {
    const id = pick(band);
    if (id === current) continue;
    if (closed.has(id)) return `${label} ${id} is not contiguous`;
    if (current !== null) closed.add(current);
    current = id;
  }
  return null;
}

/** Validate scheme structure; returns a reason or null. Never throws. */
export function validateCompoWeightScheme(scheme: CompoWeightScheme): string | null {
  try {
    if (!scheme || typeof scheme !== "object") return "scheme is required";
    if (![scheme.schemeId, scheme.version, scheme.bucketDefinitionVersion].every((v) => typeof v === "string" && v.trim())) {
      return "scheme identity is required";
    }
    if (!Array.isArray(scheme.bands) || scheme.bands.length === 0) return "scheme has no bands";
    const bucketIds = new Set<string>();
    const nativeToDisplay = new Map<string, string>();
    for (const [index, band] of scheme.bands.entries()) {
      if (![band.bucket, band.nativeBucketId, band.displayGroupId].every((v) => typeof v === "string" && v.trim())) {
        return `band ${index} has an empty identifier`;
      }
      if (bucketIds.has(band.bucket)) return `duplicate bucket ${band.bucket}`;
      bucketIds.add(band.bucket);
      if (!Number.isSafeInteger(band.minInclusive) || !Number.isSafeInteger(band.maxInclusive) || band.minInclusive < 0 || band.maxInclusive < band.minInclusive) {
        return `invalid range for ${band.bucket}`;
      }
      const previous = scheme.bands[index - 1];
      // Gaps between ranges are legitimate (the verified ranges leave them): weights in a gap are unsupported (UNKNOWN).
      if (previous && previous.minInclusive <= band.maxInclusive) {
        return `bands overlap or are not descending at ${band.bucket}`;
      }
      const owner = nativeToDisplay.get(band.nativeBucketId);
      if (owner !== undefined && owner !== band.displayGroupId) {
        return `native bucket ${band.nativeBucketId} spans multiple display groups`;
      }
      nativeToDisplay.set(band.nativeBucketId, band.displayGroupId);
    }
    if (scheme.bands[scheme.bands.length - 1]?.minInclusive !== 0) return "lowest band must start at 0";
    const runError =
      contiguousRunsError(scheme.bands, (band) => band.nativeBucketId, "native bucket") ??
      contiguousRunsError(scheme.bands, (band) => band.displayGroupId, "display group");
    if (runError) return runError;
    const displayIds = new Set(scheme.bands.map((band) => band.displayGroupId));
    if (!Array.isArray(scheme.optionalDisplayGroupIds) || scheme.optionalDisplayGroupIds.some((id) => !displayIds.has(id))) {
      return "optional display group is not defined";
    }
    return null;
  } catch {
    return "malformed scheme";
  }
}

/** Build an immutable validated scheme; omitted native/display ids default to the factual bucket id. */
export function createCompoWeightScheme(input: {
  schemeId: string;
  version: string;
  bucketDefinitionVersion: string;
  bands: readonly CompoWeightSchemeBandInput[];
  optionalDisplayGroupIds?: readonly string[];
}): CompoWeightScheme {
  const scheme: CompoWeightScheme = {
    schemeId: input.schemeId,
    version: input.version,
    bucketDefinitionVersion: input.bucketDefinitionVersion,
    bands: input.bands.map((band) => ({
      bucket: band.bucket,
      minInclusive: band.minInclusive,
      maxInclusive: band.maxInclusive,
      nativeBucketId: band.nativeBucketId ?? band.bucket,
      displayGroupId: band.displayGroupId ?? band.bucket,
    })),
    optionalDisplayGroupIds: [...(input.optionalDisplayGroupIds ?? [])],
  };
  const error = validateCompoWeightScheme(scheme);
  if (error) throw new Error(`Invalid composition weight scheme: ${error}`);
  return deepFreeze(scheme);
}

/** The verified FWA defensive-weight ranges; the default and the oldest historical interpretation. */
export const COMPO_WEIGHT_SCHEME_V1 = createCompoWeightScheme({
  schemeId: "fwa-defensive-weight",
  version: "v1",
  bucketDefinitionVersion: "compo-war-buckets-v1",
  optionalDisplayGroupIds: ["TH19"],
  bands: [
    { bucket: "TH19", minInclusive: 181000, maxInclusive: 190000 },
    { bucket: "TH18", minInclusive: 171000, maxInclusive: 180000 },
    { bucket: "TH17", minInclusive: 161000, maxInclusive: 170000 },
    { bucket: "TH16", minInclusive: 151000, maxInclusive: 160000 },
    { bucket: "TH15", minInclusive: 141000, maxInclusive: 150000 },
    { bucket: "TH14", minInclusive: 131000, maxInclusive: 140000 },
    { bucket: "TH13", minInclusive: 121000, maxInclusive: 130000, displayGroupId: "<=TH13" },
    { bucket: "TH12", minInclusive: 111000, maxInclusive: 120000, displayGroupId: "<=TH13" },
    { bucket: "TH11", minInclusive: 91000, maxInclusive: 110000, displayGroupId: "<=TH13" },
    { bucket: "TH10", minInclusive: 71000, maxInclusive: 90000, nativeBucketId: "TH10_OR_LOWER", displayGroupId: "<=TH13" },
    { bucket: "TH9", minInclusive: 56000, maxInclusive: 70000, nativeBucketId: "TH10_OR_LOWER", displayGroupId: "<=TH13" },
    { bucket: "TH8_OR_LOWER", minInclusive: 0, maxInclusive: 55000, nativeBucketId: "TH10_OR_LOWER", displayGroupId: "<=TH13" },
  ],
});

/**
 * Every scheme ever used to interpret a persisted generation. Entries are
 * append-only: a historical generation must keep resolving to the scheme that
 * produced it, so a superseded scheme is never removed or edited.
 */
export const COMPO_WEIGHT_SCHEME_REGISTRY: readonly CompoWeightScheme[] = [COMPO_WEIGHT_SCHEME_V1];

/** The scheme new classification, candidates and displays use. Changing it is a deliberate, tested release step. */
export const ACTIVE_COMPO_WEIGHT_SCHEME: CompoWeightScheme = COMPO_WEIGHT_SCHEME_V1;

/** Classify one integer weight into a factual bucket id; anything unsupported is null (UNKNOWN). */
export function classifyCompoWeight(scheme: CompoWeightScheme, weight: number | null | undefined): string | null {
  if (typeof weight !== "number" || !Number.isInteger(weight) || weight < 0) return null;
  // A plain loop: roster scoring classifies millions of weights.
  const { bands } = scheme;
  for (let index = 0; index < bands.length; index += 1) {
    const band = bands[index]!;
    if (weight >= band.minInclusive && weight <= band.maxInclusive) return band.bucket;
  }
  return null;
}

function uniqueInOrder<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

/** Ordered native buckets (highest weight first) with the factual buckets each one covers. */
export function deriveNativeBucketRegistry(scheme: CompoWeightScheme): readonly CompoNativeBucketDefinition[] {
  return uniqueInOrder(scheme.bands.map((band) => band.nativeBucketId)).map((id) => ({
    id,
    sourceBuckets: scheme.bands.filter((band) => band.nativeBucketId === id).map((band) => band.bucket),
  }));
}

/** Ordered compact display columns, each owning whole native buckets. */
export function deriveSchemeDisplayColumns(scheme: CompoWeightScheme): readonly CompoSchemeDisplayColumn[] {
  return uniqueInOrder(scheme.bands.map((band) => band.displayGroupId)).map((id) => {
    const bands = scheme.bands.filter((band) => band.displayGroupId === id);
    return {
      id,
      nativeBucketIds: uniqueInOrder(bands.map((band) => band.nativeBucketId)),
      sourceBuckets: bands.map((band) => band.bucket),
      optional: scheme.optionalDisplayGroupIds.includes(id),
    };
  });
}

/**
 * The town hall a factual bucket is named for, used only to spot a member whose town hall is above it. Null when the
 * scheme does not define the bucket or its id names no town hall.
 */
export function getSchemeImpliedTownHall(scheme: CompoWeightScheme, bucket: string): number | null {
  if (!scheme.bands.some((band) => band.bucket === bucket)) return null;
  const match = /^TH(\d+)(?:_OR_LOWER)?$/.exec(bucket);
  return match ? Number(match[1]) : null;
}

/** Collapse a factual bucket id to its compact display group, or null when the scheme does not define it. */
export function getSchemeDisplayGroup(scheme: CompoWeightScheme, bucket: string): string | null {
  return scheme.bands.find((band) => band.bucket === bucket)?.displayGroupId ?? null;
}

/**
 * Identity of the bucket definition (order, native grouping and ranges). v1 output is
 * byte-identical to the fingerprint persisted on existing generations.
 */
export function computeCompoWeightSchemeFingerprint(
  scheme: CompoWeightScheme,
  registry: readonly CompoNativeBucketDefinition[] = deriveNativeBucketRegistry(scheme),
  weightBands: readonly { bucket: string; minInclusive: number; maxInclusive: number }[] = scheme.bands,
): string {
  const payload = {
    version: scheme.bucketDefinitionVersion,
    orderedRegistry: registry.map((bucket, index) => ({ order: index, id: bucket.id, sourceBuckets: [...bucket.sourceBuckets] })),
    orderedWeightBands: weightBands.map((band) => ({ bucket: band.bucket, minInclusive: band.minInclusive, maxInclusive: band.maxInclusive })),
  };
  return createHash("sha256").update(JSON.stringify(stableValue(payload))).digest("hex");
}

export type CompoWeightSchemeInterpretation =
  | { status: "KNOWN"; scheme: CompoWeightScheme; active: boolean }
  | { status: "UNKNOWN"; reason: string };

/** Resolve the scheme that produced a persisted bucket definition. Unregistered definitions stay UNKNOWN. */
export function resolveCompoWeightSchemeByFingerprint(
  fingerprint: string | null | undefined,
  registry: readonly CompoWeightScheme[] = COMPO_WEIGHT_SCHEME_REGISTRY,
  active: CompoWeightScheme = ACTIVE_COMPO_WEIGHT_SCHEME,
): CompoWeightSchemeInterpretation {
  if (!fingerprint) return { status: "UNKNOWN", reason: "weight_scheme_fingerprint_missing" };
  const scheme = registry.find((candidate) => computeCompoWeightSchemeFingerprint(candidate) === fingerprint);
  return scheme
    ? { status: "KNOWN", scheme, active: scheme === active }
    : { status: "UNKNOWN", reason: "weight_scheme_unregistered" };
}

/** Resolve by the persisted candidate label (`bucketDefinitionVersion`). */
export function resolveCompoWeightSchemeByDefinitionVersion(
  bucketDefinitionVersion: string | null | undefined,
  registry: readonly CompoWeightScheme[] = COMPO_WEIGHT_SCHEME_REGISTRY,
): CompoWeightScheme | null {
  return registry.find((scheme) => scheme.bucketDefinitionVersion === bucketDefinitionVersion) ?? null;
}

export type CompoGenerationEligibility = Readonly<{
  /** The generation can be read and interpreted with its original scheme. */
  readable: boolean;
  /** Always false in this foundation slice: operational activation is separately approved work. */
  operationallyEligible: false;
  reasons: readonly string[];
}>;

/**
 * Readability (can this stored generation be interpreted?) is distinct from operational
 * eligibility (may current recommendations use it?). Readability needs only a registered
 * original scheme; eligibility additionally needs the active scheme and an approved
 * activation policy, which does not exist yet.
 */
export function evaluateCompoGenerationEligibility(
  interpretation: CompoWeightSchemeInterpretation,
  input: { expired?: boolean } = {},
): CompoGenerationEligibility {
  if (interpretation.status === "UNKNOWN") {
    return { readable: false, operationallyEligible: false, reasons: [interpretation.reason, "operational_activation_not_approved"] };
  }
  return {
    readable: true,
    operationallyEligible: false,
    reasons: [
      ...(interpretation.active ? [] : ["weight_scheme_not_active"]),
      ...(input.expired ? ["reference_expired"] : []),
      "operational_activation_not_approved",
    ],
  };
}

/**
 * Legacy HeatMapRef targets are v1-shaped (fixed buckets, no TH19+ targets). They may only be compared
 * with roster counts classified under the exact v1 definition; any other active scheme makes the
 * comparison UNKNOWN while factual active-scheme counts stay visible.
 */
export function isLegacyHeatMapRefCompatible(scheme: CompoWeightScheme = ACTIVE_COMPO_WEIGHT_SCHEME): boolean {
  return computeCompoWeightSchemeFingerprint(scheme) === computeCompoWeightSchemeFingerprint(COMPO_WEIGHT_SCHEME_V1);
}
