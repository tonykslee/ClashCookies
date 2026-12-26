import type { PlayerLinkVerificationMethod, PlayerLinkVerificationStatus } from "@prisma/client";
import { prisma } from "../prisma";
import { normalizeClashTagWithHash } from "../helper/clashTag";

/**
 * Who provably owned a game account at the time of an activity. Only this answers value
 * attribution; PlayerLink alone answers who is linked now, which display and roles keep using.
 * Every reward source that attributes account activity must call resolveVerifiedOwner.
 */

export type TokenOwnershipProofInput = {
  discordUserId: string | null;
  verificationStatus: PlayerLinkVerificationStatus;
  verificationMethod: PlayerLinkVerificationMethod | null;
  verifiedByDiscordUserId: string | null;
  verifiedAt: Date | null;
};

/** Purpose: the single token-only rule for value; player_link_token_proof mirrors it in SQL. */
export function isTokenOwnershipProof(link: TokenOwnershipProofInput): boolean {
  const owner = principal(link.discordUserId);
  return (
    owner !== null &&
    link.verificationStatus === "VERIFIED" &&
    link.verificationMethod === "PLAYER_API_TOKEN" &&
    link.verifiedAt !== null &&
    principal(link.verifiedByDiscordUserId) === owner
  );
}

export type VerifiedOwnerUnknownReason =
  | "INVALID_INPUT"
  | "HISTORY_UNAVAILABLE"
  | "RESTORE_UNCONFIRMED"
  | "BEFORE_BASELINE"
  | "RESTORE_GAP"
  | "HISTORY_OUT_OF_SYNC"
  | "OWNER_CHANGED"
  | "NOT_PROVEN";

export type VerifiedOwnerResult =
  | { status: "KNOWN"; identityId: string }
  | { status: "UNKNOWN"; reason: VerifiedOwnerUnknownReason };

type HistoryClock = { now: Date; relationOid: bigint; databaseOid: bigint };

/**
 * Purpose: resolve the token-proven owner across a whole activity interval, or UNKNOWN.
 * Use the same instant twice for a point event, and both observation times for a delta.
 */
export async function resolveVerifiedOwner(input: {
  playerTag: string;
  from: Date;
  to: Date;
  ownershipMode?: "verified" | "linked";
}): Promise<VerifiedOwnerResult> {
  const playerTag = normalizeClashTagWithHash(input.playerTag);
  const from = input.from.getTime();
  const to = input.to.getTime();
  if (!playerTag || !Number.isFinite(from) || !Number.isFinite(to) || from > to) return unknown("INVALID_INPUT");

  // One snapshot, so a concurrent link change cannot be seen half applied.
  return prisma.$transaction(
    async (tx) => {
      const [clock] = await tx.$queryRaw<HistoryClock[]>`
        SELECT (now() AT TIME ZONE 'UTC') AS "now",
          to_regclass('public."PlayerLinkOwnershipEvent"')::oid::bigint AS "relationOid",
          (SELECT oid::bigint FROM pg_database WHERE datname = current_database()) AS "databaseOid"`;
      const epochs = await tx.playerLinkOwnershipEpoch.findMany({ orderBy: { id: "asc" } });
      const first = epochs[0];
      const latestEpoch = epochs[epochs.length - 1];
      if (!clock || !first || !latestEpoch) return unknown("HISTORY_UNAVAILABLE");
      if (
        latestEpoch.historyRelationOid !== clock.relationOid ||
        latestEpoch.databaseOid !== clock.databaseOid
      ) {
        return unknown("RESTORE_UNCONFIRMED");
      }
      if (to > clock.now.getTime()) return unknown("INVALID_INPUT");
      if (from < first.validFrom.getTime()) return unknown("BEFORE_BASELINE");
      if (epochs.some((e) => e.gapStartsAt && from < e.validFrom.getTime() && to >= e.gapStartsAt.getTime())) {
        return unknown("RESTORE_GAP");
      }

      const events = await tx.playerLinkOwnershipEvent.findMany({
        where: { playerTag },
        orderBy: { id: "asc" },
      });
      const latest = events[events.length - 1];
      const link = await tx.playerLink.findUnique({ where: { playerTag } });
      const linkedPrincipal = principal(link?.discordUserId ?? null);
      const binding = linkedPrincipal
        ? await tx.duskIdentityBinding.findUnique({ where: { discordUserId: linkedPrincipal } })
        : null;
      // The newest event must still describe the current row, or a write went unrecorded.
      const inSync = !link
        ? !latest || latest.kind === "REMOVED"
        : latest !== undefined &&
          latest.kind !== "REMOVED" &&
          (latest.ownerIdentityId === null ||
            (latest.ownerIdentityId === binding?.identityId && latest.ownerProven === isTokenOwnershipProof(link)));
      if (!inSync) return unknown("HISTORY_OUT_OF_SYNC");

      let anchor = -1;
      events.forEach((event, index) => {
        if (event.recordedAt.getTime() <= from) anchor = index;
      });
      if (anchor < 0) return unknown("BEFORE_BASELINE");
      const covering = events.filter(
        (event, index) => index === anchor || (index > anchor && event.recordedAt.getTime() <= to),
      );
      const identityId = covering[0]!.ownerIdentityId;
      if (covering.some((event) => event.ownerIdentityId !== identityId)) return unknown("OWNER_CHANGED");
      if (identityId === null || (input.ownershipMode !== "linked" && covering.some((event) => !event.ownerProven))) return unknown("NOT_PROVEN");
      const erased = await tx.duskIdentityErasure.findUnique({ where: { identityId } });
      return erased ? unknown("NOT_PROVEN") : { status: "KNOWN" as const, identityId };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

function unknown(reason: VerifiedOwnerUnknownReason): VerifiedOwnerResult {
  return { status: "UNKNOWN", reason };
}

/** Purpose: accept only a well-formed Discord user id. */
function principal(value: string | null): string | null {
  const trimmed = String(value ?? "").trim();
  return /^\d{15,22}$/.test(trimmed) ? trimmed : null;
}
