/**
 * Purpose: the lifecycle of reciprocal transfer swaps (#2605): two acceptances, verification at an ordinary sync,
 * the permanent Home change, the per-member Duskit credit and the retention bonus. All evidence and wallets are the
 * swap's own server's. Missing or conflicting evidence never moves Home or pays.
 */
import { isDeepStrictEqual } from "node:util";
import { DuskLedgerBeneficiaryMode, Prisma, type TransferSwap, type TransferSwapLeg } from "@prisma/client";
import { formatError } from "../helper/formatError";
import { dozzleLog } from "../helper/dozzleLogger";
import { prisma } from "../prisma";
import { classifyCwlBoundary, clanHomeMembershipService } from "./ClanHomeMembershipService";
import { cwlAllianceActivityService, type PersistedCwlWindow } from "./CwlAllianceActivityService";
import { resolveCurrentCwlSeasonKey } from "./CwlRegistryService";
import { isDuskEarningRuntime } from "./DuskEarningService";
import { DuskEarningCapReachedError, duskLedgerService } from "./DuskLedgerService";
import { getConfiguredClanMembersCadenceMinutes, getHomeRosterCoverageMaxAgeMs } from "./HomeRosterService";
import { isTokenOwnershipProof, resolveVerifiedOwner } from "./PlayerLinkOwnershipService";
import { normalizeClanTag, normalizePlayerTag } from "./PlayerLinkService";
import { isMirrorPollingMode } from "./PollingModeService";
import { transferHubService, type TransferHubService } from "./TransferHubService";
import {
  findTransferPayoutProgram,
  isTransferAcceptEnabled,
  listTransferAcceptGuilds,
  readTransferReservations,
  TRANSFER_ACCEPT_TTL_MS,
  TRANSFER_COOLDOWN_MS,
  TRANSFER_PROPOSAL_TTL_MS,
  TRANSFER_RETENTION_MS,
  TRANSFER_REWARD_POLICY,
  TRANSFER_VERIFY_SYNC_COUNT,
} from "./TransferSwapState";

/** A sync is judged negatively only after its capture window has certainly closed. */
const CAPTURE_SETTLE_MS = 10 * 60 * 1000;
const SOURCE_EVENT_TYPE = "transfer-swap";
const RETENTION_EVENT_TYPE = "transfer-retention";
const RECONCILE_LIMIT = 100;

export type TransferSwapRefusal =
  | "disabled"
  | "not_available"
  | "not_eligible"
  | "not_server_member"
  | "recently_rewarded"
  | "already_in_swap"
  | "proposal_pending"
  | "ownership_unverified";

export type TransferSwapResult =
  | { ok: true; swapId: string; counterpartDiscordUserId: string; proposerDiscordUserId: string }
  | { ok: false; reason: TransferSwapRefusal };

/** Whether a Discord user is still in the server; an unanswered lookup must return false. */
export type TransferMemberCheck = (discordUserId: string) => Promise<boolean>;

type SwapWithLegs = TransferSwap & { legs: TransferSwapLeg[] };

/** Where each account was seen at one sync, from usable evidence only. */
type BoundaryEvidence = {
  usableClanTags: Set<string>;
  clansByPlayer: Map<string, Set<string>>;
};

export type TransferSwapSummary = {
  verified: number;
  expired: number;
  failed: number;
  moveCredits: number;
  retentionCredits: number;
};

class SwapRefused extends Error {
  constructor(readonly reason: TransferSwapRefusal) {
    super(reason);
  }
}

export class TransferSwapService {
  constructor(
    private readonly hub: Pick<TransferHubService, "evaluateSwap"> = transferHubService,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** Purpose: the first acceptance. The counterpart has to accept separately before anything is reserved. */
  async propose(input: {
    guildId: string;
    discordUserId: string;
    playerTag: string;
    counterpartPlayerTag: string;
    isServerMember: TransferMemberCheck;
  }): Promise<TransferSwapResult> {
    const { guildId, discordUserId } = input;
    return this.guard(guildId, async () => {
      const playerTag = normalizePlayerTag(input.playerTag);
      const otherTag = normalizePlayerTag(input.counterpartPlayerTag);
      const evaluation = await this.hub.evaluateSwap(guildId, discordUserId, playerTag, otherTag);
      if (!evaluation) throw new SwapRefused("not_eligible");
      const counterpart = evaluation.counterpartDiscordUserId;
      if (!(await input.isServerMember(counterpart))) throw new SwapRefused("not_server_member");
      const identityId = await duskLedgerService.ensureIdentity(discordUserId);
      const now = this.clock();
      const swap = await prisma.$transaction(async (tx) => {
        await lockGuild(tx, guildId);
        await this.assertFree(tx, guildId, now, [discordUserId, counterpart], evaluation.offer.moves);
        await assertTokenOwned(tx, [
          { playerTag, discordUserId },
          { playerTag: otherTag, discordUserId: counterpart },
        ]);
        const open = await tx.transferSwap.count({
          where: { guildId, status: "PROPOSED", proposerDiscordUserId: discordUserId, proposalExpiresAt: { gt: now } },
        });
        if (open > 0) throw new SwapRefused("proposal_pending");
        return tx.transferSwap.create({
          data: {
            guildId,
            proposerDiscordUserId: discordUserId,
            counterpartDiscordUserId: counterpart,
            referenceGenerationId: evaluation.referenceGenerationId,
            createdAt: now,
            proposalExpiresAt: new Date(now.getTime() + TRANSFER_PROPOSAL_TTL_MS),
            legs: {
              create: evaluation.offer.moves.map((move) => ({
                playerTag: move.playerTag,
                fromClanTag: move.fromClanTag,
                toClanTag: move.toClanTag,
                discordUserId: move.playerTag === playerTag ? discordUserId : counterpart,
                identityId: move.playerTag === playerTag ? identityId : null,
                acceptedAt: move.playerTag === playerTag ? now : null,
              })),
            },
          },
        });
      });
      return { ok: true, swapId: swap.id, proposerDiscordUserId: discordUserId, counterpartDiscordUserId: counterpart };
    });
  }

  /** Purpose: the second acceptance, after ownership, eligibility, membership, scoring and capacity are rechecked. */
  async accept(input: {
    guildId: string;
    discordUserId: string;
    swapId: string;
    isServerMember: TransferMemberCheck;
  }): Promise<TransferSwapResult> {
    const { guildId, discordUserId, swapId } = input;
    return this.guard(guildId, async () => {
      const swap = await prisma.transferSwap.findFirst({
        where: { id: swapId, guildId, counterpartDiscordUserId: discordUserId },
        include: { legs: true },
      });
      const now = this.clock();
      if (!swap || swap.status !== "PROPOSED" || swap.proposalExpiresAt <= now) throw new SwapRefused("not_available");
      const proposerLeg = swap.legs.find((leg) => leg.discordUserId === swap.proposerDiscordUserId);
      const ownLeg = swap.legs.find((leg) => leg.discordUserId === discordUserId);
      if (!proposerLeg?.identityId || !proposerLeg.acceptedAt || !ownLeg) throw new SwapRefused("not_available");
      if (!(await input.isServerMember(swap.proposerDiscordUserId))) throw new SwapRefused("not_server_member");
      const evaluation = await this.hub.evaluateSwap(
        guildId,
        swap.proposerDiscordUserId,
        proposerLeg.playerTag,
        ownLeg.playerTag,
      );
      const unchanged = evaluation?.offer.moves.every((move) =>
        swap.legs.some(
          (leg) =>
            leg.playerTag === move.playerTag &&
            leg.fromClanTag === move.fromClanTag &&
            leg.toClanTag === move.toClanTag,
        ),
      );
      if (!evaluation || !unchanged || evaluation.counterpartDiscordUserId !== discordUserId) {
        throw new SwapRefused("not_eligible");
      }
      // Ownership that changed away and back since the first acceptance does not count.
      const owner = await resolveVerifiedOwner({ playerTag: proposerLeg.playerTag, from: proposerLeg.acceptedAt, to: now });
      if (owner.status !== "KNOWN" || owner.identityId !== proposerLeg.identityId) {
        throw new SwapRefused("ownership_unverified");
      }
      const identityId = await duskLedgerService.ensureIdentity(discordUserId);
      await prisma.$transaction(async (tx) => {
        await lockGuild(tx, guildId);
        await this.assertFree(tx, guildId, now, [swap.proposerDiscordUserId, discordUserId], swap.legs);
        await assertTokenOwned(tx, swap.legs);
        const claimed = await tx.transferSwap.updateMany({
          where: { id: swap.id, status: "PROPOSED", proposalExpiresAt: { gt: now } },
          data: {
            status: "ACCEPTED",
            acceptedAt: now,
            expiresAt: new Date(now.getTime() + TRANSFER_ACCEPT_TTL_MS),
            referenceGenerationId: evaluation.referenceGenerationId,
          },
        });
        if (claimed.count !== 1) throw new SwapRefused("not_available");
        await tx.transferSwapLeg.update({
          where: { swapId_playerTag: { swapId: swap.id, playerTag: ownLeg.playerTag } },
          data: { identityId, acceptedAt: now },
        });
      });
      return {
        ok: true,
        swapId: swap.id,
        proposerDiscordUserId: swap.proposerDiscordUserId,
        counterpartDiscordUserId: discordUserId,
      };
    });
  }

  /** Purpose: either member withdraws a proposal; an accepted swap ends only by verification or expiry. */
  async decline(input: { guildId: string; discordUserId: string; swapId: string }): Promise<boolean> {
    if (!isTransferAcceptEnabled(input.guildId) || isMirrorPollingMode(process.env)) return false;
    const result = await prisma.transferSwap.updateMany({
      where: {
        id: input.swapId,
        guildId: input.guildId,
        status: "PROPOSED",
        OR: [{ proposerDiscordUserId: input.discordUserId }, { counterpartDiscordUserId: input.discordUserId }],
      },
      data: { status: "DECLINED" },
    });
    return result.count === 1;
  }

  /** Purpose: the member's proposals and accepted swaps that still matter. */
  async listForMember(guildId: string, discordUserId: string): Promise<SwapWithLegs[]> {
    if (!isTransferAcceptEnabled(guildId)) return [];
    const now = this.clock();
    return prisma.transferSwap.findMany({
      where: {
        guildId,
        AND: [
          { OR: [{ proposerDiscordUserId: discordUserId }, { counterpartDiscordUserId: discordUserId }] },
          {
            OR: [
              { status: "PROPOSED", proposalExpiresAt: { gt: now } },
              { status: "ACCEPTED", expiresAt: { gt: now } },
            ],
          },
        ],
      },
      include: { legs: { orderBy: { playerTag: "asc" } } },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      take: 10,
    });
  }

  /**
   * Purpose: one idempotent pass over every enabled server: expire, verify, and pay what is owed. Safe to repeat
   * after any interruption, because Home changes with the swap record and each credit has a fixed ledger key.
   */
  async reconcile(env: NodeJS.ProcessEnv = process.env): Promise<TransferSwapSummary> {
    const summary: TransferSwapSummary = { verified: 0, expired: 0, failed: 0, moveCredits: 0, retentionCredits: 0 };
    const guildIds = listTransferAcceptGuilds(env);
    if (!guildIds.length || isMirrorPollingMode(env)) return summary;
    for (const guildId of guildIds) {
      await this.reconcileAccepted(guildId, summary);
      await this.payOwed(guildId, env, summary);
    }
    return summary;
  }

  private async guard(guildId: string, work: () => Promise<TransferSwapResult>): Promise<TransferSwapResult> {
    if (!isTransferAcceptEnabled(guildId) || isMirrorPollingMode(process.env)) return { ok: false, reason: "disabled" };
    try {
      return await work();
    } catch (error) {
      if (error instanceof SwapRefused) return { ok: false, reason: error.reason };
      throw error;
    }
  }

  private async assertFree(
    tx: Prisma.TransactionClient,
    guildId: string,
    now: Date,
    discordUserIds: string[],
    moves: ReadonlyArray<{ playerTag: string; fromClanTag: string; toClanTag: string }>,
  ): Promise<void> {
    const held = await readTransferReservations(guildId, now, tx);
    if (discordUserIds.some((id) => held.cooldownUserIds.has(id))) throw new SwapRefused("recently_rewarded");
    if (moves.some((move) => held.playerTags.has(move.playerTag) || held.clanTags.has(move.fromClanTag))) {
      throw new SwapRefused("already_in_swap");
    }
  }

  private async reconcileAccepted(guildId: string, summary: TransferSwapSummary): Promise<void> {
    const swaps = await prisma.transferSwap.findMany({
      where: { guildId, status: "ACCEPTED" },
      include: { legs: true },
      orderBy: [{ acceptedAt: "asc" }, { id: "asc" }],
      take: RECONCILE_LIMIT,
    });
    for (const swap of swaps) {
      try {
        await this.reconcileSwap(swap, summary);
      } catch (error) {
        dozzleLog.error(`[transfer-swap] event=reconcile_failed swap=${swap.id} error=${formatError(error)}`);
      }
    }
  }

  private async reconcileSwap(swap: SwapWithLegs, summary: TransferSwapSummary): Promise<void> {
    const now = this.clock();
    const acceptedAt = swap.acceptedAt!;
    if (!(await currentlyTokenOwned(swap.legs))) {
      if (await closeSwap(swap.id, "FAILED", "ownership_changed")) summary.failed += 1;
      return;
    }
    const syncs = (await this.ordinarySyncsAfter(swap.guildId, acceptedAt, now)).slice(0, TRANSFER_VERIFY_SYNC_COUNT);
    for (const syncTime of syncs) {
      if (syncTime >= swap.expiresAt!) continue;
      const evidence = await readBoundaryEvidence(swap.guildId, syncTime, swap.legs);
      const moved = swap.legs.every(
        (leg) =>
          evidence.usableClanTags.has(leg.fromClanTag) &&
          evidence.usableClanTags.has(leg.toClanTag) &&
          isOnlyIn(evidence, leg.playerTag, leg.toClanTag),
      );
      if (!moved) continue;
      const ownership = await Promise.all(swap.legs.map((leg) => checkOwner(leg, syncTime)));
      if (ownership.includes("CHANGED")) {
        if (await closeSwap(swap.id, "FAILED", "ownership_changed")) summary.failed += 1;
        return;
      }
      if (ownership.includes("UNKNOWN")) continue;
      if (await this.verify(swap, syncTime, now)) summary.verified += 1;
      return;
    }
    const lastSync = syncs[TRANSFER_VERIFY_SYNC_COUNT - 1];
    const missed = lastSync !== undefined && now.getTime() - lastSync.getTime() >= CAPTURE_SETTLE_MS;
    if (missed || swap.expiresAt! <= now) {
      if (await closeSwap(swap.id, "EXPIRED", missed ? "not_moved_by_second_sync" : "no_second_sync")) {
        summary.expired += 1;
      }
    }
  }

  private async verify(swap: SwapWithLegs, syncTime: Date, now: Date): Promise<boolean> {
    return prisma.$transaction(async (tx) => {
      await lockGuild(tx, swap.guildId);
      await assertTokenOwned(tx, swap.legs);
      const claimed = await tx.transferSwap.updateMany({
        where: { id: swap.id, status: "ACCEPTED" },
        data: { status: "VERIFIED", verifiedSyncTime: syncTime, verifiedAt: now },
      });
      if (claimed.count !== 1) return false;
      await clanHomeMembershipService.applyVerifiedSwap(tx, { guildId: swap.guildId, syncTime, moves: swap.legs });
      return true;
    });
  }

  /** Purpose: the syncs after an instant that count, oldest first. CWL and unresolved CWL timing never count. */
  private async ordinarySyncsAfter(guildId: string, after: Date, now: Date): Promise<Date[]> {
    const range = { gt: after, lte: now };
    const [posts, captures] = await Promise.all([
      prisma.scheduledSyncPost.findMany({
        where: { guildId, syncTime: range, status: { notIn: ["CANCELLED", "REPLACED"] } },
        select: { syncTime: true },
        take: 200,
      }),
      prisma.syncClanReadinessSnapshot.findMany({
        where: { guildId, syncTime: range },
        distinct: ["syncTime"],
        select: { syncTime: true },
        take: 200,
      }),
    ]);
    const times = [...new Set([...posts, ...captures].map((row) => row.syncTime.getTime()))].sort((a, b) => a - b);
    const windows = new Map<string, PersistedCwlWindow>();
    const ordinary: Date[] = [];
    for (const time of times) {
      const season = resolveCurrentCwlSeasonKey(time);
      let window = windows.get(season);
      if (!window) {
        window = await cwlAllianceActivityService.getCwlWindow({ season });
        windows.set(season, window);
      }
      if (classifyCwlBoundary(new Date(time), window) === "ORDINARY") ordinary.push(new Date(time));
    }
    return ordinary;
  }

  private async payOwed(guildId: string, env: NodeJS.ProcessEnv, summary: TransferSwapSummary): Promise<void> {
    const program = findTransferPayoutProgram(guildId, env);
    if (!program || !isDuskEarningRuntime(env)) return;
    const swaps = await prisma.transferSwap.findMany({
      where: {
        guildId,
        status: "VERIFIED",
        acceptedAt: { gte: program.startsAt },
        legs: { some: { OR: [{ moveReward: "PENDING" }, { retention: "PENDING" }] } },
      },
      include: { legs: true },
      orderBy: [{ verifiedAt: "asc" }, { id: "asc" }],
    });
    if (!swaps.length || !(await ensureTransferRewardPolicy())) return;
    for (const swap of swaps) {
      for (const leg of swap.legs) {
        try {
          const moveReward = leg.moveReward === "PENDING" ? await this.payMove(swap, leg, summary) : leg.moveReward;
          if (leg.retention === "PENDING") await this.settleRetention(swap, { ...leg, moveReward }, summary);
        } catch (error) {
          dozzleLog.error(`[transfer-swap] event=payout_failed swap=${swap.id} error=${formatError(error)}`);
        }
      }
    }
  }

  private async payMove(
    swap: SwapWithLegs,
    leg: TransferSwapLeg,
    summary: TransferSwapSummary,
  ): Promise<"PAID" | "SKIPPED"> {
    let status: "PAID" | "SKIPPED" = "PAID";
    try {
      const result = await duskLedgerService.recordCappedEarning(
        {
          ...earning(swap, leg, SOURCE_EVENT_TYPE),
          amount: TRANSFER_REWARD_POLICY.definition.moveReward,
          idempotencyKey: `dusk-transfer:move:${swap.id}`,
          reason: "Clan transfer swap verified",
        },
        // A rolling window: one move reward per member in any 30 days, checked inside the crediting transaction.
        {
          bucketPrefix: "dusk-transfer:move:",
          limit: TRANSFER_REWARD_POLICY.definition.moveReward,
          since: new Date(this.clock().getTime() - TRANSFER_COOLDOWN_MS),
        },
      );
      if (result.outcome === "applied" && !result.duplicate) summary.moveCredits += 1;
    } catch (error) {
      if (!(error instanceof DuskEarningCapReachedError)) throw error;
      status = "SKIPPED";
    }
    await prisma.transferSwapLeg.update({
      where: { swapId_playerTag: { swapId: swap.id, playerTag: leg.playerTag } },
      data: { moveReward: status },
    });
    return status;
  }

  /**
   * Purpose: the account has to be in its new clan at every captured ordinary sync up to the first one 14 days after
   * verification. A sync without usable evidence proves nothing either way, so the bonus stays pending.
   */
  private async settleRetention(
    swap: SwapWithLegs,
    leg: TransferSwapLeg,
    summary: TransferSwapSummary,
  ): Promise<void> {
    const close = (retention: "PAID" | "SKIPPED" | "FAILED", retentionSyncTime?: Date) =>
      prisma.transferSwapLeg.update({
        where: { swapId_playerTag: { swapId: swap.id, playerTag: leg.playerTag } },
        data: { retention, retentionSyncTime },
      });
    // A member who got no move reward for this swap gets no bonus for it either.
    if (leg.moveReward === "SKIPPED") return void (await close("SKIPPED"));
    const now = this.clock();
    const dueAt = swap.verifiedSyncTime!.getTime() + TRANSFER_RETENTION_MS;
    for (const syncTime of await this.ordinarySyncsAfter(swap.guildId, swap.verifiedSyncTime!, now)) {
      const evidence = await readBoundaryEvidence(swap.guildId, syncTime, [leg]);
      const seen = evidence.clansByPlayer.get(leg.playerTag) ?? new Set<string>();
      const settled = now.getTime() - syncTime.getTime() >= CAPTURE_SETTLE_MS;
      const present = evidence.usableClanTags.has(leg.toClanTag) && isOnlyIn(evidence, leg.playerTag, leg.toClanTag);
      const elsewhere = seen.size === 1 && !seen.has(leg.toClanTag);
      const absent = evidence.usableClanTags.has(leg.toClanTag) && seen.size === 0;
      if (settled && (elsewhere || absent)) return void (await close("FAILED", syncTime));
      if (!present || syncTime.getTime() < dueAt) continue;
      const owner = await checkOwner(leg, syncTime);
      if (owner === "CHANGED") return void (await close("FAILED", syncTime));
      if (owner === "UNKNOWN") return;
      const result = await duskLedgerService.recordEarning({
        ...earning(swap, leg, RETENTION_EVENT_TYPE),
        amount: TRANSFER_REWARD_POLICY.definition.retentionBonus,
        idempotencyKey: `dusk-transfer:retention:${swap.id}`,
        reason: "Clan transfer retained for 14 days",
      });
      if (result.outcome === "applied" && !result.duplicate) summary.retentionCredits += 1;
      await close("PAID", syncTime);
      return;
    }
  }
}

function earning(swap: SwapWithLegs, leg: TransferSwapLeg, sourceEventType: string) {
  return {
    guildId: swap.guildId,
    discordUserId: leg.discordUserId,
    sourceEventType,
    sourceEventId: swap.id,
    beneficiaryMode: DuskLedgerBeneficiaryMode.MULTI_BENEFICIARY,
    beneficiaryIdentityId: leg.identityId,
    policyVersion: TRANSFER_REWARD_POLICY.version,
  };
}

/** Purpose: store the approved amounts once, and refuse to credit if the stored version says otherwise. */
async function ensureTransferRewardPolicy(): Promise<boolean> {
  const { version, policyKey, definition } = TRANSFER_REWARD_POLICY;
  await prisma.duskRewardPolicyVersion.createMany({
    data: [{ version, policyKey, definition: definition as unknown as Prisma.InputJsonValue }],
    skipDuplicates: true,
  });
  const stored = await prisma.duskRewardPolicyVersion.findUniqueOrThrow({ where: { version } });
  return stored.policyKey === policyKey && isDeepStrictEqual(stored.definition, definition);
}

/** Serializes every swap state change of one server, so two acceptances cannot both claim an account or clan. */
async function lockGuild(tx: Prisma.TransactionClient, guildId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`dusk-transfer:${guildId}`}))`;
}

/** Reads both links under a row lock, so a relink either finishes first or waits for this write. */
async function assertTokenOwned(
  tx: Prisma.TransactionClient,
  owners: ReadonlyArray<{ playerTag: string; discordUserId: string }>,
): Promise<void> {
  const tags = owners.map((owner) => owner.playerTag);
  await tx.$queryRaw`SELECT "playerTag" FROM "PlayerLink" WHERE "playerTag" IN (${Prisma.join(tags)}) ORDER BY "playerTag" FOR SHARE`;
  if (!(await currentlyTokenOwned(owners, tx))) throw new SwapRefused("ownership_unverified");
}

async function currentlyTokenOwned(
  owners: ReadonlyArray<{ playerTag: string; discordUserId: string }>,
  db: Pick<typeof prisma, "playerLink"> = prisma,
): Promise<boolean> {
  const links = await db.playerLink.findMany({ where: { playerTag: { in: owners.map((owner) => owner.playerTag) } } });
  return owners.every((owner) =>
    links.some(
      (link) =>
        link.playerTag === owner.playerTag && link.discordUserId === owner.discordUserId && isTokenOwnershipProof(link),
    ),
  );
}

/** Purpose: whether the accepting member provably owned the account from their acceptance to a sync. */
async function checkOwner(leg: TransferSwapLeg, to: Date): Promise<"SAME" | "CHANGED" | "UNKNOWN"> {
  const owner = await resolveVerifiedOwner({ playerTag: leg.playerTag, from: leg.acceptedAt!, to });
  if (owner.status === "KNOWN") return owner.identityId === leg.identityId ? "SAME" : "CHANGED";
  return owner.reason === "OWNER_CHANGED" || owner.reason === "NOT_PROVEN" ? "CHANGED" : "UNKNOWN";
}

/**
 * Purpose: one sync's evidence for some accounts. A clan counts only when its feed was fresh at the sync and its
 * member rows were all stored; an account listed in two clans is left to the caller as ambiguous.
 */
async function readBoundaryEvidence(
  guildId: string,
  syncTime: Date,
  legs: ReadonlyArray<{ playerTag: string; fromClanTag: string; toClanTag: string }>,
): Promise<BoundaryEvidence> {
  const clanTags = [...new Set(legs.flatMap((leg) => [leg.fromClanTag, leg.toClanTag]))];
  const [readiness, counts, sightings] = await Promise.all([
    prisma.syncClanReadinessSnapshot.findMany({ where: { guildId, syncTime, clanTag: { in: clanTags } } }),
    prisma.syncClanMemberSnapshot.groupBy({
      by: ["clanTag"],
      where: { guildId, syncTime, clanTag: { in: clanTags } },
      _count: { _all: true },
    }),
    prisma.syncClanMemberSnapshot.findMany({
      where: { guildId, syncTime, playerTag: { in: legs.map((leg) => leg.playerTag) } },
      select: { playerTag: true, clanTag: true },
    }),
  ]);
  const maxAgeMs = getHomeRosterCoverageMaxAgeMs(getConfiguredClanMembersCadenceMinutes());
  const stored = new Map(counts.map((row) => [normalizeClanTag(row.clanTag), row._count._all]));
  const usableClanTags = new Set(
    readiness
      .filter(
        (row) =>
          row.sourceSyncedAt !== null &&
          syncTime.getTime() - row.sourceSyncedAt.getTime() <= maxAgeMs &&
          row.memberCount > 0 &&
          stored.get(normalizeClanTag(row.clanTag)) === row.memberCount,
      )
      .map((row) => normalizeClanTag(row.clanTag)),
  );
  const clansByPlayer = new Map<string, Set<string>>();
  for (const row of sightings) {
    const tag = normalizePlayerTag(row.playerTag);
    clansByPlayer.set(tag, (clansByPlayer.get(tag) ?? new Set()).add(normalizeClanTag(row.clanTag)));
  }
  return { usableClanTags, clansByPlayer };
}

function isOnlyIn(evidence: BoundaryEvidence, playerTag: string, clanTag: string): boolean {
  const seen = evidence.clansByPlayer.get(playerTag);
  return seen?.size === 1 && seen.has(clanTag);
}

async function closeSwap(swapId: string, status: "EXPIRED" | "FAILED", closedReason: string): Promise<boolean> {
  const result = await prisma.transferSwap.updateMany({
    where: { id: swapId, status: "ACCEPTED" },
    data: { status, closedReason },
  });
  return result.count === 1;
}

export const transferSwapService = new TransferSwapService();
