import { DuskEntitlement, DuskEntitlementState, Prisma } from "@prisma/client";
import { DiscordAPIError, Guild } from "discord.js";

import { dozzleLog } from "../helper/dozzleLogger";
import { prisma } from "../prisma";
import {
  DuskInsufficientBalanceError,
  DuskReservationStateError,
  duskLedgerService,
} from "./DuskLedgerService";
import {
  DUSK_MARKET_ITEM,
  DuskMarketEligibilityProvider,
  isDuskMarketPurchasingEnabled,
  unavailableEligibilityProvider,
} from "./DuskMarketService";

/**
 * Role-backed Dusk Market entitlements. The price is held while the role is delivered, spent only after a
 * fresh read shows the role on the member, and returned only when delivery definitely did not happen.
 * Anything uncertain stays held and is never granted a second time.
 */

export type DuskRoleRead = "present" | "absent" | "member_absent" | "unknown";
/** "rejected" means Discord definitely refused the change; anything less certain is "unknown". */
export type DuskRoleGrant = "accepted" | "rejected" | "unknown";

export interface DuskRoleGateway {
  /** Must read current Discord state, never a cached member. */
  read(userId: string, roleId: string): Promise<DuskRoleRead>;
  grant(userId: string, roleId: string): Promise<DuskRoleGrant>;
}

const UNKNOWN_MEMBER = 10007;

export function createDiscordRoleGateway(guild: Guild): DuskRoleGateway {
  return {
    async read(userId, roleId) {
      try {
        const member = await guild.members.fetch({ user: userId, force: true });
        return member.roles.cache.has(roleId) ? "present" : "absent";
      } catch (error) {
        return error instanceof DiscordAPIError && error.code === UNKNOWN_MEMBER ? "member_absent" : "unknown";
      }
    },
    async grant(userId, roleId) {
      try {
        await guild.members.addRole({ user: userId, role: roleId, reason: "Dusk Market purchase" });
        return "accepted";
      } catch (error) {
        return error instanceof DiscordAPIError && (error.status === 403 || error.status === 404)
          ? "rejected"
          : "unknown";
      }
    },
  };
}

export type DuskPurchaseResult =
  | { status: "disabled" }
  | { status: "ineligible" | "unavailable"; reason: string }
  | { status: "insufficient" }
  /** The member already carries the role without a Dusk entitlement; nothing was charged. */
  | { status: "role_already_held" }
  | { status: "already_active" }
  | { status: "delivered" }
  /** Funds stay held until delivery is confirmed or an administrator resolves it. */
  | { status: "pending" }
  /** Delivery definitely failed or the entitlement ended; the reported request holds no funds. */
  | { status: "not_delivered" };

type MemberScope = { guildId: string; discordUserId: string };

export type DuskEntitlementServiceOptions = {
  eligibilityProvider?: DuskMarketEligibilityProvider;
  env?: NodeJS.ProcessEnv;
};

const item = DUSK_MARKET_ITEM;

function ownedBy(scope: MemberScope): Prisma.DuskEntitlementWhereInput {
  return {
    guildId: scope.guildId,
    reservation: { wallet: { identity: { binding: { is: { discordUserId: scope.discordUserId } } } } },
  };
}

export class DuskEntitlementService {
  constructor(private readonly options: DuskEntitlementServiceOptions = {}) {}

  private get eligibility(): DuskMarketEligibilityProvider {
    return this.options.eligibilityProvider ?? unavailableEligibilityProvider;
  }

  /** Purpose: the member's one open (pending or active) entitlement for the item. Read-only. */
  async findOpen(scope: MemberScope): Promise<DuskEntitlement | null> {
    return prisma.duskEntitlement.findFirst({
      where: {
        ...ownedBy(scope),
        itemKey: item.key,
        state: { in: [DuskEntitlementState.PENDING, DuskEntitlementState.ACTIVE] },
      },
    });
  }

  /**
   * Purpose: buy the item, or finish a purchase already in progress. Safe to repeat with the same or a new
   * request ID: a member can never hold two open entitlements or be charged twice.
   */
  async purchase(
    input: MemberScope & { requestId: string; roles: DuskRoleGateway },
  ): Promise<DuskPurchaseResult> {
    const result = await this.runPurchase(input);
    dozzleLog.info(`[dusk-market] purchase item=${item.key} status=${result.status}`);
    return result;
  }

  private async runPurchase(
    input: MemberScope & { requestId: string; roles: DuskRoleGateway },
  ): Promise<DuskPurchaseResult> {
    if (!isDuskMarketPurchasingEnabled(input.guildId, this.options.env)) return { status: "disabled" };

    const replay = await prisma.duskEntitlement.findFirst({
      where: { ...ownedBy(input), requestId: input.requestId },
    });
    if (replay) {
      if (replay.state === DuskEntitlementState.PENDING) return this.deliver(replay, input, false);
      return replay.state === DuskEntitlementState.ACTIVE ? { status: "delivered" } : { status: "not_delivered" };
    }

    const open = await this.findOpen(input);
    if (open) return this.resume(open, input);

    const eligibility = await this.eligibility.evaluate(input);
    if (eligibility.status !== "eligible") return { status: eligibility.status, reason: eligibility.reason };

    const role = await input.roles.read(input.discordUserId, item.roleId);
    if (role === "present") return { status: "role_already_held" };
    if (role !== "absent") return { status: "unavailable", reason: "Your current Discord roles could not be checked." };

    let entitlement: DuskEntitlement | null = null;
    try {
      await duskLedgerService.reserve(
        {
          guildId: input.guildId,
          discordUserId: input.discordUserId,
          amount: item.priceDuskits,
          sourceEventType: "dusk-market",
          sourceEventId: input.requestId,
          idempotencyKey: `dusk-market:${input.requestId}`,
          reason: `Dusk Market: ${item.name}`,
        },
        async (tx, reservation) => {
          entitlement = await tx.duskEntitlement.create({
            data: {
              guildId: input.guildId,
              walletId: reservation.walletId,
              itemKey: item.key,
              roleId: item.roleId,
              reservationId: reservation.id,
              requestId: input.requestId,
            },
          });
        },
      );
    } catch (error) {
      // A concurrent purchase may have taken the slot or the funds first.
      const concurrent = await this.findOpen(input);
      if (concurrent) return this.resume(concurrent, input);
      if (error instanceof DuskInsufficientBalanceError) return { status: "insufficient" };
      throw error;
    }
    // A replayed reservation creates nothing; the entitlement it belongs to is then already recorded.
    const created = entitlement ?? (await this.findOpen(input));
    return created ? this.deliver(created, input, true) : { status: "not_delivered" };
  }

  /**
   * Purpose: release a held purchase after an administrator has established that delivery failed.
   * Refused while the role is present or cannot be read. The caller owns authorization.
   */
  async releaseUndelivered(
    input: MemberScope & { entitlementId: string; reason: string; roles: DuskRoleGateway },
  ): Promise<"released" | "refused"> {
    const entitlement = await prisma.duskEntitlement.findFirst({
      where: { ...ownedBy(input), id: input.entitlementId, state: DuskEntitlementState.PENDING },
    });
    if (!entitlement) return "refused";
    const role = await input.roles.read(input.discordUserId, entitlement.roleId);
    if (role !== "absent" && role !== "member_absent") return "refused";
    await this.release(entitlement, input.reason);
    return "released";
  }

  /**
   * Purpose: close an active entitlement. CONSUMED records a verified giveaway win after a leader removed
   * the role; REVOKED records an administrator's technical correction (refunded separately by ledger
   * reversal). A missing role alone never ends it. The caller owns authorization.
   */
  async end(
    input: MemberScope & {
      entitlementId: string;
      outcome: "CONSUMED" | "REVOKED";
      actorDiscordUserId: string;
      reason: string;
      roles: DuskRoleGateway;
    },
  ): Promise<"ended" | "refused"> {
    const entitlement = await prisma.duskEntitlement.findFirst({
      where: { ...ownedBy(input), id: input.entitlementId, state: DuskEntitlementState.ACTIVE },
    });
    const reason = input.reason.trim();
    if (!entitlement || !reason || reason.length > 500) return "refused";
    const role = await input.roles.read(input.discordUserId, entitlement.roleId);
    if (role !== "absent" && role !== "member_absent") return "refused";
    const endedByIdentityId = await duskLedgerService.ensureIdentity(input.actorDiscordUserId);
    const ended = await prisma.duskEntitlement.updateMany({
      where: { id: entitlement.id, state: DuskEntitlementState.ACTIVE },
      data: { state: input.outcome, endedAt: new Date(), endReason: reason, endedByIdentityId },
    });
    return ended.count === 1 ? "ended" : "refused";
  }

  private async resume(
    entitlement: DuskEntitlement,
    input: MemberScope & { roles: DuskRoleGateway },
  ): Promise<DuskPurchaseResult> {
    if (entitlement.state === DuskEntitlementState.ACTIVE) return { status: "already_active" };
    return this.deliver(entitlement, input, false);
  }

  private async deliver(
    entitlement: DuskEntitlement,
    input: MemberScope & { roles: DuskRoleGateway },
    justPurchased: boolean,
  ): Promise<DuskPurchaseResult> {
    // A purchase resumed before any grant was attempted is re-checked, before the claim so a failed check
    // leaves it resumable.
    const recheck =
      !justPurchased && entitlement.grantAttemptedAt === null ? await this.eligibility.evaluate(input) : null;
    // Only the caller that wins this claim may ever call Discord to add the role, or act on its refusal.
    const claim = await prisma.duskEntitlement.updateMany({
      where: { id: entitlement.id, state: DuskEntitlementState.PENDING, grantAttemptedAt: null },
      data: { grantAttemptedAt: new Date() },
    });
    let grant: DuskRoleGrant | null = null;
    if (claim.count === 1) {
      if (recheck && recheck.status !== "eligible") {
        await this.release(entitlement, "Not eligible when delivery resumed");
        return { status: recheck.status, reason: recheck.reason };
      }
      grant = await input.roles.grant(input.discordUserId, entitlement.roleId);
    }

    const role = await input.roles.read(input.discordUserId, entitlement.roleId);
    try {
      if (role === "present") {
        await duskLedgerService.settle(
          { guildId: entitlement.guildId, reservationId: entitlement.reservationId, reason: "Role delivery verified" },
          async (tx) => {
            await this.transition(tx, entitlement.id, {
              state: DuskEntitlementState.ACTIVE,
              activatedAt: new Date(),
            });
          },
        );
        return { status: "delivered" };
      }
      if (grant === "rejected" && (role === "absent" || role === "member_absent")) {
        await this.release(entitlement, "Discord refused the role grant");
        return { status: "not_delivered" };
      }
    } catch (error) {
      if (!(error instanceof DuskReservationStateError)) throw error;
      const current = await prisma.duskEntitlement.findUnique({ where: { id: entitlement.id } });
      return current?.state === DuskEntitlementState.ACTIVE ? { status: "delivered" } : { status: "not_delivered" };
    }
    return { status: "pending" };
  }

  private async release(entitlement: DuskEntitlement, reason: string): Promise<void> {
    await duskLedgerService.release(
      { guildId: entitlement.guildId, reservationId: entitlement.reservationId, reason },
      async (tx) => {
        await this.transition(tx, entitlement.id, {
          state: DuskEntitlementState.FAILED,
          endedAt: new Date(),
          endReason: reason.slice(0, 500),
        });
      },
    );
  }

  private async transition(
    tx: Prisma.TransactionClient,
    id: string,
    data: Prisma.DuskEntitlementUpdateManyMutationInput,
  ): Promise<void> {
    const updated = await tx.duskEntitlement.updateMany({ where: { id, state: DuskEntitlementState.PENDING }, data });
    if (updated.count !== 1) throw new Error("The Dusk entitlement was no longer pending.");
  }
}

export const duskEntitlementService = new DuskEntitlementService();
