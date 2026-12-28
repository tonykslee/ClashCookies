import { prisma } from "../prisma";
import { dozzleLog } from "../helper/dozzleLogger";
import { normalizeClashTagWithHash } from "../helper/clashTag";
import { isTokenOwnershipProof, resolveVerifiedOwner } from "./PlayerLinkOwnershipService";
import { parseFwaBaseSwapMetadata } from "./TrackedMessageService";
import { completeArchiveParticipantsForIdentity } from "./war-events/history";
import { findDuskEnrollment } from "./DuskGuildEnrollmentService";
import { activeDuskEligibilityExceptions, type DuskEligibilityException } from "./DuskEligibilityExceptionService";
import {
  duskEligibilityRuleSetting,
  getDuskGuildEconomyAuthority,
  type DuskEligibilityRuleId,
  type DuskGuildEconomyConfig,
} from "./DuskGuildEconomySettings";
import type { DuskMarketEligibility, DuskMarketEligibilityProvider } from "./DuskMarketService";

/**
 * Purchase eligibility from persisted evidence only. A recorded violation makes a member ineligible;
 * anything that cannot be proven is "unavailable", never a pass. Read-only and guild-scoped.
 * A base-swap or base-error request naming the member withholds eligibility only while no reaction from them
 * is stored. Being asked is not held against them, and nothing stored could show a swap or fix without one.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
export const COMPLIANCE_DAYS = 30;
export const TENURE_MONTHS = 2;
/** The longest absence between observations that still counts as continuous membership. */
export const MAX_MEMBERSHIP_GAP_MS = DAY_MS;
/** A newest recorded sync older than this cannot show that no later war is missing. */
export const MAX_SYNC_AGE_MS = 12 * DAY_MS;
/** Preparation plus battle day: a sync older than this must have a finished war. */
const WAR_DURATION_MS = 2 * DAY_MS;
/** CWL sign-up through the last battle day, from the first of the month. */
const CWL_PERIOD_DAYS = 12;
const CWL_ROUNDS = 7;
const TEAM_SIZE_SOURCES = new Set(["war_event_snapshot", "war_log"]);
/** Ownership is read slightly in the past so application and database clocks need not agree exactly. */
const OWNERSHIP_CLOCK_MARGIN_MS = 60 * 1000;

const unavailable = (reason: string): DuskMarketEligibility => ({ status: "unavailable", reason });

/** One unmet requirement. `ruleIds` is empty for safeguards that are not configurable rules. */
export type DuskEligibilityBlocker = {
  ruleIds: DuskEligibilityRuleId[];
  status: "ineligible" | "unavailable";
  reason: string;
};

/** Windows are spelled out only when a guild changed them from the approved defaults. */
const lookback = (days: number | null): string => `${days ?? COMPLIANCE_DAYS} days`;
const reasonFor = (reason: string, days: number | null): string =>
  days === null ? reason : reason.replace("last 30 days", `last ${lookback(days)}`);

export const ELIGIBILITY_REASONS = {
  violation: "A war plan violation is recorded for your accounts in the last 30 days.",
  swapUnacknowledged: "A base-swap request that named you in the last 30 days has no recorded acknowledgment.",
  noVerifiedAccount: "No linked account is currently token-verified as yours without a recent change of owner.",
  noLinkedAccount: "Link a current Clash account with `/link create` to use account-based Dusk rewards.",
  ownershipNotEstablished: "No linked account has a consistent ownership history through the eligibility window.",
  notEnrolled: "Open `/duskit` once to enroll in this server's Duskits economy.",
  tenure: "Two months of continuous alliance membership cannot be confirmed yet.",
  compliancePending: "A recent war for your clan has not finished its compliance check.",
  rosterIncomplete: "The full roster of a recent war cannot be confirmed.",
  timelineIncomplete: "Dusk cannot confirm that every war of the last 30 days is recorded.",
  cwlIncomplete: "The CWL records for the last 30 days are not complete.",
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

type RuleWindow = { enabled: boolean; days: number | null; since: Date };

function ruleWindow(config: DuskGuildEconomyConfig | null, ruleId: DuskEligibilityRuleId, now: Date): RuleWindow {
  const { enabled, days } = duskEligibilityRuleSetting(config, ruleId);
  const tenure = ruleId.endsWith("-tenure");
  const since = days === null && tenure ? subtractUtcMonths(now, TENURE_MONTHS) : new Date(now.getTime() - (days ?? COMPLIANCE_DAYS) * DAY_MS);
  return { enabled, days, since };
}

const earliest = (windows: RuleWindow[], fallback: Date): Date =>
  windows.filter((window) => window.enabled).reduce((found, window) => (window.since < found ? window.since : found), fallback);

/**
 * Which rule sets apply to a member. FWA rules apply unless every account is proven to belong only to
 * non-FWA server clans, so an account with no clan evidence never removes a requirement.
 */
async function memberAudiences(input: { guildId: string; accountTags: string[]; since: Date; now: Date }) {
  const { guildId, accountTags, since, now } = input;
  const [serverClans, tracked] = await Promise.all([
    prisma.guildClan.findMany({ where: { guildId }, select: { clanTag: true, type: true } }),
    prisma.trackedClan.findMany({ select: { tag: true } }),
  ]);
  const registry = new Set(tracked.map((clan) => normalizeClashTagWithHash(clan.tag)));
  const fwaClans = new Set(registry);
  const otherClans = new Set<string>();
  for (const clan of serverClans) {
    if (clan.type === "FWA") fwaClans.add(clan.clanTag);
    else if (!registry.has(clan.clanTag)) otherClans.add(clan.clanTag);
  }
  if (otherClans.size === 0) return { fwaApplies: true, otherApplies: false, fwaClans, otherClans };

  const inWindow = { gte: since, lte: now };
  const [intervals, participation, wars, weeks] = await Promise.all([
    prisma.allianceClanMembershipInterval.findMany({
      where: { guildId, playerTag: { in: accountTags }, OR: [{ endedAt: null }, { endedAt: { gte: since } }] },
      select: { playerTag: true, clanTag: true },
    }),
    prisma.clanWarParticipation.findMany({
      where: { guildId, playerTag: { in: accountTags }, warStartTime: inWindow },
      select: { playerTag: true, clanTag: true },
    }),
    prisma.guildClanWarMember.findMany({
      where: { clanTag: { in: [...otherClans] }, playerTag: { in: accountTags }, warStartTime: inWindow },
      select: { playerTag: true, clanTag: true },
    }),
    prisma.guildClanMemberWeek.findMany({
      where: { clanTag: { in: [...otherClans] }, playerTag: { in: accountTags }, weekStart: inWindow },
      select: { playerTag: true, clanTag: true },
    }),
  ]);
  const seen = [...intervals, ...participation, ...wars, ...weeks];
  const otherTags = new Set(seen.filter((row) => otherClans.has(row.clanTag)).map((row) => row.playerTag));
  const fwaTags = new Set(seen.filter((row) => !otherClans.has(row.clanTag)).map((row) => row.playerTag));
  const fwaApplies = accountTags.some((tag) => fwaTags.has(tag) || !otherTags.has(tag));
  return { fwaApplies, otherApplies: otherTags.size > 0, fwaClans, otherClans };
}

export type DuskEligibilityAudiences = { fwa: boolean; other: boolean };

/**
 * Every unmet requirement, in the order a member should be told about them. A rule the member is excepted
 * from is not evaluated at all, so it can never hide another rule's missing evidence.
 */
async function collectBlockers(
  input: { guildId: string; discordUserId: string },
  now: Date,
  excepted: ReadonlySet<DuskEligibilityRuleId> = new Set(),
  observed: { audiences?: DuskEligibilityAudiences } = {},
): Promise<DuskEligibilityBlocker[]> {
  const { guildId, discordUserId } = input;
  const safeguard = (reason: string): DuskEligibilityBlocker[] => [{ ruleIds: [], status: "unavailable", reason }];
  const enrollment = await findDuskEnrollment(guildId, discordUserId);
  if (!enrollment) return safeguard(ELIGIBILITY_REASONS.notEnrolled);
  const authority = await getDuskGuildEconomyAuthority(guildId);
  if (authority.source === "unavailable") return safeguard(ELIGIBILITY_REASONS.failed);
  const config = authority.source === "database" ? authority.config : null;
  const requireVerified = Boolean(config?.accountEligibility.requireVerifiedAccounts);
  const noAccount = requireVerified ? ELIGIBILITY_REASONS.noVerifiedAccount : ELIGIBILITY_REASONS.noLinkedAccount;
  const window = (ruleId: DuskEligibilityRuleId) => ruleWindow(config, ruleId, now);
  const complianceSince = new Date(now.getTime() - COMPLIANCE_DAYS * DAY_MS);
  // Ownership is an account safeguard: its window never follows a guild's tenure setting.
  const ownershipSince = subtractUtcMonths(now, TENURE_MONTHS);
  const historySince = earliest([window("fwa-compliance"), window("fwa-attacks"), window("other-attacks")], complianceSince);
  const binding = await prisma.duskIdentityBinding.findUnique({ where: { discordUserId } });
  const identityId = binding?.identityId ?? null;
  const tags = await complianceTags(discordUserId, identityId, historySince);
  const accountTags = [...new Set(tags.all.map(normalizeClashTagWithHash).filter(Boolean))];
  if (accountTags.length === 0) return safeguard(noAccount);

  const tenureSince = earliest([window("fwa-tenure"), window("other-tenure")], ownershipSince);
  const audiences = await memberAudiences({ guildId, accountTags, since: earliest([window("fwa-compliance")], tenureSince), now });
  observed.audiences = { fwa: audiences.fwaApplies, other: audiences.otherApplies };
  const applies = (ruleId: DuskEligibilityRuleId) => {
    if (excepted.has(ruleId)) return null;
    const found = window(ruleId);
    const audience = ruleId.startsWith("fwa-") ? audiences.fwaApplies : audiences.otherApplies;
    return audience && found.enabled ? found : null;
  };
  const blockers: DuskEligibilityBlocker[] = [];
  const block = (ruleIds: DuskEligibilityRuleId[], reason: string, status: DuskEligibilityBlocker["status"] = "unavailable") =>
    blockers.push({ ruleIds, status, reason });

  // A recorded violation is decisive, so it is reported even when other evidence is incomplete.
  const compliance = applies("fwa-compliance");
  if (compliance) {
    const violation = await prisma.warPlanViolation.findFirst({
      where: {
        playerTag: { in: accountTags },
        evaluation: { is: { guildId, warHistory: { is: { warEndTime: { gte: compliance.since } } } } },
      },
      select: { id: true },
    });
    if (violation) block(["fwa-compliance"], reasonFor(ELIGIBILITY_REASONS.violation, compliance.days), "ineligible");
  }

  if (!identityId) return [...blockers, ...safeguard(ELIGIBILITY_REASONS.noVerifiedAccount)];
  const eligibleCurrent: string[] = [];
  for (const playerTag of tags.current) {
    if (await isCurrentlyOwned({ playerTag, identityId, since: ownershipSince, now, requireVerified })) {
      eligibleCurrent.push(normalizeClashTagWithHash(playerTag));
    }
  }
  if (eligibleCurrent.length === 0) {
    return [...blockers, ...safeguard(requireVerified ? ELIGIBILITY_REASONS.noVerifiedAccount : ELIGIBILITY_REASONS.ownershipNotEstablished)];
  }

  const intervals = await prisma.allianceClanMembershipInterval.findMany({
    where: {
      guildId,
      playerTag: { in: accountTags },
      OR: [{ endedAt: null }, { endedAt: { gte: earliest([window("fwa-attacks"), window("other-attacks")], tenureSince) } }],
    },
  });
  // Tenure belongs to one account; two shorter histories are never joined into one.
  const untenured = (["fwa-tenure", "other-tenure"] as const).filter((ruleId) => {
    const rule = applies(ruleId);
    return rule && !eligibleCurrent.some((tag) =>
      hasContinuousMembership(intervals.filter((row) => row.playerTag === tag), rule.since, now),
    );
  });
  if (untenured.length > 0) {
    const days = Math.max(0, ...untenured.map((ruleId) => window(ruleId).days ?? 0));
    block([...untenured], days === 0 ? ELIGIBILITY_REASONS.tenure : `${days} days of continuous alliance membership cannot be confirmed yet.`);
  }

  const baseAck = applies("fwa-base-ack");
  if (baseAck) {
    const swap = await evaluateBaseSwapRequests({ guildId, discordUserId, since: baseAck.since });
    if (swap) block(["fwa-base-ack"], reasonFor(swap, baseAck.days));
  }

  const attacks = applies("fwa-attacks");
  if (compliance || attacks) {
    const wars = await evaluateWars({ guildId, accountTags, intervals, compliance, attacks, audiences, now });
    blockers.push(...wars);
  }
  const otherAttacks = applies("other-attacks");
  if (otherAttacks) {
    blockers.push(...(await evaluateServerClanWars({ accountTags, clanTags: [...audiences.otherClans], rule: otherAttacks, now })));
  }
  return blockers;
}

/** Required attacks in non-FWA server clans, from that clan's own recorded wars and CWL rounds. */
async function evaluateServerClanWars(input: { accountTags: string[]; clanTags: string[]; rule: RuleWindow; now: Date }): Promise<DuskEligibilityBlocker[]> {
  const { accountTags, clanTags, rule, now } = input;
  const blocker = (reason: string): DuskEligibilityBlocker => ({ ruleIds: ["other-attacks"], status: "unavailable", reason: reasonFor(reason, rule.days) });
  const members = await prisma.guildClanWarMember.findMany({
    where: { clanTag: { in: clanTags }, playerTag: { in: accountTags }, warStartTime: { gte: new Date(rule.since.getTime() - 3 * DAY_MS) } },
    select: { clanTag: true, warStartTime: true, playerTag: true },
  });
  const cwl = await prisma.cwlRoundMemberHistory.findMany({
    where: { playerTag: { in: accountTags }, subbedIn: true, round: { is: { clanTag: { in: clanTags }, endTime: { gte: rule.since, lte: now } } } },
    select: { attacksUsed: true, attacksAvailable: true },
  });
  if (cwl.some((row) => row.attacksUsed < row.attacksAvailable)) return [blocker(ELIGIBILITY_REASONS.missedAttack)];
  if (members.length === 0) return cwl.length > 0 ? [] : [blocker(ELIGIBILITY_REASONS.noWarEvidence)];

  const keys = members.map((row) => ({ clanTag: row.clanTag, warStartTime: row.warStartTime }));
  const [wars, attacks] = await Promise.all([
    prisma.guildClanWar.findMany({ where: { OR: keys } }),
    prisma.guildClanWarAttack.findMany({ where: { OR: keys, playerTag: { in: accountTags } }, select: { clanTag: true, warStartTime: true, playerTag: true } }),
  ]);
  let examined = cwl.length;
  for (const member of members) {
    const same = (row: { clanTag: string; warStartTime: Date }) => row.clanTag === member.clanTag && row.warStartTime.getTime() === member.warStartTime.getTime();
    const war = wars.find(same);
    if (!war) return [blocker(ELIGIBILITY_REASONS.rosterIncomplete)];
    if (war.warEndTime > now || war.warEndTime < rule.since) continue;
    // A war whose end was never observed may hide later attacks or a missed one.
    if (war.state !== "warEnded") return [blocker(ELIGIBILITY_REASONS.compliancePending)];
    const used = attacks.filter((row) => same(row) && row.playerTag === member.playerTag).length;
    if (used < war.attacksPerMember) return [blocker(ELIGIBILITY_REASONS.missedAttack)];
    examined += 1;
  }
  return examined > 0 ? [] : [blocker(ELIGIBILITY_REASONS.noWarEvidence)];
}

async function evaluateEvidence(
  input: { guildId: string; discordUserId: string },
  now: Date,
): Promise<DuskMarketEligibility> {
  const excepted = await activeDuskEligibilityExceptions(input.guildId, input.discordUserId);
  const blockers = await collectBlockers(input, now, new Set(excepted.keys()));
  return verdictOf(blockers);
}

/** A proven violation outranks anything that merely could not be shown. */
function verdictOf(blockers: DuskEligibilityBlocker[]): DuskMarketEligibility {
  const first = blockers.find((row) => row.status === "ineligible") ?? blockers[0];
  return first ? { status: first.status, reason: first.reason } : { status: "eligible" };
}

export type DuskMemberEligibilityReview = {
  verdict: DuskMarketEligibility;
  /** Unmet requirements on the evidence alone, ignoring exceptions. */
  actual: DuskEligibilityBlocker[];
  /** Unmet requirements after this member's exceptions: what the Market acts on. */
  remaining: DuskEligibilityBlocker[];
  exceptions: Map<DuskEligibilityRuleId, DuskEligibilityException>;
  /** Null when a safeguard stopped the check before the member's clans were read. */
  audiences: DuskEligibilityAudiences | null;
};

/** Administrator view: actual compliance and exceptions side by side. Read-only; throws when it cannot read. */
export async function reviewDuskMemberEligibility(
  input: { guildId: string; discordUserId: string },
  now: Date = new Date(),
): Promise<DuskMemberEligibilityReview> {
  const observed: { audiences?: DuskEligibilityAudiences } = {};
  const exceptions = await activeDuskEligibilityExceptions(input.guildId, input.discordUserId);
  const actual = await collectBlockers(input, now, new Set(), observed);
  const remaining = exceptions.size ? await collectBlockers(input, now, new Set(exceptions.keys())) : actual;
  return { verdict: verdictOf(remaining), actual, remaining, exceptions, audiences: observed.audiences ?? null };
}

/**
 * A request is one account in one section of one war's posts, so a reaction on any of them answers it and a
 * repost does not reopen it. A post without a war identity stands alone. Every stored post counts, whatever
 * its status now, and one that cannot be read counts as unanswered.
 */
async function evaluateBaseSwapRequests(input: {
  guildId: string;
  discordUserId: string;
  since: Date;
}): Promise<string | null> {
  const { guildId, discordUserId, since } = input;
  const posts = await prisma.trackedMessage.findMany({
    where: {
      guildId,
      featureType: "FWA_BASE_SWAP",
      createdAt: { gte: since },
      metadata: { path: ["entries"], array_contains: [{ discordUserId }] },
    },
    select: { messageId: true, referenceId: true, clanTag: true, metadata: true },
  });
  if (posts.length === 0) return null;

  // The stored first reaction survives a failed Discord edit, which leaves the post's own flag unset.
  const reactions = await prisma.fwaBaseSwapAcknowledgment.findMany({
    where: { guildId, discordUserId, postKey: { in: posts.map((post) => post.referenceId ?? post.messageId) } },
    select: { postKey: true, playerTag: true, section: true },
  });
  const reacted = new Set(reactions.map((row) => `${row.postKey}|${row.playerTag}|${row.section}`));

  const answered = new Map<string, boolean>();
  for (const post of posts) {
    const metadata = parseFwaBaseSwapMetadata(post.metadata);
    const named = metadata?.entries.filter((entry) => entry.discordUserId === discordUserId) ?? [];
    // The parser drops entries it cannot read, so fewer than the post stores means one of theirs was lost.
    const stored = (post.metadata as { entries: Array<{ discordUserId?: unknown } | null> }).entries.filter(
      (entry) => entry?.discordUserId === discordUserId,
    );
    if (!metadata || named.length < stored.length) return ELIGIBILITY_REASONS.swapUnacknowledged;
    const postKey = post.referenceId ?? post.messageId;
    const war = metadata.warStartTimeIso && post.clanTag
      ? `${metadata.clanKind}|${post.clanTag}|${metadata.warStartTimeIso}`
      : postKey;
    for (const entry of named) {
      const playerTag = normalizeClashTagWithHash(entry.playerTag);
      const request = `${war}|${playerTag}|${entry.section}`;
      const acknowledged = entry.acknowledged || reacted.has(`${postKey}|${playerTag}|${entry.section}`);
      answered.set(request, acknowledged || (answered.get(request) ?? false));
    }
  }
  return [...answered.values()].every(Boolean) ? null : ELIGIBILITY_REASONS.swapUnacknowledged;
}

/**
 * Token-proven now, and no other member is known to have held the account inside the tenure window.
 * Ownership history need not reach back that far; time before it is not evidence of a transfer.
 */
async function isCurrentlyOwned(input: {
  playerTag: string;
  identityId: string;
  since: Date;
  now: Date;
  requireVerified: boolean;
}): Promise<boolean> {
  const link = await prisma.playerLink.findUnique({ where: { playerTag: input.playerTag } });
  if (!link || link.verificationStatus === "REVOKED" || (input.requireVerified && !isTokenOwnershipProof(link))) return false;
  const at = new Date(input.now.getTime() - OWNERSHIP_CLOCK_MARGIN_MS);
  const owner = await resolveVerifiedOwner({ playerTag: input.playerTag, from: at, to: at, ownershipMode: input.requireVerified ? "verified" : "linked" });
  if (owner.status !== "KNOWN" || owner.identityId !== input.identityId) return false;

  const events = await prisma.playerLinkOwnershipEvent.findMany({
    where: { playerTag: input.playerTag },
    orderBy: { id: "asc" },
    select: { ownerIdentityId: true, recordedAt: true },
  });
  const lastOther = events.reduce(
    (found, event, index) =>
      event.ownerIdentityId !== null && event.ownerIdentityId !== input.identityId ? index : found,
    -1,
  );
  if (lastOther < 0) return true;
  const acquired = events.slice(lastOther + 1).find((event) => event.ownerIdentityId === input.identityId);
  return Boolean(acquired && acquired.recordedAt <= input.since);
}

type WarsInput = {
  guildId: string;
  accountTags: string[];
  intervals: ObservedInterval[];
  compliance: RuleWindow | null;
  attacks: RuleWindow | null;
  audiences: { fwaClans: Set<string>; otherClans: Set<string> };
  now: Date;
};

const residedAt = (row: ObservedInterval, from: Date, to: Date): boolean =>
  row.firstObservedAt <= to && (row.endedAt === null || row.endedAt >= from);

/** Every finished FWA war and CWL round these accounts could have been in must have complete evidence. */
async function evaluateWars(input: WarsInput): Promise<DuskEligibilityBlocker[]> {
  const { guildId, accountTags, intervals, compliance, attacks, audiences, now } = input;
  const { fwaClans, otherClans } = audiences;
  // Missing evidence blocks every enabled rule that would have relied on it.
  const evidenceRules: DuskEligibilityRuleId[] = [...(compliance ? ["fwa-compliance" as const] : []), ...(attacks ? ["fwa-attacks" as const] : [])];
  const windows = [compliance, attacks].filter((row): row is RuleWindow => row !== null);
  const since = windows.reduce((found, row) => (row.since < found ? row.since : found), windows[0]!.since);
  const days = windows.find((row) => row.since === since)!.days;
  const missing = (reason: string): DuskEligibilityBlocker[] => [{ ruleIds: evidenceRules, status: "unavailable", reason: reasonFor(reason, days) }];
  const missed = (): DuskEligibilityBlocker[] => [{ ruleIds: ["fwa-attacks"], status: "unavailable", reason: reasonFor(ELIGIBILITY_REASONS.missedAttack, attacks!.days) }];

  const ended = { gte: since, lte: now };
  const participation = (await prisma.clanWarParticipation.findMany({
    where: { guildId, playerTag: { in: accountTags }, warStartTime: { gte: new Date(since.getTime() - 3 * DAY_MS) } },
    select: { warId: true, clanTag: true, warStartTime: true, warEndTime: true, attacksMissed: true },
  })).filter((row) => !otherClans.has(row.clanTag));
  const recent = participation.filter((row) => (row.warEndTime ?? row.warStartTime) >= since);
  if (attacks) {
    if (recent.some((row) => row.attacksMissed > 0 && (row.warEndTime ?? row.warStartTime) >= attacks.since)) return missed();
    const missedCwl = await prisma.cwlRoundMemberHistory.findMany({
      where: {
        playerTag: { in: accountTags },
        subbedIn: true,
        round: { is: { endTime: { gte: attacks.since, lte: now }, ...(otherClans.size ? { clanTag: { notIn: [...otherClans] } } : {}) } },
      },
      select: { attacksUsed: true, attacksAvailable: true },
    });
    if (missedCwl.some((row) => row.attacksUsed < row.attacksAvailable)) return missed();
  }

  const resided = intervals.filter((row) => !otherClans.has(row.clanTag) && residedAt(row, since, now));
  const clanTags = [...new Set(resided.map((row) => row.clanTag))];

  const history = await prisma.clanWarHistory.findMany({
    where: {
      warEndTime: ended,
      OR: [
        { clanTag: { in: clanTags } },
        { warId: { in: recent.map((row) => Number(row.warId)).filter(Number.isSafeInteger) } },
      ],
    },
  });
  const playedWarIds = new Set(recent.map((row) => row.warId));
  const relevant = history.filter(
    (war) =>
      playedWarIds.has(String(war.warId)) ||
      resided.some((row) => row.clanTag === war.clanTag && residedAt(row, war.warStartTime, war.warEndTime!)),
  );

  const timeline = await evaluateTimeline({ guildId, since, now, resided, fwaClans });
  if (timeline) return missing(timeline);
  if (attacks) {
    const cwl = await evaluateCwl({ since: attacks.since, now, resided, fwaClans });
    if (cwl) return missing(cwl);
  }
  if (relevant.length === 0) return missing(ELIGIBILITY_REASONS.noWarEvidence);
  // Every recorded participation must belong to a war that can be examined.
  const known = new Set(history.map((war) => String(war.warId)));
  if ([...playedWarIds].some((warId) => !known.has(warId))) return missing(ELIGIBILITY_REASONS.rosterIncomplete);

  const warIds = relevant.map((war) => String(war.warId));
  const [archives, rosters, evaluations] = await Promise.all([
    prisma.warLookup.findMany({ where: { warId: { in: warIds } } }),
    prisma.clanWarParticipation.findMany({
      where: { guildId, warId: { in: warIds } },
      select: { warId: true, clanTag: true, playerTag: true },
    }),
    prisma.warPlanComplianceEvaluation.findMany({
      where: { guildId, status: "COMPLETED", completedAt: { not: null }, warId: { in: relevant.map((war) => war.warId) } },
      select: { warId: true },
    }),
  ]);
  const evaluated = new Set(evaluations.map((row) => row.warId));
  for (const war of relevant) {
    const archive = archives.find((row) => row.warId === String(war.warId));
    const roster = rosters.filter((row) => row.warId === String(war.warId) && row.clanTag === war.clanTag);
    if (!hasCompleteRoster(war, archive?.payload, roster.map((row) => row.playerTag))) {
      return missing(ELIGIBILITY_REASONS.rosterIncomplete);
    }
    if (war.matchType === null) return missing(ELIGIBILITY_REASONS.compliancePending);
    if (compliance && war.warEndTime! >= compliance.since && war.matchType === "FWA" && !evaluated.has(war.warId)) {
      return [{ ruleIds: ["fwa-compliance"], status: "unavailable", reason: ELIGIBILITY_REASONS.compliancePending }];
    }
  }
  return [];
}

/**
 * The archive must name this exact war, state an authoritative team size, list that many members, and
 * agree with the guild's participation rows. Participation rows alone never prove a roster.
 */
export function hasCompleteRoster(
  war: { warId: number; clanTag: string; opponentTag: string | null; warStartTime: Date },
  payload: unknown,
  participantTags: string[],
): boolean {
  const meta = (payload as { warMeta?: { teamSize?: unknown; teamSizeSource?: unknown } } | null | undefined)?.warMeta;
  const teamSize = meta?.teamSize;
  if (typeof teamSize !== "number" || !Number.isInteger(teamSize) || teamSize <= 0) return false;
  if (!TEAM_SIZE_SOURCES.has(String(meta?.teamSizeSource))) return false;
  const archived = completeArchiveParticipantsForIdentity({
    payload,
    warId: war.warId,
    clanTag: war.clanTag,
    opponentTag: war.opponentTag ?? "",
    warStartTime: war.warStartTime,
  });
  if (!archived || archived.length !== teamSize) return false;
  const stored = new Set(participantTags.map(normalizeClashTagWithHash));
  return stored.size === archived.length && archived.every((tag) => stored.has(tag));
}

/**
 * The guild's numbered syncs must run without a gap from before the window to nearly now, and each FWA
 * clan the member was in must have a recorded war for each sync in it.
 */
async function evaluateTimeline(input: {
  guildId: string;
  since: Date;
  now: Date;
  resided: ObservedInterval[];
  fwaClans: Set<string>;
}): Promise<string | null> {
  const { guildId, since, now, resided, fwaClans } = input;
  const anchor = await prisma.syncCycle.findFirst({
    where: { guildId, syncTime: { lte: since } },
    orderBy: { syncTime: "desc" },
  });
  if (!anchor) return ELIGIBILITY_REASONS.timelineIncomplete;
  const syncs = await prisma.syncCycle.findMany({
    where: { guildId, syncTime: { gte: anchor.syncTime, lte: now } },
    orderBy: { syncTime: "asc" },
  });
  const contiguous = syncs.every((sync, index) => sync.syncNumber === anchor.syncNumber + index);
  if (!contiguous || now.getTime() - syncs.at(-1)!.syncTime.getTime() > MAX_SYNC_AGE_MS) {
    return ELIGIBILITY_REASONS.timelineIncomplete;
  }

  const due = syncs.filter(
    (sync) =>
      sync.syncTime.getTime() >= since.getTime() - WAR_DURATION_MS &&
      sync.syncTime.getTime() <= now.getTime() - WAR_DURATION_MS,
  );
  const required = due.flatMap((sync) =>
    [
      ...new Set(
        resided
          .filter((row) => fwaClans.has(row.clanTag) && residedAt(row, sync.syncTime, sync.syncTime))
          .map((row) => row.clanTag),
      ),
    ].map((clanTag) => ({ clanTag, syncNumber: sync.syncNumber })),
  );
  if (required.length === 0) return null;
  const wars = await prisma.clanWarHistory.findMany({
    where: { OR: required },
    select: { clanTag: true, syncNumber: true },
  });
  const recorded = new Set(wars.map((war) => `${war.clanTag}|${war.syncNumber}`));
  return required.every((war) => recorded.has(`${war.clanTag}|${war.syncNumber}`))
    ? null
    : ELIGIBILITY_REASONS.timelineIncomplete;
}

/** For each CWL the window touches, the member's CWL clans need every finished round with a full lineup. */
async function evaluateCwl(input: {
  since: Date;
  now: Date;
  resided: ObservedInterval[];
  fwaClans: Set<string>;
}): Promise<string | null> {
  const { since, now, resided, fwaClans } = input;
  for (
    let start = new Date(Date.UTC(since.getUTCFullYear(), since.getUTCMonth(), 1));
    start <= now;
    start = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1))
  ) {
    const end = new Date(start.getTime() + CWL_PERIOD_DAYS * DAY_MS);
    if (end < since) continue;
    const season = start.toISOString().slice(0, 7);
    const registry = await prisma.cwlTrackedClan.findMany({ where: { season }, select: { tag: true } });
    // With no registry there is no way to tell which clans had CWL obligations.
    if (registry.length === 0) return ELIGIBILITY_REASONS.cwlIncomplete;
    const cwlClans = new Set(registry.map((clan) => normalizeClashTagWithHash(clan.tag)));
    const clans = new Set(resided.filter((row) => residedAt(row, start, end)).map((row) => row.clanTag));
    for (const clanTag of clans) {
      if (!cwlClans.has(clanTag)) {
        if (fwaClans.has(clanTag)) continue;
        return ELIGIBILITY_REASONS.cwlIncomplete;
      }
      const rounds = await prisma.cwlRoundHistory.findMany({
        where: { season, clanTag },
        include: { members: { where: { subbedIn: true }, select: { playerTag: true } } },
      });
      const finished = rounds.filter((round) => round.endTime && round.endTime <= now);
      const days = new Set(finished.map((round) => round.roundDay));
      const expected = end <= now ? CWL_ROUNDS : Math.max(0, ...days);
      const complete =
        days.size >= expected &&
        finished.every((round) => round.teamSize !== null && round.members.length === round.teamSize);
      if (!complete) return ELIGIBILITY_REASONS.cwlIncomplete;
    }
  }
  return null;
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
