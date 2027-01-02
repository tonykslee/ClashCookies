/**
 * Purpose: the 7-day clean nickname. Duskits stay held until a fresh read shows the new nickname, the request
 * is sent at most once, and expiry restores only a nickname that is still the one Dusk applied.
 * Contract: docs/specs/dusk-market-expansion.md.
 */
import { createHash } from "node:crypto";
import type { DuskRewardGrant } from "@prisma/client";
import { dozzleLog } from "../../helper/dozzleLogger";
import { prisma } from "../../prisma";
import { cleanupTrackedClanNickname, type AutoRoleNicknameTrackedClanLike } from "../AutoRoleNicknameService";
import { getDuskGuildEconomyAuthorityLocked, DuskGuildEconomyPurchaseConfigChangedError } from "../DuskGuildEconomySettings";
import { DuskInsufficientBalanceError, DuskReservationStateError, duskLedgerService } from "../DuskLedgerService";
import { DuskMarketPurchaseClosedError } from "../DuskMarketPurchaseControl";
import { planNicknameRestore } from "../DuskShopEntitlements";
import { assertDuskRewardPurchaseOpenInTx, checkDuskRewardAdmission } from "./admission";
import {
  DUSK_CLEAN_NICKNAME_DAYS,
  DUSK_NICKNAME_EFFECT_KEY,
  DUSK_SECONDS_PER_DAY,
  type DuskGrantStep,
  type DuskNicknameGateway,
} from "./contracts";
import {
  activateDuskGrant,
  claimDuskGrantAttempt,
  createDuskGrant,
  DuskGrantTransitionError,
  endDuskGrant,
  failDuskGrant,
  findOpenDuskGrant,
  recordDuskGrantRejected,
  type DuskNonDeliveryProof,
} from "./grantStore";
import { readDuskNicknameSale } from "./nicknameCatalog";
import { listDuskMemberClanTags, planDuskRestoredNickname } from "./nicknameRestore";

type Scope = { guildId: string; discordUserId: string };
type Deps = {
  env?: NodeJS.ProcessEnv;
  listTrackedClans?: () => Promise<AutoRoleNicknameTrackedClanLike[]>;
  /** Null when the member's current clans cannot be confirmed. */
  listMemberClanTags?: (discordUserId: string) => Promise<string[] | null | "unlinked">;
};

export type DuskNicknameQuote =
  | {
      status: "ready";
      current: string;
      proposed: string;
      previous: string | null;
      priceDuskits: number;
      revision: number;
      /** Binds a confirmation to the nickname that was shown. */
      key: string;
    }
  | { status: "open"; grant: DuskRewardGrant }
  | { status: "unavailable"; reason: string };

export type DuskNicknamePurchaseResult =
  | { status: "applied" }
  | { status: "already_active" }
  /** Funds stay held until the nickname is verified or Discord's refusal is proven. */
  | { status: "pending" }
  /** Nothing was changed and the request holds no funds. */
  | { status: "not_applied" }
  | { status: "insufficient" }
  | { status: "unavailable"; reason: string };

const ADMISSION_REASON = {
  duskit_off: "Duskits are turned off here.",
  inactive_runtime: "Purchases are not available right now.",
  not_enrolled: "Open /duskit in this server first.",
  held: "New purchases are on hold.",
  unavailable: "Market settings are unavailable.",
} as const;

const CHANGED = "The offer changed while you confirmed. Check it again.";

const quoteKey = (previous: string | null, proposed: string): string =>
  createHash("sha256").update(JSON.stringify([previous, proposed])).digest("hex").slice(0, 12);

const trackedClans = (deps: Deps) =>
  (deps.listTrackedClans ?? (() => prisma.trackedClan.findMany({ select: { tag: true, name: true, shortName: true } })))();

const openGrant = (scope: Scope) =>
  findOpenDuskGrant({ guildId: scope.guildId, discordUserId: scope.discordUserId, effectKey: DUSK_NICKNAME_EFFECT_KEY });

/** Purpose: what this member would get right now. Read-only: no row, no hold and no Discord change. */
export async function quoteDuskNickname(input: Scope & Deps & { gateway: DuskNicknameGateway }): Promise<DuskNicknameQuote> {
  const unavailable = (reason: string): DuskNicknameQuote => ({ status: "unavailable", reason });
  const grant = await openGrant(input);
  if (grant) return { status: "open", grant };

  const sale = await readDuskNicknameSale(input.guildId, input.env);
  if (sale.status === "off_sale") return unavailable(sale.reason);
  const admission = await checkDuskRewardAdmission({ ...input, requiresActiveRuntime: true });
  if (admission.status === "closed") return unavailable(ADMISSION_REASON[admission.reason]);

  const problem = await input.gateway.problem(input.discordUserId);
  if (problem) return unavailable(problem);
  const member = await input.gateway.read(input.discordUserId);
  if (member.status !== "present") return unavailable("Your current nickname could not be checked.");
  const cleanup = cleanupTrackedClanNickname(member.displayName, await trackedClans(input));
  if (!cleanup.removedSuffix || !cleanup.cleanedNickname) {
    return unavailable("Your nickname has no clan tag to remove.");
  }
  return {
    status: "ready",
    current: member.displayName,
    proposed: cleanup.cleanedNickname,
    previous: member.nickname,
    priceDuskits: sale.priceDuskits,
    revision: sale.revision,
    key: quoteKey(member.nickname, cleanup.cleanedNickname),
  };
}

/**
 * Purpose: buy what was shown, or finish a purchase already in progress. Safe to repeat: a member has one
 * open nickname grant, and only one caller ever sends its request. `requestId` must hold no Discord ID.
 */
export async function purchaseDuskNickname(
  input: Scope & Deps & { gateway: DuskNicknameGateway; requestId: string; revision: number; key: string; now?: Date },
): Promise<DuskNicknamePurchaseResult> {
  const result = await runPurchase(input);
  dozzleLog.info(`[dusk-rewards] event=nickname_purchase status=${result.status}`);
  return result;
}

async function runPurchase(
  input: Parameters<typeof purchaseDuskNickname>[0],
): Promise<DuskNicknamePurchaseResult> {
  const replay = await prisma.duskRewardGrant.findFirst({
    where: {
      guildId: input.guildId,
      discordUserId: input.discordUserId,
      sourceType: "nickname",
      sourceId: input.requestId,
    },
  });
  if (replay && replay.state !== "PENDING") {
    return { status: replay.state === "ACTIVE" ? "already_active" : "not_applied" };
  }

  const quote = await quoteDuskNickname(input);
  if (quote.status === "open") return resume(quote.grant, input.gateway, input.now);
  if (quote.status === "unavailable") return { status: "unavailable", reason: quote.reason };
  if (quote.revision !== input.revision || quote.key !== input.key) return { status: "unavailable", reason: CHANGED };

  try {
    await duskLedgerService.reserve(
      {
        guildId: input.guildId,
        discordUserId: input.discordUserId,
        amount: quote.priceDuskits,
        sourceEventType: "dusk-nickname",
        sourceEventId: input.requestId,
        idempotencyKey: `dusk-nickname:${input.requestId}`,
        reason: "Dusk Market: clean nickname",
      },
      async (tx, reservation) => {
        await createDuskGrant(
          tx,
          {
            guildId: input.guildId,
            discordUserId: input.discordUserId,
            sourceType: "nickname",
            sourceId: input.requestId,
            effectKey: DUSK_NICKNAME_EFFECT_KEY,
            previousNickname: quote.previous,
            appliedNickname: quote.proposed,
            durationSeconds: DUSK_CLEAN_NICKNAME_DAYS * DUSK_SECONDS_PER_DAY,
            priceDuskits: quote.priceDuskits,
            configRevision: quote.revision,
            reservationId: reservation.id,
          },
          input.now,
        );
      },
      async (tx) => {
        await assertDuskRewardPurchaseOpenInTx(input.guildId, tx, true, input.env);
        const authority = await getDuskGuildEconomyAuthorityLocked(input.guildId, tx, input.env);
        if (authority.source !== "database" || authority.config.revision !== quote.revision || authority.config.market.mode !== "open") {
          throw new DuskGuildEconomyPurchaseConfigChangedError();
        }
      },
    );
  } catch (error) {
    // A concurrent confirmation may have taken the one open slot or the funds first.
    const concurrent = await openGrant(input);
    if (concurrent) return resume(concurrent, input.gateway, input.now);
    if (error instanceof DuskInsufficientBalanceError) return { status: "insufficient" };
    if (error instanceof DuskMarketPurchaseClosedError) return { status: "unavailable", reason: ADMISSION_REASON.held };
    if (error instanceof DuskGuildEconomyPurchaseConfigChangedError) return { status: "unavailable", reason: CHANGED };
    throw error;
  }
  const created = await openGrant(input);
  return created ? deliver(created, input.gateway, input.now) : { status: "not_applied" };
}

/** Purpose: the member's "check delivery": finish their own admitted purchase, or report there is none. */
export async function finishDuskNickname(
  input: Scope & { gateway: DuskNicknameGateway; now?: Date },
): Promise<DuskNicknamePurchaseResult> {
  const grant = await openGrant(input);
  return grant ? resume(grant, input.gateway, input.now) : { status: "not_applied" };
}

/**
 * Purpose: an administrator's look at a stuck pending nickname. It acts only on what a fresh read proves and
 * never sends the change again. "held" means the outcome is still unknown. The caller owns authorization.
 */
export async function reconcileDuskNicknamePurchase(
  input: Scope & { gateway: DuskNicknameGateway; now?: Date },
): Promise<"settled" | "released" | "held" | "none"> {
  const grant = await openGrant(input);
  if (!grant || grant.state !== "PENDING") return "none";
  await reconcileDuskNicknameGrant(grant, input.gateway, input.now);
  const { state } = await prisma.duskRewardGrant.findUniqueOrThrow({ where: { id: grant.id } });
  return state === "ACTIVE" ? "settled" : state === "FAILED" ? "released" : "held";
}

function resume(grant: DuskRewardGrant, gateway: DuskNicknameGateway, now?: Date): Promise<DuskNicknamePurchaseResult> {
  return grant.state === "ACTIVE" ? Promise.resolve({ status: "already_active" }) : deliver(grant, gateway, now);
}

/** Sends the grant's one request if nobody has, then settles, releases or keeps holding on evidence. */
async function deliver(grant: DuskRewardGrant, gateway: DuskNicknameGateway, now?: Date): Promise<DuskNicknamePurchaseResult> {
  if (grant.grantAttemptedAt === null) {
    const member = await gateway.read(grant.discordUserId);
    if (member.status === "unknown") return { status: "pending" };
    // A purchase resumed after the member left or renamed themselves no longer matches what they confirmed.
    const stale = member.status === "member_absent" || member.nickname !== grant.previousNickname ||
      Boolean(await gateway.problem(grant.discordUserId));
    if (stale) {
      await release(grant, "never_attempted", "The nickname could no longer be applied as confirmed");
    } else if (await claimDuskGrantAttempt(grant.id)) {
      if ((await gateway.set(grant.discordUserId, grant.appliedNickname)) === "rejected") {
        // Recorded before anything else can fail, so the proof survives an interrupted release.
        await recordDuskGrantRejected(grant.id);
      }
    }
  }
  return resolve(grant.id, gateway, now);
}

/** Purpose: settle or release from evidence only. It never sends the request. */
async function resolve(grantId: string, gateway: DuskNicknameGateway, now?: Date): Promise<DuskNicknamePurchaseResult> {
  const grant = await prisma.duskRewardGrant.findUniqueOrThrow({ where: { id: grantId } });
  if (grant.state === "PENDING") {
    if (grant.grantRejectedAt) {
      await release(grant, "rejected", "Discord refused the nickname change");
    } else if (grant.grantAttemptedAt) {
      const member = await gateway.read(grant.discordUserId);
      if (member.status !== "present" || member.nickname !== grant.appliedNickname) return { status: "pending" };
      await settle(grant, now);
    } else {
      return { status: "pending" };
    }
  }
  const current = await prisma.duskRewardGrant.findUniqueOrThrow({ where: { id: grantId } });
  if (current.state === "PENDING") return { status: "pending" };
  return { status: current.state === "ACTIVE" ? "applied" : "not_applied" };
}

async function settle(grant: DuskRewardGrant, now?: Date): Promise<void> {
  try {
    await duskLedgerService.settle(
      { guildId: grant.guildId, reservationId: grant.reservationId!, reason: "Nickname change verified" },
      (tx) => activateDuskGrant(tx, grant.id, now),
    );
  } catch (error) {
    // Already resolved by another caller; the grant's own state says how.
    if (!(error instanceof DuskReservationStateError || error instanceof DuskGrantTransitionError)) throw error;
  }
}

async function release(grant: DuskRewardGrant, proof: DuskNonDeliveryProof, reason: string): Promise<void> {
  try {
    await duskLedgerService.release(
      { guildId: grant.guildId, reservationId: grant.reservationId!, reason },
      (tx) => failDuskGrant(tx, grant.id, proof, reason),
    );
  } catch (error) {
    if (!(error instanceof DuskReservationStateError || error instanceof DuskGrantTransitionError)) throw error;
  }
}

/** Purpose: the scheduler's look at a pending grant. A grant never sent is refunded; none is sent from here. */
export async function reconcileDuskNicknameGrant(
  grant: DuskRewardGrant,
  gateway: DuskNicknameGateway,
  now = new Date(),
): Promise<DuskGrantStep> {
  if (grant.grantAttemptedAt === null) await release(grant, "never_attempted", "The nickname change was never sent");
  const result = await resolve(grant.id, gateway, now);
  return result.status === "pending" ? { status: "retry", problem: "the nickname change is not confirmed" } : { status: "done" };
}

/** Purpose: put the earlier nickname back after expiry, only while the member still shows what Dusk applied. */
export async function expireDuskNicknameGrant(
  grant: DuskRewardGrant,
  gateway: DuskNicknameGateway,
  now = new Date(),
  deps: Deps = {},
): Promise<DuskGrantStep> {
  const retry = (problem: string): DuskGrantStep => ({ status: "retry", problem });
  const end = async (reason: string): Promise<DuskGrantStep> => {
    await endDuskGrant({ id: grant.id, outcome: "EXPIRED", reason, now });
    return { status: "done" };
  };
  const member = await gateway.read(grant.discordUserId);
  if (member.status === "member_absent") return retry("the member is not in the server");
  if (member.status === "unknown") return retry("the nickname could not be read");
  const plan = planNicknameRestore({
    appliedNickname: grant.appliedNickname!,
    previousNickname: grant.previousNickname,
    currentNickname: member.nickname,
  });
  if (plan.action === "leave") return end("The member changed the nickname; it was left as is");
  const restored = await planDuskRestoredNickname({
    previous: plan.nickname,
    trackedClans: await trackedClans(deps),
    memberClanTags: () => (deps.listMemberClanTags ?? listDuskMemberClanTags)(grant.discordUserId),
  });
  if (restored === undefined) return retry("the member's current clan could not be confirmed");
  if (restored === member.nickname) return end("The member left the clan; the clean nickname was left as is");
  const problem = await gateway.problem(grant.discordUserId);
  if (problem) return retry(problem);
  if ((await gateway.set(grant.discordUserId, restored)) === "rejected") return retry("Discord refused the restore");
  const after = await gateway.read(grant.discordUserId);
  return after.status === "present" && after.nickname === restored
    ? end("The earlier nickname was restored")
    : retry("the restore is not confirmed");
}
