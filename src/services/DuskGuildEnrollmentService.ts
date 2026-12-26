import { prisma } from "../prisma";
import { duskLedgerService } from "./DuskLedgerService";
import { getDuskGuildEconomyAuthority } from "./DuskGuildEconomySettings";
import { isTokenOwnershipProof } from "./PlayerLinkOwnershipService";

export type DuskEnrollmentResult = { identityId: string; enrolledAt: Date; created: boolean };

/** Create the guild enrollment only after a member deliberately enters `/duskit`. */
export async function enrollDuskMember(input: {
  guildId: string;
  discordUserId: string;
  at?: Date;
}): Promise<DuskEnrollmentResult> {
  const guildId = input.guildId.trim();
  if (!guildId) throw new Error("a guild is required");
  const at = input.at ?? new Date();
  if (!Number.isFinite(at.getTime())) throw new Error("a valid enrollment time is required");
  const identityId = await duskLedgerService.ensureIdentity(input.discordUserId);
  try {
    const enrollment = await prisma.duskGuildEnrollment.create({
      data: { guildId, identityId, enrolledAt: at },
      select: { enrolledAt: true },
    });
    return { identityId, enrolledAt: enrollment.enrolledAt, created: true };
  } catch (error) {
    if ((error as { code?: string } | null)?.code !== "P2002") throw error;
    const enrollment = await prisma.duskGuildEnrollment.findUnique({
      where: { guildId_identityId: { guildId, identityId } },
      select: { enrolledAt: true },
    });
    if (!enrollment) throw error;
    return { identityId, enrolledAt: enrollment.enrolledAt, created: false };
  }
}

export async function findDuskEnrollment(guildId: string, discordUserId: string) {
  const binding = await prisma.duskIdentityBinding.findUnique({
    where: { discordUserId },
    select: { identityId: true },
  });
  if (!binding) return null;
  return prisma.duskGuildEnrollment.findUnique({
    where: { guildId_identityId: { guildId, identityId: binding.identityId } },
    select: { identityId: true, enrolledAt: true },
  });
}

/** Account-based rewards require a current, uniquely linked account in the configured trust mode. */
export async function hasEligibleDuskAccount(guildId: string, discordUserId: string): Promise<boolean> {
  const authority = await getDuskGuildEconomyAuthority(guildId);
  if (authority.source === "unavailable") return false;
  const strict = authority.source === "database" && authority.config.accountEligibility.requireVerifiedAccounts;
  const links = await prisma.playerLink.findMany({
    where: { discordUserId, verificationStatus: { not: "REVOKED" } },
    select: {
      playerTag: true,
      discordUserId: true,
      verificationStatus: true,
      verificationMethod: true,
      verifiedByDiscordUserId: true,
      verifiedAt: true,
    },
  });
  return links.some((link) => !strict || isTokenOwnershipProof(link));
}

export async function isDuskMemberEnrolledAt(guildId: string, discordUserId: string, at: Date): Promise<boolean> {
  const enrollment = await findDuskEnrollment(guildId, discordUserId);
  return Boolean(enrollment && enrollment.enrolledAt.getTime() <= at.getTime());
}

/** Apply first-use time and account trust to persisted earning candidates before ledger settlement. */
export async function filterDuskEarningCandidates<T extends {
  discordUserId: string;
  at: Date;
  activityStartAt?: Date;
  bucket: "routine" | "repWork";
}>(guildId: string, candidates: readonly T[]): Promise<T[]> {
  if (candidates.length === 0) return [];
  const enrollments = await prisma.duskGuildEnrollment.findMany({
    where: { guildId },
    select: { identityId: true, enrolledAt: true },
  });
  if (enrollments.length === 0) return [];
  const enrollmentByIdentity = new Map(enrollments.map((row) => [row.identityId, row.enrolledAt]));
  const bindings = await prisma.duskIdentityBinding.findMany({
    where: { identityId: { in: [...enrollmentByIdentity.keys()] } },
    select: { identityId: true, discordUserId: true },
  });
  const enrollmentByUser = new Map(bindings.map((binding) => [binding.discordUserId, enrollmentByIdentity.get(binding.identityId)!]));
  const authority = await getDuskGuildEconomyAuthority(guildId);
  if (authority.source === "unavailable") return [];
  const strict = authority.source === "database" && authority.config.accountEligibility.requireVerifiedAccounts;
  const routineUsers = [...new Set(candidates.filter((candidate) => candidate.bucket === "routine").map((candidate) => candidate.discordUserId))];
  const links = routineUsers.length ? await prisma.playerLink.findMany({
    where: { discordUserId: { in: routineUsers }, verificationStatus: { not: "REVOKED" } },
    select: { playerTag: true, discordUserId: true, verificationStatus: true, verificationMethod: true, verifiedByDiscordUserId: true, verifiedAt: true },
  }) : [];
  const linkedUsers = new Set(links.filter((link) => !strict || isTokenOwnershipProof(link)).map((link) => link.discordUserId!));
  return candidates.filter((candidate) => {
    const enrolledAt = enrollmentByUser.get(candidate.discordUserId);
    if (!enrolledAt || candidate.at.getTime() < enrolledAt.getTime() || (candidate.activityStartAt && candidate.activityStartAt.getTime() < enrolledAt.getTime())) return false;
    return candidate.bucket !== "routine" || linkedUsers.has(candidate.discordUserId);
  });
}
