import { DuskEntitlement, DuskEntitlementState, Prisma } from "@prisma/client";
import {
  DiscordAPIError,
  Guild,
  PermissionFlagsBits,
  REST,
  type RESTOptions,
  Routes,
} from "discord.js";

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
  getDuskMarketGuildConfig,
  isDuskMarketActiveRuntime,
  isDuskMarketPurchasingEnabled,
} from "./DuskMarketService";
import { duskMarketEligibilityProvider } from "./DuskMarketEligibilityService";
import {
  assertDuskMarketPurchaseOpenForReservation,
  DuskMarketPurchaseClosedError,
  isDuskMarketPurchaseOpen,
} from "./DuskMarketPurchaseControl";
import {
  assertDuskGuildEconomyMarketSnapshotForReservation,
  DuskGuildEconomyPurchaseConfigChangedError,
} from "./DuskGuildEconomySettings";

/**
 * Role-backed Dusk Market entitlements. The price is held while the role is delivered, spent only after a
 * fresh read shows the role on the member, and returned only when delivery definitely did not happen.
 * Anything uncertain stays held and is never granted a second time.
 */

export type DuskRoleRead = "present" | "absent" | "member_absent" | "unknown";
/**
 * "rejected" means Discord definitely refused the only request sent, so the role cannot still arrive;
 * anything less certain is "unknown".
 */
export type DuskRoleGrant = "accepted" | "rejected" | "unknown";

export interface DuskRoleGateway {
  /** Why the bot may not grant this role here, or null when it safely can. */
  grantProblem(roleId: string): Promise<string | null>;
  /** Must read current Discord state, never a cached member. */
  read(userId: string, roleId: string): Promise<DuskRoleRead>;
  grant(userId: string, roleId: string): Promise<DuskRoleGrant>;
}

const UNKNOWN_MEMBER = 10007;

/** A purchasable role is cosmetic; one that carries moderation or management power is never sold. */
const PRIVILEGED_PERMISSIONS = [
  PermissionFlagsBits.Administrator,
  PermissionFlagsBits.ManageGuild,
  PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.ManageWebhooks,
  PermissionFlagsBits.ManageMessages,
  PermissionFlagsBits.ManageNicknames,
  PermissionFlagsBits.KickMembers,
  PermissionFlagsBits.BanMembers,
  PermissionFlagsBits.ModerateMembers,
  PermissionFlagsBits.MentionEveryone,
];

/**
 * Purpose: a REST client that sends a role grant once. The shared client resends after a timeout or server
 * error, so a later refusal would not prove that an earlier attempt cannot still succeed.
 */
export function createSingleAttemptRest(token: string, options: Partial<RESTOptions> = {}): REST {
  return new REST({ ...options, retries: 0, hashSweepInterval: 0, handlerSweepInterval: 0 }).setToken(token);
}

const grantClients = new WeakMap<Guild["client"], REST>();

function grantClientFor(client: Guild["client"]): REST {
  let rest = grantClients.get(client);
  if (!rest) {
    rest = createSingleAttemptRest(client.token!);
    grantClients.set(client, rest);
  }
  return rest;
}

export function createDiscordRoleGateway(
  guild: Guild,
  grantRest?: Pick<REST, "put"> & Partial<Pick<REST, "delete">>,
  options: { reason?: string } = {},
): DuskRoleGateway & { remove(userId: string, roleId: string): Promise<DuskRoleGrant> } {
  return {
    async grantProblem(roleId) {
      try {
        // Role IDs belong to one guild, so a role configured from another server is simply not found.
        const role = await guild.roles.fetch(roleId, { force: true });
        if (!role || role.id === guild.id || role.managed) return "The giveaway role is not set up in this server.";
        if (role.permissions.any(PRIVILEGED_PERMISSIONS)) return "The giveaway role carries staff permissions.";
        const bot = await guild.members.fetchMe({ force: true });
        if (!bot.permissions.has(PermissionFlagsBits.ManageRoles)) return "Dusk lacks the Manage Roles permission.";
        return bot.roles.highest.comparePositionTo(role) > 0
          ? null
          : "The giveaway role is not below Dusk's highest role.";
      } catch {
        return "The giveaway role could not be checked.";
      }
    },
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
        const rest = grantRest ?? grantClientFor(guild.client);
        await rest.put(Routes.guildMemberRole(guild.id, userId, roleId), { reason: options.reason ?? "Dusk Market purchase" });
        return "accepted";
      } catch (error) {
        return error instanceof DiscordAPIError && (error.status === 403 || error.status === 404)
          ? "rejected"
          : "unknown";
      }
    },
    async remove(userId, roleId) {
      try {
        const rest = grantRest?.delete ? (grantRest as Pick<REST, "delete">) : grantClientFor(guild.client);
        await rest.delete(Routes.guildMemberRole(guild.id, userId, roleId), { reason: "Dusk reward ended" });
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
  /** Funds stay held until the role is verified or non-delivery is proven. */
  | { status: "pending" }
  /** Delivery definitely failed or the entitlement ended; the reported request holds no funds. */
  | { status: "not_delivered" };

type MemberScope = { guildId: string; discordUserId: string };

export type DuskEntitlementServiceOptions = {
  eligibilityProvider?: DuskMarketEligibilityProvider;
  env?: NodeJS.ProcessEnv;
};

const item = DUSK_MARKET_ITEM;

/** Why a hold may be returned: no grant was ever sent, or Discord refused the one that was. */
type NonDeliveryProof = "never_attempted" | "rejected";

class UnprovenNonDeliveryError extends Error {}

function ownedBy(scope: MemberScope): Prisma.DuskEntitlementWhereInput {
  return {
    guildId: scope.guildId,
    reservation: { wallet: { identity: { binding: { is: { discordUserId: scope.discordUserId } } } } },
  };
}

export class DuskEntitlementService {
  constructor(private readonly options: DuskEntitlementServiceOptions = {}) {}

  private get eligibility(): DuskMarketEligibilityProvider {
    return this.options.eligibilityProvider ?? duskMarketEligibilityProvider;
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
    input: MemberScope & { requestId: string; roles: DuskRoleGateway; expectedConfigRevision?: number | null },
  ): Promise<DuskPurchaseResult> {
    const result = await this.runPurchase(input);
    dozzleLog.info(`[dusk-market] purchase item=${item.key} status=${result.status}`);
    return result;
  }

  private async runPurchase(
    input: MemberScope & { requestId: string; roles: DuskRoleGateway; expectedConfigRevision?: number | null },
  ): Promise<DuskPurchaseResult> {
    const guildConfig = await getDuskMarketGuildConfig(input.guildId, this.options.env);
    if (!isDuskMarketActiveRuntime(this.options.env)) return { status: "disabled" };
    if (guildConfig.source === "unavailable") return { status: "unavailable", reason: "Market settings are unavailable. Nothing was charged." };
    if (guildConfig.source === "legacy" && !isDuskMarketPurchasingEnabled(input.guildId, this.options.env)) return { status: "disabled" };

    const replay = await prisma.duskEntitlement.findFirst({
      where: { ...ownedBy(input), requestId: input.requestId },
    });
    if (replay) {
      if (replay.state === DuskEntitlementState.PENDING) return this.deliver(replay, input, false);
      return replay.state === DuskEntitlementState.ACTIVE ? { status: "delivered" } : { status: "not_delivered" };
    }

    const open = await this.findOpen(input);
    if (open) return this.resume(open, input);

    if (guildConfig.source === "database" && !guildConfig.enabled) return { status: "disabled" };
    if (guildConfig.source === "database" && input.expectedConfigRevision !== undefined && input.expectedConfigRevision !== guildConfig.revision) {
      return { status: "unavailable", reason: "Market settings changed while you confirmed. Refresh the preview and try again." };
    }

    // A durable operator hold blocks only a new reservation. A reservation already recorded above may finish.
    if (!(await isDuskMarketPurchaseOpen(input.guildId, prisma, this.options.env))) return { status: "disabled" };

    const eligibility = await this.eligibility.evaluate(input);
    if (eligibility.status !== "eligible") return { status: eligibility.status, reason: eligibility.reason };

    const roleId = guildConfig.roleId;
    if (!roleId) return { status: "unavailable", reason: "The giveaway role is not set up for this server." };
    const problem = await input.roles.grantProblem(roleId);
    if (problem) return { status: "unavailable", reason: problem };

    const role = await input.roles.read(input.discordUserId, roleId);
    if (role === "present") return { status: "role_already_held" };
    if (role !== "absent") return { status: "unavailable", reason: "Your current Discord roles could not be checked." };

    let entitlement: DuskEntitlement | null = null;
    try {
      await duskLedgerService.reserve(
        {
          guildId: input.guildId,
          discordUserId: input.discordUserId,
          amount: guildConfig.item.priceDuskits,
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
              roleId,
              reservationId: reservation.id,
              requestId: input.requestId,
            },
          });
        },
        async (tx) => {
          if (guildConfig.source === "database") {
            await assertDuskGuildEconomyMarketSnapshotForReservation(input.guildId, guildConfig.revision!, tx, this.options.env);
          }
          await assertDuskMarketPurchaseOpenForReservation(input.guildId, tx, this.options.env, guildConfig.source === "database");
        },
      );
    } catch (error) {
      // A concurrent purchase may have taken the slot or the funds first.
      const concurrent = await this.findOpen(input);
      if (concurrent) return this.resume(concurrent, input);
      if (error instanceof DuskMarketPurchaseClosedError) return { status: "disabled" };
      if (error instanceof DuskGuildEconomyPurchaseConfigChangedError) return { status: "unavailable", reason: "Market settings changed while you confirmed. Refresh the preview and try again." };
      if (error instanceof DuskInsufficientBalanceError) return { status: "insufficient" };
      throw error;
    }
    // A replayed reservation creates nothing; the entitlement it belongs to is then already recorded.
    const created = entitlement ?? (await this.findOpen(input));
    return created ? this.deliver(created, input, true) : { status: "not_delivered" };
  }

  /**
   * Purpose: resolve a held purchase from evidence, without ever sending a grant. A present role is charged.
   * The hold returns only when the role is absent and no grant was sent or Discord refused it. An absent role
   * after an uncertain grant proves nothing, so it stays held; granting the role by hand and reconciling
   * again settles it. Works while purchasing is disabled. The caller owns authorization.
   */
  async reconcile(
    input: MemberScope & { entitlementId: string; reason: string; roles: DuskRoleGateway },
  ): Promise<"delivered" | "released" | "held" | "refused"> {
    const entitlement = await prisma.duskEntitlement.findFirst({
      where: { ...ownedBy(input), id: input.entitlementId, state: DuskEntitlementState.PENDING },
    });
    if (!entitlement) return "refused";
    const role = await input.roles.read(input.discordUserId, entitlement.roleId);
    if (role === "present") {
      return (await this.settleDelivered(entitlement)) === "delivered" ? "delivered" : "refused";
    }
    if (role === "unknown") return "held";
    const proof = entitlement.grantRejectedAt ? "rejected" : "never_attempted";
    try {
      await this.release(entitlement, input.reason, proof);
    } catch (error) {
      if (error instanceof UnprovenNonDeliveryError) return "held";
      if (error instanceof DuskReservationStateError) return "refused";
      throw error;
    }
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
    // A purchase resumed before any grant was attempted is re-checked first.
    if (!justPurchased && entitlement.grantAttemptedAt === null) {
      const recheck = await this.recheck(entitlement, input);
      if (recheck) {
        try {
          await this.release(entitlement, "Not eligible when delivery resumed", "never_attempted");
          return { status: recheck.status, reason: recheck.reason };
        } catch (error) {
          // Another caller sent the grant or settled meanwhile; only verify from here on.
          if (!(error instanceof UnprovenNonDeliveryError || error instanceof DuskReservationStateError)) throw error;
        }
      }
    }

    // Only the caller that wins this claim may ever call Discord to add the role.
    const claim = await prisma.duskEntitlement.updateMany({
      where: { id: entitlement.id, state: DuskEntitlementState.PENDING, grantAttemptedAt: null },
      data: { grantAttemptedAt: new Date() },
    });
    if (claim.count === 1 && (await input.roles.grant(input.discordUserId, entitlement.roleId)) === "rejected") {
      // Recorded before anything else can fail, so the proof survives an interrupted release.
      await prisma.duskEntitlement.updateMany({
        where: { id: entitlement.id, state: DuskEntitlementState.PENDING },
        data: { grantRejectedAt: new Date() },
      });
    }

    const current = await prisma.duskEntitlement.findUniqueOrThrow({ where: { id: entitlement.id } });
    if (current.state !== DuskEntitlementState.PENDING) {
      return current.state === DuskEntitlementState.ACTIVE ? { status: "delivered" } : { status: "not_delivered" };
    }

    const role = await input.roles.read(input.discordUserId, current.roleId);
    if (role === "present") return { status: await this.settleDelivered(current) };
    if (current.grantRejectedAt && role !== "unknown") {
      try {
        await this.release(current, "Discord refused the role grant", "rejected");
      } catch (error) {
        if (!(error instanceof DuskReservationStateError)) throw error;
        return { status: await this.settleDelivered(current) };
      }
      return { status: "not_delivered" };
    }
    return { status: "pending" };
  }

  /** Why a purchase that never reached Discord must not be delivered now, or null to deliver it. */
  private async recheck(
    entitlement: DuskEntitlement,
    input: MemberScope & { roles: DuskRoleGateway },
  ): Promise<{ status: "ineligible" | "unavailable"; reason: string } | null> {
    const eligibility = await this.eligibility.evaluate(input);
    if (eligibility.status !== "eligible") return eligibility;
    // The entitlement snapshots its original role and reservation amount. Later catalog edits are prospective.
    const problem = await input.roles.grantProblem(entitlement.roleId);
    return problem ? { status: "unavailable", reason: problem } : null;
  }

  /** Spends the hold for a verified role; a hold already resolved elsewhere reports that outcome. */
  private async settleDelivered(entitlement: DuskEntitlement): Promise<"delivered" | "not_delivered"> {
    try {
      await duskLedgerService.settle(
        { guildId: entitlement.guildId, reservationId: entitlement.reservationId, reason: "Role delivery verified" },
        async (tx) => {
          await this.transition(tx, entitlement.id, {
            state: DuskEntitlementState.ACTIVE,
            activatedAt: new Date(),
          });
        },
      );
      return "delivered";
    } catch (error) {
      if (!(error instanceof DuskReservationStateError)) throw error;
      const current = await prisma.duskEntitlement.findUnique({ where: { id: entitlement.id } });
      return current?.state === DuskEntitlementState.ACTIVE ? "delivered" : "not_delivered";
    }
  }

  private async release(entitlement: DuskEntitlement, reason: string, proof: NonDeliveryProof): Promise<void> {
    await duskLedgerService.release(
      { guildId: entitlement.guildId, reservationId: entitlement.reservationId, reason },
      async (tx) => {
        // The proof is re-checked inside the release transaction, where a competing grant claim cannot slip in.
        const failed = await tx.duskEntitlement.updateMany({
          where: {
            id: entitlement.id,
            state: DuskEntitlementState.PENDING,
            ...(proof === "rejected" ? { grantRejectedAt: { not: null } } : { grantAttemptedAt: null }),
          },
          data: { state: DuskEntitlementState.FAILED, endedAt: new Date(), endReason: reason.slice(0, 500) },
        });
        if (failed.count !== 1) throw new UnprovenNonDeliveryError("Non-delivery of the role is not proven.");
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
