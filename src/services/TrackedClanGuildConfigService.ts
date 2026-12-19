import type { TrackedClanGuildConfig } from "@prisma/client";

export type LegacyTrackedClanConfig = {
  tag: string;
  clanBadge: string | null;
  shortName: string | null;
  mailChannelId: string | null;
  logChannelId: string | null;
  leaderChannelId: string | null;
  chatChannelId: string | null;
  clanRoleId: string | null;
  leadRoleId: string | null;
  repRoleId: string | null;
  notifyChannelId: string | null;
  notifyRole: string | null;
  notifyEnabled: boolean;
  fwaPoliceDmEnabled?: boolean;
  fwaPoliceLogEnabled?: boolean;
  mailConfig?: unknown;
};

export function requireUnambiguousLegacyGuildOwner(candidates: string[]): string {
  const owners = [...new Set(candidates.map((value) => value.trim()).filter(Boolean))];
  if (owners.length !== 1) {
    throw new Error(owners.length === 0 ? "TB8_BACKFILL_OWNER_MISSING" : "TB8_BACKFILL_OWNER_AMBIGUOUS");
  }
  return owners[0];
}

/** Additive compatibility reader. New guild-scoped settings win; absent rows retain legacy behavior. */
export function resolveTrackedClanGuildConfig(
  guildId: string,
  clanTag: string,
  legacy: LegacyTrackedClanConfig,
  scoped: TrackedClanGuildConfig | null,
): LegacyTrackedClanConfig & { guildId: string; tag: string } {
  return {
    guildId,
    tag: clanTag,
    clanBadge: scoped ? scoped.clanBadge : legacy.clanBadge,
    shortName: scoped ? scoped.shortName : legacy.shortName,
    mailChannelId: scoped ? scoped.mailChannelId : legacy.mailChannelId,
    logChannelId: scoped ? scoped.logChannelId : legacy.logChannelId,
    leaderChannelId: scoped ? scoped.leaderChannelId : legacy.leaderChannelId,
    chatChannelId: scoped ? scoped.chatChannelId : legacy.chatChannelId,
    clanRoleId: scoped ? scoped.clanRoleId : legacy.clanRoleId,
    leadRoleId: scoped ? scoped.leadRoleId : legacy.leadRoleId,
    repRoleId: scoped ? scoped.repRoleId : legacy.repRoleId,
    notifyChannelId: scoped ? scoped.notifyChannelId : legacy.notifyChannelId,
    notifyRole: scoped ? scoped.notifyRole : legacy.notifyRole,
    notifyEnabled: scoped ? scoped.notifyEnabled : legacy.notifyEnabled,
    fwaPoliceDmEnabled: scoped ? scoped.fwaPoliceDmEnabled : legacy.fwaPoliceDmEnabled ?? false,
    fwaPoliceLogEnabled: scoped ? scoped.fwaPoliceLogEnabled : legacy.fwaPoliceLogEnabled ?? false,
    mailConfig: scoped ? scoped.mailConfig : legacy.mailConfig,
  };
}
