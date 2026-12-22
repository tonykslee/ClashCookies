import { RepWorkActivityType } from "@prisma/client";

import { normalizeClashTagWithHash } from "../helper/clashTag";
import { prisma } from "../prisma";
import { classifyFwaRepWorkEvent } from "./duskHistoricalEarningsSimulation";
import { resolveVerifiedOwner } from "./PlayerLinkOwnershipService";

const MAX_PARTICIPATION_ROWS = 20_000;
const MAX_REP_EVENTS = 10_000;
/** How far before the window a rep action's first occurrence is looked up, to reject later repeats. */
const REP_REPEAT_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

/** One member's proven participation in one sync where every proven account was compliant. */
export type CompliantWarEvidence = {
  identityId: string;
  syncNumber: number;
  at: Date;
};

export type RepActionEvidence = {
  eventId: string;
  discordUserId: string;
  action: "MAIL_SENT" | "BASE_SWAP_POSTED";
  at: Date;
};

/**
 * Purpose: compliant FWA wars in `[from, to)`. Every gap withholds value: no sync number, an
 * evaluation that is not COMPLETED, an unproven owner, a missed attack or any violation.
 */
export async function loadCompliantWarEvidence(input: {
  guildId: string;
  from: Date;
  to: Date;
  playerTags?: readonly string[];
}): Promise<CompliantWarEvidence[]> {
  const rows = await prisma.clanWarParticipation.findMany({
    where: {
      guildId: input.guildId,
      matchType: "FWA",
      warEndTime: { gte: input.from, lt: input.to },
      ...(input.playerTags ? { playerTag: { in: [...input.playerTags] } } : {}),
    },
    select: { warId: true, clanTag: true, playerTag: true, attacksUsed: true, attacksMissed: true },
    orderBy: [{ warEndTime: "asc" }, { id: "asc" }],
    take: MAX_PARTICIPATION_ROWS + 1,
  });
  if (rows.length > MAX_PARTICIPATION_ROWS) throw new Error("Dusk war evidence exceeds its bounded row limit.");
  if (rows.length === 0) return [];

  // Only accounts that were ever token-proven can resolve to an owner, so others are not looked up.
  const proven = new Set(
    (
      await prisma.playerLinkOwnershipEvent.findMany({
        where: { playerTag: { in: [...new Set(rows.map((row) => normalizeClashTagWithHash(row.playerTag)))] }, ownerProven: true },
        select: { playerTag: true },
        distinct: ["playerTag"],
      })
    ).map((event) => event.playerTag),
  );
  const candidates = rows.filter((row) => proven.has(normalizeClashTagWithHash(row.playerTag)));
  if (candidates.length === 0) return [];

  const warIds = [...new Set(candidates.map((row) => Number(row.warId)).filter(Number.isSafeInteger))];
  const [wars, evaluations] = await Promise.all([
    prisma.clanWarHistory.findMany({
      where: { warId: { in: warIds } },
      select: { warId: true, syncNumber: true, matchType: true, clanTag: true, warStartTime: true, warEndTime: true },
    }),
    prisma.warPlanComplianceEvaluation.findMany({
      where: { guildId: input.guildId, warId: { in: warIds } },
      select: { warId: true, status: true, matchType: true, violations: { select: { playerTag: true } } },
    }),
  ]);
  const warById = new Map(wars.map((war) => [String(war.warId), war]));
  const evaluationById = new Map(evaluations.map((evaluation) => [String(evaluation.warId), evaluation]));

  // One member and sync at a time: a bad or unfinished war on any proven account withholds that sync,
  // so extra accounts can add neither a second reward nor a way around a violation.
  const bySync = new Map<string, CompliantWarEvidence & { clean: boolean }>();
  for (const row of candidates) {
    const war = warById.get(row.warId);
    if (!war?.warEndTime || war.syncNumber === null || war.matchType !== "FWA") continue;
    if (normalizeClashTagWithHash(war.clanTag) !== normalizeClashTagWithHash(row.clanTag)) continue;
    const owner = await resolveVerifiedOwner({ playerTag: row.playerTag, from: war.warStartTime, to: war.warEndTime });
    if (owner.status !== "KNOWN") continue;
    const evaluation = evaluationById.get(row.warId);
    const tag = normalizeClashTagWithHash(row.playerTag);
    const clean =
      evaluation?.status === "COMPLETED" &&
      evaluation.matchType === "FWA" &&
      row.attacksMissed === 0 &&
      row.attacksUsed >= 2 &&
      !evaluation.violations.some((violation) => normalizeClashTagWithHash(violation.playerTag) === tag);
    const key = `${owner.identityId}|${war.syncNumber}`;
    const current = bySync.get(key);
    if (!current) {
      bySync.set(key, { identityId: owner.identityId, syncNumber: war.syncNumber, at: war.warEndTime, clean });
    } else {
      current.clean &&= clean;
      if (war.warEndTime < current.at) current.at = war.warEndTime;
    }
  }
  return [...bySync.values()]
    .filter((value) => value.clean)
    .map(({ identityId, syncNumber, at }) => ({ identityId, syncNumber, at }))
    .sort((a, b) => a.at.getTime() - b.at.getTime() || a.identityId.localeCompare(b.identityId));
}

function metadataText(metadata: unknown, key: string): string {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return "";
  return String((metadata as Record<string, unknown>)[key] ?? "").trim();
}

/**
 * Purpose: bot-sent clan mail and base-swap posts in `[from, to)`. Only the first of each action per
 * clan war counts, whoever repeats it. Checklist reactions are not an accepted source.
 */
export async function loadRepActionEvidence(input: {
  guildId: string;
  from: Date;
  to: Date;
}): Promise<RepActionEvidence[]> {
  const events = await prisma.repWorkActivityEvent.findMany({
    where: {
      guildId: input.guildId,
      activityType: { in: [RepWorkActivityType.MAIL_SENT, RepWorkActivityType.BASES_CHECKED] },
      eventAt: { gte: new Date(input.from.getTime() - REP_REPEAT_LOOKBACK_MS), lt: input.to },
    },
    orderBy: [{ eventAt: "asc" }, { id: "asc" }],
    take: MAX_REP_EVENTS + 1,
  });
  if (events.length > MAX_REP_EVENTS) throw new Error("Dusk rep evidence exceeds its bounded row limit.");

  const seen = new Set<string>();
  const actions: RepActionEvidence[] = [];
  for (const event of events) {
    const classification = classifyFwaRepWorkEvent(event);
    if (classification.status !== "RECOGNIZED") continue;
    const isMail =
      classification.source === "fwa_match_mail_send" &&
      metadataText(event.metadata, "mailMessageId") === event.sourceMessageId;
    if (!isMail && classification.source !== "base_swap") continue;
    if (!event.warStartTime || !event.clanTag || !event.sourceMessageId || !/^\d{15,22}$/.test(event.discordUserId)) continue;
    const action = isMail ? "MAIL_SENT" : "BASE_SWAP_POSTED";
    const slot = `${normalizeClashTagWithHash(event.clanTag)}|${event.warStartTime.toISOString()}|${action}`;
    if (seen.has(slot)) continue;
    seen.add(slot);
    if (event.eventAt >= input.from) {
      actions.push({ eventId: event.id, discordUserId: event.discordUserId, action, at: event.eventAt });
    }
  }
  return actions;
}
