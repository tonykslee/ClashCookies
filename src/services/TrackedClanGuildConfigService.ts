import type { Prisma, TrackedClanGuildConfig } from "@prisma/client";

type ConfigWriterDb = Pick<Prisma.TransactionClient, "trackedClan" | "trackedClanGuildConfig">;
export type TrackedClanGuildConfigPatch = Partial<Pick<
  Prisma.TrackedClanGuildConfigUncheckedCreateInput,
  | "mailConfig"
  | "clanBadge"
  | "shortName"
  | "mailChannelId"
  | "logChannelId"
  | "leaderChannelId"
  | "chatChannelId"
  | "clanRoleId"
  | "leadRoleId"
  | "repRoleId"
  | "notifyChannelId"
  | "notifyRole"
  | "notifyEnabled"
  | "fwaPoliceDmEnabled"
  | "fwaPoliceLogEnabled"
>>;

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

/**
 * Create the first scoped row with the verified owner's complete legacy state, then apply only
 * the requested fields. Other guilds start with empty local settings and never copy Discord IDs.
 */
export async function upsertTrackedClanGuildConfig(input: {
  db: ConfigWriterDb;
  guildId: string;
  clanTag: string;
  legacy?: LegacyTrackedClanConfig | null;
  update: TrackedClanGuildConfigPatch;
}): Promise<TrackedClanGuildConfig> {
  const configuredGuildId = String(process.env.GUILD_ID ?? "").trim();
  let legacy = input.legacy ?? null;
  if (
    !Object.prototype.hasOwnProperty.call(input, "legacy") &&
    configuredGuildId.length > 0 &&
    configuredGuildId === input.guildId
  ) {
    legacy = await input.db.trackedClan.findUnique({
      where: { tag: input.clanTag },
      select: {
        tag: true,
        clanBadge: true,
        shortName: true,
        mailChannelId: true,
        logChannelId: true,
        leaderChannelId: true,
        chatChannelId: true,
        clanRoleId: true,
        leadRoleId: true,
        repRoleId: true,
        notifyChannelId: true,
        notifyRole: true,
        notifyEnabled: true,
        mailConfig: true,
        fwaPoliceDmEnabled: true,
        fwaPoliceLogEnabled: true,
      },
    });
  }

  const create: Prisma.TrackedClanGuildConfigUncheckedCreateInput = {
    guildId: input.guildId,
    clanTag: input.clanTag,
    clanBadge: legacy?.clanBadge ?? null,
    shortName: legacy?.shortName ?? null,
    mailChannelId: legacy?.mailChannelId ?? null,
    logChannelId: legacy?.logChannelId ?? null,
    leaderChannelId: legacy?.leaderChannelId ?? null,
    chatChannelId: legacy?.chatChannelId ?? null,
    clanRoleId: legacy?.clanRoleId ?? null,
    leadRoleId: legacy?.leadRoleId ?? null,
    repRoleId: legacy?.repRoleId ?? null,
    notifyChannelId: legacy?.notifyChannelId ?? null,
    notifyRole: legacy?.notifyRole ?? null,
    notifyEnabled: legacy?.notifyEnabled ?? false,
    mailConfig: legacy?.mailConfig == null ? undefined : legacy.mailConfig as Prisma.InputJsonValue,
    fwaPoliceDmEnabled: legacy?.fwaPoliceDmEnabled ?? false,
    fwaPoliceLogEnabled: legacy?.fwaPoliceLogEnabled ?? false,
    ...input.update,
  };

  return input.db.trackedClanGuildConfig.upsert({
    where: { guildId_clanTag: { guildId: input.guildId, clanTag: input.clanTag } },
    create,
    update: input.update,
  });
}

/** Resolve a narrow log projection without loading unrelated Discord settings.
 * A scoped row with a cleared channel still supersedes the legacy route.
 */
export function resolveTrackedClanLogChannel(
  legacy: Pick<LegacyTrackedClanConfig, "logChannelId"> | null,
  scoped: Pick<TrackedClanGuildConfig, "logChannelId"> | null,
): string | null {
  return scoped ? scoped.logChannelId : legacy?.logChannelId ?? null;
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
    logChannelId: resolveTrackedClanLogChannel(legacy, scoped),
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
