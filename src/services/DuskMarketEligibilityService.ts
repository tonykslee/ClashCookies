import { prisma } from "../prisma";
import { dozzleLog } from "../helper/dozzleLogger";
import { normalizeClashTagWithHash } from "../helper/clashTag";
import { resolveVerifiedOwner } from "./PlayerLinkOwnershipService";
import type { DuskMarketEligibility, DuskMarketEligibilityProvider } from "./DuskMarketService";

/**
 * Purchase eligibility from persisted evidence only. A recorded violation makes a member ineligible;
 * anything that cannot be proven is "unavailable", never a pass. Read-only and guild-scoped.
 * Not checked: base-swap prompts and flagged base errors, which have no timestamped evidence.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
export const COMPLIANCE_DAYS = 30;
export const TENURE_MONTHS = 2;
/** The longest absence between observations that still counts as continuous membership. */
export const MAX_MEMBERSHIP_GAP_MS = DAY_MS;
/** Ownership is read slightly in the past so application and database clocks need not agree exactly. */
const OWNERSHIP_CLOCK_MARGIN_MS = 60 * 1000;

const unavailable = (reason: string): DuskMarketEligibility => ({ status: "unavailable", reason });

export const ELIGIBILITY_REASONS = {
  violation: "A war plan violation is recorded for your accounts in the last 30 days.",
  noVerifiedAccount: "No linked account has been verified as yours for the last two months.",
  tenure: "Two months of continuous alliance membership cannot be confirmed yet.",
  compliancePending: "A recent war for your clan has not finished its compliance check.",
  missedAttack: "Dusk cannot confirm that every attack required of you in the last 30 days was completed.",
  noWarEvidence: "There is no finished war evidence for your clans in the last 30 days.",
  failed: "Eligibility could not be checked just now.",
} as const;

export function subtractUtcMonths(date: Date, months: number): Date {
  const result = new Date(date.getTime());
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() - months);
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, lastDay));
  return result;
}

type ObservedInterval = {
  clanTag: string;
  playerTag: string;
  firstObservedAt: Date;
  lastObservedAt: Date;
  endedAt: Date | null;
  endReason: string | null;
};

/** A transfer ends where the next clan begins; a departure is only known up to the last sighting. */
const seenUntil = (row: ObservedInterval): number =>
  (row.endReason === "TRANSFERRED" && row.endedAt ? row.endedAt : row.lastObservedAt).getTime();

/** True when observed membership runs from `since` or earlier up to now without an unexplained gap. */
export function hasContinuousMembership(intervals: ObservedInterval[], since: Date, now: Date): boolean {
  let start = Number.NaN;
  let end = Number.NEGATIVE_INFINITY;
  for (const row of [...intervals].sort((a, b) => a.firstObservedAt.getTime() - b.firstObservedAt.getTime())) {
    if (row.firstObservedAt.getTime() - end > MAX_MEMBERSHIP_GAP_MS) start = row.firstObservedAt.getTime();
    end = Math.max(end, seenUntil(row));
  }
  return start <= since.getTime() && now.getTime() - end <= MAX_MEMBERSHIP_GAP_MS;
}

/** Accounts linked now, plus any this identity held during the compliance window, so unlinking hides nothing. */
async function complianceTags(discordUserId: string, identityId: string | null, since: Date) {
  const links = await prisma.playerLink.findMany({
    where: { discordUserId, verificationStatus: { not: "REVOKED" } },
    select: { playerTag: true },
  });
  const current = links.map((link) => link.playerTag);
  const held = identityId
    ? await prisma.playerLinkOwnershipEvent.findMany({
        where: { ownerIdentityId: identityId },
        select: { playerTag: true },
        distinct: ["playerTag"],
      })
    : [];
  const former = held.map((event) => event.playerTag).filter((tag) => !current.includes(tag));
  if (former.length === 0) return { current, all: current };

  const events = await prisma.playerLinkOwnershipEvent.findMany({
    where: { playerTag: { in: former } },
    orderBy: { id: "asc" },
    select: { playerTag: true, ownerIdentityId: true, recordedAt: true },
  });
  const heldInWindow = former.filter((tag) => {
    const history = events.filter((event) => event.playerTag === tag);
    const atStart = history.filter((event) => event.recordedAt <= since).at(-1);
    return (
      atStart?.ownerIdentityId === identityId ||
      history.some((event) => event.recordedAt > since && event.ownerIdentityId === identityId)
    );
  });
  return { current, all: [...current, ...heldInWindow] };
}

async function evaluateEvidence(
  input: { guildId: string; discordUserId: string },
  now: Date,
): Promise<DuskMarketEligibility> {
  const { guildId, discordUserId } = input;
  const complianceSince = new Date(now.getTime() - COMPLIANCE_DAYS * DAY_MS);
  const tenureSince = subtractUtcMonths(now, TENURE_MONTHS);
  const binding = await prisma.duskIdentityBinding.findUnique({ where: { discordUserId } });
  const identityId = binding?.identityId ?? null;
  const tags = await complianceTags(discordUserId, identityId, complianceSince);
  const accountTags = [...new Set(tags.all.map(normalizeClashTagWithHash).filter(Boolean))];
  if (accountTags.length === 0) return unavailable(ELIGIBILITY_REASONS.noVerifiedAccount);

  // A recorded violation is decisive, so it is reported even when other evidence is incomplete.
  const violation = await prisma.warPlanViolation.findFirst({
    where: {
      playerTag: { in: accountTags },
      evaluation: { is: { guildId, warHistory: { is: { warEndTime: { gte: complianceSince } } } } },
    },
    select: { id: true },
  });
  if (violation) return { status: "ineligible", reason: ELIGIBILITY_REASONS.violation };

  const verified: string[] = [];
  const ownedUntil = new Date(now.getTime() - OWNERSHIP_CLOCK_MARGIN_MS);
  for (const playerTag of tags.current) {
    const owner = await resolveVerifiedOwner({ playerTag, from: tenureSince, to: ownedUntil });
    if (owner.status === "KNOWN" && owner.identityId === identityId) {
      verified.push(normalizeClashTagWithHash(playerTag));
    }
  }
  if (verified.length === 0) return unavailable(ELIGIBILITY_REASONS.noVerifiedAccount);

  const intervals = await prisma.allianceClanMembershipInterval.findMany({
    where: {
      guildId,
      playerTag: { in: accountTags },
      OR: [{ endedAt: null }, { endedAt: { gte: tenureSince } }],
    },
  });
  const verifiedIntervals = intervals.filter((row) => verified.includes(row.playerTag));
  if (!hasContinuousMembership(verifiedIntervals, tenureSince, now)) return unavailable(ELIGIBILITY_REASONS.tenure);

  return evaluateWars({ guildId, accountTags, intervals, since: complianceSince, now });
}

/** Every finished war these accounts could have been in must have complete evidence. */
async function evaluateWars(input: {
  guildId: string;
  accountTags: string[];
  intervals: ObservedInterval[];
  since: Date;
  now: Date;
}): Promise<DuskMarketEligibility> {
  const { guildId, accountTags, intervals, since, now } = input;
  const ended = { gte: since, lte: now };
  const participation = await prisma.clanWarParticipation.findMany({
    where: { guildId, playerTag: { in: accountTags }, warStartTime: { gte: new Date(since.getTime() - 3 * DAY_MS) } },
    select: { warId: true, warStartTime: true, warEndTime: true, attacksMissed: true },
  });
  const recent = participation.filter((row) => (row.warEndTime ?? row.warStartTime) >= since);
  if (recent.some((row) => row.attacksMissed > 0)) return unavailable(ELIGIBILITY_REASONS.missedAttack);

  const missedCwl = await prisma.cwlRoundMemberHistory.findMany({
    where: { playerTag: { in: accountTags }, subbedIn: true, round: { is: { endTime: ended } } },
    select: { attacksUsed: true, attacksAvailable: true },
  });
  if (missedCwl.some((row) => row.attacksUsed < row.attacksAvailable)) {
    return unavailable(ELIGIBILITY_REASONS.missedAttack);
  }

  const history = await prisma.clanWarHistory.findMany({
    where: {
      warEndTime: ended,
      OR: [
        { clanTag: { in: [...new Set(intervals.map((row) => row.clanTag))] } },
        { warId: { in: recent.map((row) => Number(row.warId)).filter(Number.isSafeInteger) } },
      ],
    },
    select: { warId: true, clanTag: true, matchType: true, warStartTime: true, warEndTime: true },
  });
  const playedWarIds = new Set(recent.map((row) => row.warId));
  const relevant = history.filter(
    (war) =>
      playedWarIds.has(String(war.warId)) ||
      intervals.some(
        (row) =>
          row.clanTag === war.clanTag &&
          row.firstObservedAt <= war.warEndTime! &&
          (row.endedAt === null || row.endedAt >= war.warStartTime),
      ),
  );
  if (relevant.length === 0) return unavailable(ELIGIBILITY_REASONS.noWarEvidence);

  // A war without any roster rows cannot show whether these accounts were in it.
  const rostered = await prisma.clanWarParticipation.findMany({
    where: { guildId, warId: { in: relevant.map((war) => String(war.warId)) } },
    select: { warId: true },
    distinct: ["warId"],
  });
  const evaluations = await prisma.warPlanComplianceEvaluation.findMany({
    where: { guildId, status: "COMPLETED", warId: { in: relevant.map((war) => war.warId) } },
    select: { warId: true },
  });
  const withRoster = new Set(rostered.map((row) => row.warId));
  const evaluated = new Set(evaluations.map((row) => row.warId));
  const incomplete = relevant.some(
    (war) =>
      war.matchType === null ||
      !withRoster.has(String(war.warId)) ||
      (war.matchType === "FWA" && !evaluated.has(war.warId)),
  );
  return incomplete ? unavailable(ELIGIBILITY_REASONS.compliancePending) : { status: "eligible" };
}

export function createDuskMarketEligibilityProvider(
  options: { now?: () => Date } = {},
): DuskMarketEligibilityProvider {
  return {
    async evaluate(input) {
      try {
        return await evaluateEvidence(input, options.now?.() ?? new Date());
      } catch (error) {
        dozzleLog.error(
          `[dusk-market] eligibility_failed error=${error instanceof Error ? error.name : "unknown"}`,
        );
        return unavailable(ELIGIBILITY_REASONS.failed);
      }
    },
  };
}

export const duskMarketEligibilityProvider = createDuskMarketEligibilityProvider();
