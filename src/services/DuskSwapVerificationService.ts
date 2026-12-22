import { normalizeClashTagWithHash } from "../helper/clashTag";
import { prisma } from "../prisma";
import {
  DUSK_EARNING_POLICY,
  DUSK_EARNING_WEEK_MS,
  duskEarningDigest,
  findDuskEarningProgram,
} from "./DuskEarningPolicy";
import {
  creditDuskReward,
  DUSK_SWAP_SOURCE_EVENT_TYPE,
  ensureDuskEarningPolicy,
  isDuskEarningRuntime,
  type DuskEarningOutcome,
} from "./DuskEarningService";
import { resolveVerifiedOwner } from "./PlayerLinkOwnershipService";
import { parseFwaBaseSwapMetadata } from "./TrackedMessageService";

export type DuskSwapKind = "proactive" | "reactive";

export type DuskSwapVerificationResult =
  | { outcome: DuskEarningOutcome; amount: number }
  | {
      outcome: "NOT_ENABLED" | "SELF_VERIFICATION" | "WAR_NOT_ELIGIBLE" | "OWNERSHIP_UNPROVEN"
        | "MEMBER_WAS_PROMPTED" | "NOT_ACKNOWLEDGED";
    };

/** A war's prep day starts about a day before `warStartTime`; posts are looked up from before that. */
const PROMPT_LOOKBACK_MS = 30 * 60 * 60 * 1000;
const MAX_PROMPT_POSTS = 200;

/**
 * Purpose: credit a base swap an administrator has checked in game. No stored data proves that a base
 * changed, so that fact comes from the named verifier; everything that is stored is enforced here:
 * proven ownership, war participation, and whether the member was prompted and acknowledged.
 */
export async function verifyDuskBaseSwap(input: {
  guildId: string;
  discordUserId: string;
  actorDiscordUserId: string;
  warId: number;
  kind: DuskSwapKind;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): Promise<DuskSwapVerificationResult> {
  const env = input.env ?? process.env;
  const program = findDuskEarningProgram(input.guildId, env);
  if (!program || !isDuskEarningRuntime(env)) return { outcome: "NOT_ENABLED" };
  if (input.actorDiscordUserId === input.discordUserId) return { outcome: "SELF_VERIFICATION" };

  const now = input.now ?? new Date();
  const war = await prisma.clanWarHistory.findUnique({ where: { warId: input.warId } });
  if (
    !war?.warEndTime ||
    war.syncNumber === null ||
    war.warEndTime < program.startsAt ||
    war.warEndTime > now ||
    now.getTime() - war.warEndTime.getTime() > 2 * DUSK_EARNING_WEEK_MS
  ) {
    return { outcome: "WAR_NOT_ELIGIBLE" };
  }
  const participation = await prisma.clanWarParticipation.findMany({
    where: { guildId: input.guildId, warId: String(input.warId) },
    select: { playerTag: true },
  });
  if (participation.length === 0) return { outcome: "WAR_NOT_ELIGIBLE" };

  const binding = await prisma.duskIdentityBinding.findUnique({ where: { discordUserId: input.discordUserId } });
  const ownedTags = new Set<string>();
  if (binding) {
    const links = await prisma.playerLink.findMany({
      where: { discordUserId: input.discordUserId },
      select: { playerTag: true },
    });
    const linked = new Set(links.map((link) => normalizeClashTagWithHash(link.playerTag)));
    for (const row of participation) {
      const tag = normalizeClashTagWithHash(row.playerTag);
      if (!linked.has(tag)) continue;
      const owner = await resolveVerifiedOwner({ playerTag: tag, from: war.warStartTime, to: war.warEndTime });
      if (owner.status === "KNOWN" && owner.identityId === binding.identityId) ownedTags.add(tag);
    }
  }
  if (!binding || ownedTags.size === 0) return { outcome: "OWNERSHIP_UNPROVEN" };

  const clanTag = normalizeClashTagWithHash(war.clanTag);
  const posts = await prisma.trackedMessage.findMany({
    where: {
      guildId: input.guildId,
      featureType: "FWA_BASE_SWAP",
      clanTag: { in: [clanTag, clanTag.slice(1)] },
      createdAt: { gte: new Date(war.warStartTime.getTime() - PROMPT_LOOKBACK_MS), lte: war.warEndTime },
    },
    select: { metadata: true },
    take: MAX_PROMPT_POSTS,
  });
  let prompted = false;
  let acknowledged = false;
  for (const post of posts) {
    const metadata = parseFwaBaseSwapMetadata(post.metadata);
    // An unreadable post could name this member, so it blocks the "never prompted" claim.
    if (!metadata) {
      if (input.kind === "proactive") return { outcome: "MEMBER_WAS_PROMPTED" };
      continue;
    }
    if (metadata.warStartTimeIso && Date.parse(metadata.warStartTimeIso) !== war.warStartTime.getTime()) continue;
    for (const entry of metadata.entries) {
      const tag = normalizeClashTagWithHash(entry.playerTag);
      if (entry.discordUserId !== input.discordUserId && !ownedTags.has(tag)) continue;
      prompted = true;
      if (entry.discordUserId === input.discordUserId && ownedTags.has(tag) && entry.acknowledged) acknowledged = true;
    }
  }
  if (input.kind === "proactive" && prompted) return { outcome: "MEMBER_WAS_PROMPTED" };
  if (input.kind === "reactive" && !acknowledged) return { outcome: "NOT_ACKNOWLEDGED" };

  if (!(await ensureDuskEarningPolicy())) return { outcome: "NOT_ENABLED" };
  const amount = DUSK_EARNING_POLICY.definition.rates[input.kind === "proactive" ? "proactiveSwap" : "reactiveSwap"];
  const outcome = await creditDuskReward({
    guildId: input.guildId,
    discordUserId: input.discordUserId,
    bucket: "routine",
    amount,
    at: war.warEndTime,
    sourceEventType: DUSK_SWAP_SOURCE_EVENT_TYPE,
    // Shared by both kinds and every account: one swap reward per member per sync.
    sourceEventId: `sync-${war.syncNumber}:${duskEarningDigest(input.guildId, binding.identityId)}`,
    keySuffix: `swap:${war.syncNumber}`,
    reason: `Administrator-verified ${input.kind} base swap (sync ${war.syncNumber})`,
    actorDiscordUserId: input.actorDiscordUserId,
  });
  return { outcome, amount };
}
