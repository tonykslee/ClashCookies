import {
  DUSK_DISCORD_LEVEL_PRIVACY_READY,
  admitLevelPresentIssuance,
  admitLevelProgressWrite,
  type LevelPresentEligibilityInput,
  type DiscordLevelGuildConfig,
} from "./contracts";
import { getDuskGuildEconomyAuthority } from "../DuskGuildEconomySettings";
import { getDuskGuildEconomyAuthorityLocked } from "../DuskGuildEconomySettings";
import type { Prisma } from "@prisma/client";
import { platformGuildAllowed, platformGuildAllowedInTransaction } from "../PlatformGuildAccess";
import { isActivePollingMode, resolveRuntimeEnvironment } from "../PollingModeService";
import { applyCodeLimits, initialDocument, parseDocument } from "../platformPolicy/policyDocument";
import { prisma } from "../../prisma";
import type {
  DiscordLevelActivityChannelContext,
  DiscordLevelActivityPolicyProvider,
  DiscordLevelActivityPolicySnapshot,
} from "./DiscordActivityService";

async function policyDocumentInTransaction(tx: Prisma.TransactionClient) {
  const rows = await tx.$queryRaw<Array<{ document: unknown }>>`
    SELECT "document" FROM "PlatformPolicyState" WHERE "id" = 1 FOR SHARE
  `;
  if (!rows.length) return initialDocument();
  const document = parseDocument(rows[0]!.document);
  if (!document) return null;
  applyCodeLimits(document);
  return document;
}

async function policyAllowed(guildId: string, tx?: Prisma.TransactionClient): Promise<boolean> {
  try {
    const document = tx
      ? await policyDocumentInTransaction(tx)
      : await (async () => {
        const rows = await prisma.$queryRaw<Array<{ document: unknown }>>`
          SELECT "document" FROM "PlatformPolicyState" WHERE "id" = 1
        `;
        if (!rows.length) return initialDocument();
        const parsed = parseDocument(rows[0]!.document);
        if (!parsed) return null;
        applyCodeLimits(parsed);
        return parsed;
      })();
    if (!document) return false;
    const stage = document.stages["discord-leveling"];
    return stage === "on" || (stage === "test" &&
      (guildId === (process.env.GUILD_ID ?? "") || document.testServers.includes(guildId)));
  } catch {
    return false;
  }
}

export async function readDurableDiscordLevelSettings(guildId: string, tx?: Prisma.TransactionClient) {
  try {
    const authority = tx
      ? await getDuskGuildEconomyAuthorityLocked(guildId, tx)
      : await getDuskGuildEconomyAuthority(guildId);
    if (authority.source !== "database") return null;
    const config = authority.config.discordLeveling;
    const primary = guildId === (process.env.GUILD_ID ?? "");
    let setupActive = primary;
    if (tx && !primary) {
      const rows = await tx.$queryRaw<Array<{ activatedAt: Date | null }>>`
        SELECT "activatedAt" FROM "GuildSetup" WHERE "guildId" = ${guildId} FOR SHARE
      `;
      setupActive = Boolean(rows[0]?.activatedAt);
    } else if (!primary) {
      const rows = await prisma.guildSetup.findUnique({ where: { guildId }, select: { activatedAt: true } });
      setupActive = Boolean(rows?.activatedAt);
    }
    const platformAllowed = tx
      ? await platformGuildAllowedInTransaction(guildId, tx)
      : await platformGuildAllowed(guildId);
    const featureAllowed = await policyAllowed(guildId, tx);
    return { guildId, revision: authority.config.revision, config, guildAllowed: setupActive && platformAllowed, featureAllowed };
  } catch {
    return null;
  }
}

function activitySnapshot(
  context: DiscordLevelActivityChannelContext,
  effective: Awaited<ReturnType<typeof readDurableDiscordLevelSettings>>,
): DiscordLevelActivityPolicySnapshot | null {
  if (!effective) return null;
  const config = effective.config;
  const excluded = new Set(config.excludedChannelIds);
  const excludedCategories = new Set(config.excludedCategoryIds);
  const channelAllowed = !excluded.has(context.channelId) &&
    !(context.parentChannelId && excluded.has(context.parentChannelId)) &&
    !(context.categoryId && excludedCategories.has(context.categoryId));
  return {
    revision: effective.revision,
    guildDecision: effective.guildAllowed ? "allow" : "deny",
    channelDecision: channelAllowed && effective.featureAllowed ? "allow" : "deny",
    levelingEnabled: config.levelingEnabled && effective.featureAllowed,
    activatedAt: config.levelingActivatedAt ? new Date(config.levelingActivatedAt) : null,
    messageCooldownSeconds: config.messageCooldownSeconds,
    presentsEnabled: config.presentsEnabled,
    weeklyPresentIssuanceCap: config.weeklyPresentIssuanceCap,
    presentsActivatedAt: config.presentsActivatedAt ? new Date(config.presentsActivatedAt) : null,
  };
}

/** Guild settings, platform policy, setup activation and channel exclusions feed L2 from one authority. */
export class DurableDiscordLevelActivityPolicyProvider implements DiscordLevelActivityPolicyProvider {
  async resolve(context: DiscordLevelActivityChannelContext): Promise<DiscordLevelActivityPolicySnapshot | null> {
    return activitySnapshot(context, await readDurableDiscordLevelSettings(context.guildId));
  }

  async revalidateInTransaction(
    tx: Prisma.TransactionClient,
    context: DiscordLevelActivityChannelContext,
    expectedRevision: number,
  ): Promise<DiscordLevelActivityPolicySnapshot | null> {
    const current = activitySnapshot(context, await readDurableDiscordLevelSettings(context.guildId, tx));
    return current?.revision === expectedRevision ? current : null;
  }
}

export type DiscordLevelRuntimeGate = {
  guildAllowed: boolean;
  featureEnabled: boolean;
  runtimeCanWrite: boolean;
  privacyLifecycleVerified: boolean;
  requiredFiltersAvailable: boolean;
};

export type EffectiveDiscordLevelSettings = {
  config: DiscordLevelGuildConfig;
  platformPolicyAllowed: boolean;
  gate: DiscordLevelRuntimeGate;
  progressWriteAllowed: boolean;
  progressReadAllowed: boolean;
  presentIssueAllowed: boolean;
  leaderboardAllowed: boolean;
  blocker: string | null;
};

/** The service-side present issuance boundary. Runtime and platform holds join the immutable privacy gate. */
export function admitEffectiveLevelPresentIssuance(input: LevelPresentEligibilityInput & {
  levelingEnabled: boolean;
  guildAllowed: boolean;
  platformPolicyAllowed: boolean;
  runtimeCanWrite: boolean;
}): ReturnType<typeof admitLevelPresentIssuance> {
  return admitLevelPresentIssuance({
    ...input,
    presentsEnabled: input.presentsEnabled && input.levelingEnabled && input.guildAllowed && input.platformPolicyAllowed && input.runtimeCanWrite,
    privacyLifecycleVerified: DUSK_DISCORD_LEVEL_PRIVACY_READY && input.privacyLifecycleVerified,
  });
}

/** Apply every owner gate to the current guild preference; no caller can promote privacy readiness. */
export function evaluateEffectiveDiscordLevelSettings(input: {
  config: DiscordLevelGuildConfig;
  guildAllowed: boolean;
  platformPolicyAllowed: boolean;
  runtimeCanWrite: boolean;
  requiredFiltersAvailable: boolean;
}): EffectiveDiscordLevelSettings {
  const gate: DiscordLevelRuntimeGate = {
    guildAllowed: input.guildAllowed,
    featureEnabled: input.config.levelingEnabled && input.platformPolicyAllowed,
    runtimeCanWrite: input.runtimeCanWrite,
    privacyLifecycleVerified: DUSK_DISCORD_LEVEL_PRIVACY_READY,
    requiredFiltersAvailable: input.requiredFiltersAvailable,
  };
  const admission = admitLevelProgressWrite(gate);
  const progressReadAllowed = admission.allowed;
  const presentIssueAllowed = progressReadAllowed && input.config.presentsEnabled;
  return {
    config: input.config,
    platformPolicyAllowed: input.platformPolicyAllowed,
    gate,
    progressWriteAllowed: progressReadAllowed,
    progressReadAllowed,
    presentIssueAllowed,
    leaderboardAllowed: progressReadAllowed && input.config.leaderboardEnabled,
    blocker: admission.allowed ? null : admission.reason,
  };
}

/** The configured preference is not effective unless the platform policy and active production runtime agree. */
export async function readEffectiveDiscordLevelSettings(
  guildId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<EffectiveDiscordLevelSettings | null> {
  const authority = await getDuskGuildEconomyAuthority(guildId, undefined, env);
  if (authority.source !== "database") return null;
  const runtimeCanWrite = isActivePollingMode(env) && resolveRuntimeEnvironment(env) === "prod";
  return evaluateEffectiveDiscordLevelSettings({
    config: authority.config.discordLeveling,
    guildAllowed: await platformGuildAllowed(guildId),
    platformPolicyAllowed: await policyAllowed(guildId),
    runtimeCanWrite,
    // Message intake checks intent, author, command, channel and repeat filters before identity or storage work.
    requiredFiltersAvailable: true,
  });
}
