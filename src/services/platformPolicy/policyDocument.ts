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

/** Why a well-formed document may not be applied, or null. */
export function codeLimitBroken(document: PolicyDocument): string | null {
  for (const [id, feature] of features) {
    if (!withinCeiling(feature, document.stages[id])) return `${id} is above its code limit`;
    if (feature.core && document.stages[id] !== "on") return `${id} cannot be turned off`;
  }
  return null;
}
