/**
 * Purpose: the gates, rules and reservation reads of transfer swaps (#2605), shared by the offer search, the
 * lifecycle and the reminder pause without importing each other. Every gate is off unless a server is listed.
 */
import { prisma } from "../prisma";
import { resolveDuskEarningPrograms, type DuskEarningProgram } from "./DuskEarningPolicy";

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
  if (!isTransferAcceptEnabled(guildId, env)) return new Set();
  return (await readTransferReservations(guildId, now)).playerTags;
}
