/** The stored policy document: its shape and the limits code puts on it. Shared by the store and the reader. */
import { FEATURES, STAGES, withinCeiling, type Feature, type FeatureId, type Stage } from "./featureCatalog";

export type PolicyDocument = {
  stages: Record<FeatureId, Stage>;
  testServers: string[];
  testers: string[];
};

export const DISCORD_ID = /^[1-9]\d{16,19}$/;
export const MAX_LISTED = 50;

const features = Object.entries(FEATURES) as Array<[FeatureId, Feature]>;

export function initialDocument(): PolicyDocument {
  return {
    stages: Object.fromEntries(features.map(([id, feature]) => [id, feature.initialStage])) as PolicyDocument["stages"],
    testServers: [],
    testers: [],
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const isIdList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= MAX_LISTED && value.every((id) => typeof id === "string" && DISCORD_ID.test(id));

/**
 * Shape only; returns null when malformed. A feature added after the save takes its initial stage, and a feature
 * code no longer has is dropped, so deploying and rolling back never freeze the policy.
 */
export function parseDocument(value: unknown): PolicyDocument | null {
  if (!isRecord(value) || !isRecord(value.stages) || !isIdList(value.testServers) || !isIdList(value.testers)) return null;
  const { stages } = initialDocument();
  for (const [id] of features) {
    const stored = value.stages[id];
    if (stored === undefined) continue;
    if (!STAGES.includes(stored as Stage)) return null;
    stages[id] = stored as Stage;
  }
  return { stages, testServers: [...value.testServers], testers: [...value.testers] };
}

/**
 * Lowers what the running code no longer permits, in place, and says what changed. Only the affected feature
 * changes: a release that lowers one limit must not freeze or close everything else.
 */
export function applyCodeLimits(document: PolicyDocument): string[] {
  const changed: string[] = [];
  for (const [id, feature] of features) {
    if (!withinCeiling(feature, document.stages[id])) {
      document.stages[id] = "test";
      changed.push(`${id} is above its code limit`);
    }
    if (feature.core && document.stages[id] !== "on") {
      document.stages[id] = "on";
      changed.push(`${id} cannot be turned off`);
    }
  }
  return changed;
}
