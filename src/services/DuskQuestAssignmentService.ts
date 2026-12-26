import { normalizeClashTagWithHash } from "../helper/clashTag";
import { prisma } from "../prisma";
import { loadContributionEligibleIdentities } from "./DuskContributionEvidence";
import { loadRaidEligibleIdentities } from "./DuskRaidQuestEvidence";
import { DUSK_QUESTS, resolveDuskQuestThresholds, selectDuskQuest, type DuskQuest } from "./DuskQuestService";
import { getDuskGuildEconomyAuthority } from "./DuskGuildEconomySettings";
import { isTokenOwnershipProof } from "./PlayerLinkOwnershipService";

export type DuskQuestAssignment = { quest: DuskQuest; threshold: number };

const ACTIVITY_LOOKBACK_MS = 31 * 24 * 60 * 60 * 1000;

/** Currently linked accounts per identity, subject to this guild's trust policy. */
async function eligibleTags(guildId: string, identityIds: readonly string[]): Promise<Map<string, string[]>> {
  const authority = await getDuskGuildEconomyAuthority(guildId);
  if (authority.source === "unavailable") return new Map();
  const strict = authority.source === "database" && authority.config.accountEligibility.requireVerifiedAccounts;
  const bindings = await prisma.duskIdentityBinding.findMany({
    where: { identityId: { in: [...identityIds] } },
    select: { identityId: true, discordUserId: true },
  });
  const links = await prisma.playerLink.findMany({
    where: {
      discordUserId: { in: bindings.map((binding) => binding.discordUserId) },
      verificationStatus: { not: "REVOKED" },
    },
    select: { discordUserId: true, playerTag: true, verificationMethod: true, verificationStatus: true, verifiedAt: true, verifiedByDiscordUserId: true },
  });
  const eligible = links.filter((link) => !strict || isTokenOwnershipProof(link));
  return new Map(
    bindings.map((binding) => [
      binding.identityId,
      eligible.filter((link) => link.discordUserId === binding.discordUserId).map((link) => link.playerTag),
    ]),
  );
}

/**
 * Purpose: each member's quest for one week. The first pick is stored with its threshold, so a restart,
 * deploy or configuration change cannot reroll it. `persist: false` (mirror, staging) only computes.
 */
export async function loadDuskQuestAssignments(input: {
  guildId: string;
  weekStart: Date;
  identityIds: readonly string[];
  persist: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<Map<string, DuskQuestAssignment>> {
  const { guildId, weekStart } = input;
  const identityIds = [...new Set(input.identityIds)];
  if (identityIds.length === 0) return new Map();
  const load = () =>
    prisma.duskQuestAssignment.findMany({ where: { guildId, weekStart, identityId: { in: identityIds } } });
  let stored: Array<{ identityId: string; questId: string; threshold: number }> = await load();

  const missing = identityIds.filter((identityId) => !stored.some((row) => row.identityId === identityId));
  if (missing.length > 0) {
    const tags = await eligibleTags(guildId, missing);
    const raidEligible = await loadRaidEligibleIdentities({
      guildId,
      weekStart,
      identityIds: missing,
      playerTags: [...tags.values()].flat(),
      env: input.env,
    });
    const contributionEligible = await loadContributionEligibleIdentities({
      guildId,
      weekStart,
      playerTags: [...tags.values()].flat(),
    });
    const thresholds = resolveDuskQuestThresholds(input.env);
    const picks = missing.flatMap((identityId) => {
      const quest = selectDuskQuest({
        guildId,
        identityId,
        weekStart,
        raidEligible: raidEligible.has(identityId),
        contributionEligible: contributionEligible.has(identityId),
      });
      return quest ? [{ guildId, identityId, weekStart, questId: quest.id, threshold: thresholds[quest.threshold] }] : [];
    });
    if (input.persist) {
      // A concurrent first pick wins; everyone reads back the stored row.
      await prisma.duskQuestAssignment.createMany({ data: picks, skipDuplicates: true });
      stored = await load();
    } else {
      stored = [...stored, ...picks];
    }
  }

  return new Map(
    stored.flatMap((row) => {
      // A quest this build does not know is never swapped for another.
      const quest = DUSK_QUESTS.find((candidate) => candidate.id === row.questId);
      return quest ? [[row.identityId, { quest, threshold: row.threshold }] as const] : [];
    }),
  );
}

/**
 * Purpose: assign this week's quests to policy-eligible members recently seen in a war, raid or clan, so the pick is
 * fixed early in the week and not when their first evidence lands.
 */
export async function assignDuskWeeklyQuests(input: {
  guildId: string;
  weekStart: Date;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const since = new Date(input.weekStart.getTime() - ACTIVITY_LOOKBACK_MS);
  const [wars, raids, contributions] = await Promise.all([
    prisma.clanWarParticipation.findMany({
      where: { guildId: input.guildId, warEndTime: { gte: since } },
      select: { playerTag: true },
      distinct: ["playerTag"],
    }),
    prisma.raidMemberWeekendRecord.findMany({
      where: { guildId: input.guildId, raidSeasonStartTime: { gte: since } },
      select: { playerTag: true },
      distinct: ["playerTag"],
    }),
    prisma.duskContributionWeek.findMany({
      where: { guildId: input.guildId, weekStart: { gte: since, lt: input.weekStart } },
      select: { playerTag: true },
      distinct: ["playerTag"],
    }),
  ]);
  const authority = await getDuskGuildEconomyAuthority(input.guildId);
  if (authority.source === "unavailable") return;
  const strict = authority.source === "database" && authority.config.accountEligibility.requireVerifiedAccounts;
  const links = await prisma.playerLink.findMany({
    where: {
      playerTag: {
        in: [...new Set([...wars, ...raids, ...contributions].map((row) => normalizeClashTagWithHash(row.playerTag)))],
      },
      verificationStatus: { not: "REVOKED" },
      discordUserId: { not: null },
    },
    select: { discordUserId: true, verificationMethod: true, verificationStatus: true, verifiedAt: true, verifiedByDiscordUserId: true },
  });
  const eligibleLinks = links.filter((link) => !strict || isTokenOwnershipProof(link));
  const bindings = await prisma.duskIdentityBinding.findMany({
    where: { discordUserId: { in: eligibleLinks.flatMap((link) => (link.discordUserId ? [link.discordUserId] : [])) } },
    select: { identityId: true },
  });
  await loadDuskQuestAssignments({
    ...input,
    identityIds: bindings.map((binding) => binding.identityId),
    persist: true,
  });
}
