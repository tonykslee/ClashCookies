/** The stored policy document: its shape and the limits code puts on it. Shared by the store and the reader. */
import { FEATURES, STAGES, withinCeiling, type Feature, type FeatureId, type Stage } from "./featureCatalog";

export type PolicyDocument = {
  stages: Record<FeatureId, Stage>;
  testServers: string[];
  testers: string[];
  /** Whether a blacklisted server clan is held without the owner deciding. */
  autoHold: boolean;
  /** The owner's decisions by `clanDecisionKey`; no entry means automatic. */
  clanDecisions: Record<string, ClanDecision>;
};

export type ClanDecision = "allow" | "hold";

export const DISCORD_ID = /^[1-9]\d{16,19}$/;
export const MAX_LISTED = 50;
export const MAX_CLAN_DECISIONS = 500;
const CLAN_TAG = /^#[A-Z0-9]{1,15}$/;

export const clanDecisionKey = (guildId: string, clanTag: string): string => `${guildId}:${clanTag}`;

/** Null unless `key` names one server and one clan. */
export function parseClanDecisionKey(key: string): { guildId: string; clanTag: string } | null {
  const [guildId = "", clanTag = "", ...rest] = key.split(":");
  return !rest.length && DISCORD_ID.test(guildId) && CLAN_TAG.test(clanTag) ? { guildId, clanTag } : null;
}

/**
 * Whether one server's listed clan is held; null when only the unread blacklist could say. `blacklisted` is null
 * when unknown. The caller leaves out `GUILD_ID`, which is never held.
 */
export function clanHeld(
  { autoHold, clanDecisions }: Pick<PolicyDocument, "autoHold" | "clanDecisions">,
  blacklisted: boolean | null,
  key: string,
): boolean | null {
  const decision = clanDecisions[key];
  if (decision) return decision === "hold";
  return autoHold ? blacklisted : false;
}

const features = Object.entries(FEATURES) as Array<[FeatureId, Feature]>;

export function initialDocument(): PolicyDocument {
  return {
    stages: Object.fromEntries(features.map(([id, feature]) => [id, feature.initialStage])) as PolicyDocument["stages"],
    testServers: [],
    testers: [],
    autoHold: true,
    clanDecisions: {},
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const isIdList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= MAX_LISTED && value.every((id) => typeof id === "string" && DISCORD_ID.test(id));

const isClanDecisions = (value: unknown): value is PolicyDocument["clanDecisions"] => {
  if (!isRecord(value)) return false;
  const entries = Object.entries(value);
  return entries.length <= MAX_CLAN_DECISIONS &&
    entries.every(([key, decision]) => !!parseClanDecisionKey(key) && (decision === "allow" || decision === "hold"));
};

/**
 * Shape only; returns null when malformed. A feature added after the save takes its initial stage, and a feature
 * code no longer has is dropped, so deploying and rolling back never freeze the policy.
 */
export function parseDocument(value: unknown): PolicyDocument | null {
  if (!isRecord(value) || !isRecord(value.stages) || !isIdList(value.testServers) || !isIdList(value.testers)) return null;
  const { stages } = initialDocument();
  // Absent in documents saved before holds existed.
  const { autoHold = true, clanDecisions = {} } = value;
  if (typeof autoHold !== "boolean" || !isClanDecisions(clanDecisions)) return null;
  for (const [id] of features) {
    const stored = value.stages[id];
    if (stored === undefined) continue;
    if (!STAGES.includes(stored as Stage)) return null;
    stages[id] = stored as Stage;
  }
  return {
    stages,
    testServers: [...value.testServers],
    testers: [...value.testers],
    autoHold,
    clanDecisions: { ...clanDecisions },
  };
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
