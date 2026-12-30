/**
 * What the rest of the bot asks about the platform feature policy. Until `usePlatformPolicy` is called (only the
 * bot's startup does), and while nothing was ever saved, every answer is "as without a policy".
 */
import type { ConfirmedPolicy, FeatureDecision, PlatformFeaturePolicy } from "./PlatformFeaturePolicy";
import { findFeature, FEATURES, type Feature, type FeatureId, type Stage } from "./featureCatalog";
import type { PolicyDocument } from "./policyDocument";

type Source = Pick<PlatformFeaturePolicy, "decide" | "offers" | "current">;
/** `guildId` null is a direct message. */
export type PolicyUse = { guildId?: string | null; userId?: string | null };

let source: Source | null = null;

export function usePlatformPolicy(policy: Source | null): void {
  source = policy;
}

export const platformPolicyInUse = (): boolean => source !== null;

/** In use, but no read has succeeded yet: nothing may be registered or removed on a guess. */
export const platformPolicyUnread = (): boolean => source !== null && source.current() === null;

/** The saved policy in force, or null when there is none to act on. */
export function managedPolicy(): (PolicyDocument & { version: number }) | null {
  const current: ConfirmedPolicy | null = source?.current() ?? null;
  return current?.managed ? { ...current.document, version: current.version } : null;
}

export const managedStage = (id: FeatureId): Stage | null => managedPolicy()?.stages[id] ?? null;

/** A direct message has no server, so a server feature is refused there only when it is off. */
function toFeatureUse(featureId: string, { guildId, userId }: PolicyUse) {
  const isPrimary = guildId ? guildId === (process.env.GUILD_ID ?? "") : findFeature(featureId)?.rule !== "personal";
  return { guildId, userId, isPrimary };
}

export function policyDecision(featureId: FeatureId, use: PolicyUse): FeatureDecision {
  return source ? source.decide(featureId, toFeatureUse(featureId, use)) : "unmanaged";
}

/** The server features behind a command name; personal features are a separate install. */
export function serverFeaturesOfCommand(commandName: string): FeatureId[] {
  return (Object.entries(FEATURES) as Array<[FeatureId, Feature]>)
    .filter(([, feature]) => feature.rule !== "personal" && feature.commands.includes(commandName))
    .map(([id]) => id);
}

/** For command lists under a saved policy: whether this server's list should carry the command. */
export function policyOffersCommand(guildId: string, commandName: string): boolean {
  const features = serverFeaturesOfCommand(commandName);
  return !!source && features.length > 0 && features.every((id) => source!.offers(id, toFeatureUse(id, { guildId })));
}
