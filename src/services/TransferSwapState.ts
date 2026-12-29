/**
 * Purpose: the gates, rules and reservation reads of transfer swaps (#2605), shared by the offer search, the
 * lifecycle and the reminder pause without importing each other. Every gate is off unless a server is listed.
 */
import { prisma } from "../prisma";
import { resolveDuskEarningPrograms, type DuskEarningProgram } from "./DuskEarningPolicy";
import { getDuskGuildEconomyAuthority } from "./DuskGuildEconomySettings";
import { getDuskGuildEconomyAuthorityLocked } from "./DuskGuildEconomySettings";
import type { Prisma } from "@prisma/client";

/** `guildId,guildId`: servers where swaps may be proposed, accepted and verified. */
export const TRANSFER_ACCEPT_ENV = "DUSK_TRANSFER_ACCEPT_GUILDS";
/** `guildId=ISO-start`: swaps accepted from that instant may be paid. Nothing earlier is ever back-paid. */
export const TRANSFER_PAYOUT_ENV = "DUSK_TRANSFER_PAYOUT_GUILDS";

const DAY_MS = 24 * 60 * 60 * 1000;
export const TRANSFER_PROPOSAL_TTL_MS = 2 * DAY_MS;
/** Ends a swap whose two syncs never happen, so reminders cannot stay paused. */
export const TRANSFER_ACCEPT_TTL_MS = 14 * DAY_MS;
export const TRANSFER_VERIFY_SYNC_COUNT = 2;
export const TRANSFER_COOLDOWN_MS = 30 * DAY_MS;
export const TRANSFER_RETENTION_MS = 14 * DAY_MS;

/** Owner-approved amounts (#2605). Changing any value needs a new `version`, stored on every ledger entry. */
export const TRANSFER_REWARD_POLICY = {
  version: "transfer-v1",
  policyKey: "dusk-transfer",
  definition: {
    schemaVersion: 1,
    moveReward: 20,
    retentionBonus: 10,
    cooldownDays: 30,
    retentionDays: 14,
  },
} as const;

export function isTransferAcceptEnabled(guildId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return listTransferAcceptGuilds(env).includes(guildId);
}

export function listTransferAcceptGuilds(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set(String(env[TRANSFER_ACCEPT_ENV] ?? "").split(",").map((id) => id.trim()).filter(Boolean))];
}

export function findTransferPayoutProgram(
  guildId: string,
  env: NodeJS.ProcessEnv = process.env,
): DuskEarningProgram | null {
  return resolveDuskEarningPrograms(env, TRANSFER_PAYOUT_ENV).find((program) => program.guildId === guildId) ?? null;
}

export async function isTransferAcceptEnabledEffective(guildId: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const authority = await getDuskGuildEconomyAuthority(guildId, undefined, env);
  if (authority.source === "unavailable") return false;
  return authority.source === "database" ? authority.config.transfer.mode === "on" : isTransferAcceptEnabled(guildId, env);
}

export async function findTransferPayoutProgramEffective(
  guildId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DuskEarningProgram | null> {
  const authority = await getDuskGuildEconomyAuthority(guildId, undefined, env);
  if (authority.source === "unavailable") return null;
  if (authority.source === "database") {
    const transfer = authority.config.transfer;
    if (transfer.mode !== "on" || !transfer.paidEnabled || !transfer.paidEffectiveStartsAt) return null;
    return { guildId, startsAt: new Date(transfer.paidEffectiveStartsAt) };
  }
  return findTransferPayoutProgram(guildId, env);
}

export async function snapshotTransferRewardTerms(
  guildId: string,
  now: Date,
  policyVersion: string,
  tx: Prisma.TransactionClient,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ acceptanceEnabled: boolean; paidRewardAtAcceptance: boolean; paidRewardStartsAt: Date | null; rewardPolicyVersion: string | null }> {
  const authority = await getDuskGuildEconomyAuthorityLocked(guildId, tx, env);
  if (authority.source === "unavailable") return { acceptanceEnabled: false, paidRewardAtAcceptance: false, paidRewardStartsAt: null, rewardPolicyVersion: null };
  if (authority.source === "database") {
    const transfer = authority.config.transfer;
    const startsAt = transfer.effectiveStartsAt ? new Date(transfer.effectiveStartsAt) : null;
    const acceptanceEnabled = transfer.mode === "on" && Boolean(startsAt && now >= startsAt);
    const paidStartsAt = transfer.paidEffectiveStartsAt ? new Date(transfer.paidEffectiveStartsAt) : null;
    const paid = acceptanceEnabled && transfer.paidEnabled && Boolean(paidStartsAt && now >= paidStartsAt);
    return {
      acceptanceEnabled,
      paidRewardAtAcceptance: paid,
      paidRewardStartsAt: paid ? paidStartsAt : null,
      rewardPolicyVersion: paid ? policyVersion : null,
    };
  }
  const payout = findTransferPayoutProgram(guildId, env);
  return {
    acceptanceEnabled: isTransferAcceptEnabled(guildId, env),
    paidRewardAtAcceptance: Boolean(payout && now >= payout.startsAt),
    paidRewardStartsAt: payout && now >= payout.startsAt ? payout.startsAt : null,
    rewardPolicyVersion: payout && now >= payout.startsAt ? policyVersion : null,
  };
}

export type TransferReservations = {
  /** Accounts and clans of accepted, unfinished swaps. */
  playerTags: Set<string>;
  clanTags: Set<string>;
  /** Members with a swap verified inside the cooldown. */
  cooldownUserIds: Set<string>;
};

type ReservationReader = Pick<typeof prisma, "transferSwapLeg">;

/** Purpose: what a server's swaps currently hold, so it is neither offered nor accepted again. */
export async function readTransferReservations(
  guildId: string,
  now: Date,
  db: ReservationReader = prisma,
): Promise<TransferReservations> {
  const legs = await db.transferSwapLeg.findMany({
    where: {
      swap: {
        guildId,
        OR: [
          { status: "ACCEPTED", expiresAt: { gt: now } },
          { status: "VERIFIED", verifiedAt: { gt: new Date(now.getTime() - TRANSFER_COOLDOWN_MS) } },
        ],
      },
    },
    select: {
      playerTag: true,
      discordUserId: true,
      fromClanTag: true,
      toClanTag: true,
      swap: { select: { status: true } },
    },
  });
  const reservations: TransferReservations = { playerTags: new Set(), clanTags: new Set(), cooldownUserIds: new Set() };
  for (const leg of legs) {
    if (leg.swap.status === "VERIFIED") {
      reservations.cooldownUserIds.add(leg.discordUserId);
      continue;
    }
    reservations.playerTags.add(leg.playerTag);
    reservations.clanTags.add(leg.fromClanTag);
    reservations.clanTags.add(leg.toClanTag);
  }
  return reservations;
}

/** Purpose: accounts whose return-home reminders are paused because an accepted swap is moving them. */
export async function listSwapPausedPlayerTags(
  guildId: string,
  now: Date,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Set<string>> {
  const authority = await getDuskGuildEconomyAuthority(guildId, undefined, env);
  if (authority.source === "unavailable") return new Set();
  if (authority.source === "legacy" && !isTransferAcceptEnabled(guildId, env)) return new Set();
  return (await readTransferReservations(guildId, now)).playerTags;
}
