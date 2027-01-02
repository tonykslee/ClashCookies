/**
 * Purpose: one sponsor's clan-wide +1 order. One reservation covers one DuskRewardGrant per recipient. The
 * hold is spent only when every recipient is verified and returned only when every one is proven not
 * delivered; anything between stays held, because no partial charge or refund is approved.
 * Contract: docs/specs/dusk-market-expansion.md.
 */
import { DuskRewardGrant, DuskRewardGrantState, DuskSponsorship, Prisma } from "@prisma/client";
import { dozzleLog } from "../../helper/dozzleLogger";
import { formatError } from "../../helper/formatError";
import { prisma } from "../../prisma";
import type { DuskRoleGateway } from "../DuskEntitlementService";
import { getDuskGuildEconomyAuthorityLocked } from "../DuskGuildEconomySettings";
import { DuskInsufficientBalanceError, DuskReservationStateError, duskLedgerService } from "../DuskLedgerService";
import { duskMarketEligibilityProvider } from "../DuskMarketEligibilityService";
import { DuskMarketPurchaseClosedError } from "../DuskMarketPurchaseControl";
import type { DuskMarketEligibilityProvider } from "../DuskMarketService";
import { DuskRecipientEligibility, planClanSponsorship } from "../DuskShopEntitlements";
import { assertDuskRewardPurchaseOpenInTx, checkDuskRewardAdmission, DuskRewardAdmission } from "./admission";
import { DUSK_CLAN_PLUS_ONE_EFFECT_KEY } from "./contracts";
import {
  activateDuskGrant,
  claimDuskGrantAttempt,
  createDuskGrant,
  DuskGrantTransitionError,
  DuskNonDeliveryProof,
  endDuskGrant,
  failDuskGrant,
  findOpenDuskGrant,
  recordDuskGrantRejected,
} from "./grantStore";
import { DuskSponsorClan, DuskSponsorshipEvidence, duskSponsorshipEvidence } from "./sponsorshipEvidence";
import { DuskSponsorshipTerms, DuskSponsorshipTermsOptions, readDuskSponsorshipSale } from "./sponsorshipTerms";

type MemberScope = { guildId: string; discordUserId: string };
type Refusal = { status: "refused"; reason: string };

export type DuskSponsorshipPreview =
  | Refusal
  | { status: "choose_clan"; clans: DuskSponsorClan[] }
  | {
      status: "ready";
      clan: DuskSponsorClan;
      clans: DuskSponsorClan[];
      terms: DuskSponsorshipTerms;
      recipients: string[];
      /** Accounts seen in the clan and the distinct Discord members they are linked to. */
      roster: { accounts: number; members: number };
      /** Members left out, by why; `unknown` includes unreadable Discord state. */
      skipped: { alreadyHeld: number; ineligible: number; unknown: number; unlinkedAccounts: number };
    };

export type DuskSponsorshipSummary = {
  sponsorshipId: string;
  state: "PENDING" | "SETTLED" | "RELEASED";
  clanTag: string;
  priceDuskits: number;
  total: number;
  delivered: number;
  pending: number;
  failed: number;
  createdAt: Date;
};

export type DuskSponsorshipPurchase =
  | Refusal
  | { status: "insufficient" }
  /** The eligible count is no longer the one the sponsor confirmed. Nothing was charged. */
  | { status: "count_changed"; count: number }
  | { status: "accepted"; order: DuskSponsorshipSummary };

export type DuskSponsorshipServiceOptions = DuskSponsorshipTermsOptions & {
  eligibilityProvider?: DuskMarketEligibilityProvider;
  evidence?: DuskSponsorshipEvidence;
  now?: () => Date;
};

const CHANGED = "Market settings changed while you confirmed. Refresh and try again.";
const CLOSED: Record<Extract<DuskRewardAdmission, { status: "closed" }>["reason"], string> = {
  duskit_off: "Duskits are turned off here.",
  inactive_runtime: "Purchases are not available from this bot instance.",
  not_enrolled: "Open `/duskit` once to enroll in this server's Duskits economy.",
  held: "New Market purchases are held right now.",
  unavailable: "Market settings are unavailable.",
};

class SponsorshipSettingsChangedError extends Error {}

const refused = (reason: string): Refusal => ({ status: "refused", reason });

const grantsOf = (db: Prisma.TransactionClient, sponsorship: Pick<DuskSponsorship, "id" | "guildId">) =>
  db.duskRewardGrant.findMany({
    where: { guildId: sponsorship.guildId, sourceType: "sponsorship", sourceId: sponsorship.id },
    orderBy: { discordUserId: "asc" },
  });

export type DuskSponsorshipDelivery =
  | { delivered: true }
  | { delivered: false; proof: DuskNonDeliveryProof; reason: string };

export class DuskSponsorshipService {
  constructor(private readonly options: DuskSponsorshipServiceOptions = {}) {}

  private get evidence(): DuskSponsorshipEvidence {
    return this.options.evidence ?? duskSponsorshipEvidence;
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  /** Purpose: everything checked before money moves, and who it would reach. Writes nothing. */
  async preview(input: MemberScope & { clanTag?: string | null; roles: DuskRoleGateway }): Promise<DuskSponsorshipPreview> {
    const env = this.options.env ?? process.env;
    const sale = await readDuskSponsorshipSale(input.guildId, this.options);
    if (sale.status !== "on_sale") return refused(sale.reason);
    const { terms } = sale;
    const admission = await checkDuskRewardAdmission({ ...input, requiresActiveRuntime: true, env });
    if (admission.status !== "open") return refused(CLOSED[admission.reason]);

    const now = this.now();
    const clans = await this.evidence.sponsorClans(input.guildId, input.discordUserId, now);
    if (clans.length === 0) return refused("Dusk does not currently see a linked account of yours in one of this server's clans.");
    if (!(await this.evidence.hasTenure(input.guildId, input.discordUserId, terms.minTenureDays, now))) {
      return refused(`Sponsoring needs ${terms.minTenureDays} days of continuous alliance membership.`);
    }
    const clan = input.clanTag ? clans.find((row) => row.clanTag === input.clanTag) : clans.length === 1 ? clans[0] : null;
    if (!clan) return input.clanTag ? refused("You are no longer seen in that clan.") : { status: "choose_clan", clans };

    const problem =
      (await this.evidence.roleConflict(input.guildId, terms.roleId)) ?? (await input.roles.grantProblem(terms.roleId));
    if (problem) return refused(problem);

    const accounts = await this.evidence.clanAccounts(clan.clanTag, now);
    if (!accounts) return refused("The full roster of that clan cannot be confirmed right now. Nothing can be charged.");
    const members = [...new Set(accounts.flatMap((account) => account.discordUserId ?? []))].sort();
    const held = await prisma.duskRewardGrant.findMany({
      where: {
        guildId: input.guildId,
        discordUserId: { in: members },
        effectKey: DUSK_CLAN_PLUS_ONE_EFFECT_KEY,
        state: { in: [DuskRewardGrantState.PENDING, DuskRewardGrantState.ACTIVE] },
      },
      select: { discordUserId: true },
    });
    const holders = new Set(held.map((row) => row.discordUserId));
    const eligibility = new Map<string, DuskRecipientEligibility>();
    const provider = this.options.eligibilityProvider ?? duskMarketEligibilityProvider;
    for (const discordUserId of members) {
      if (holders.has(discordUserId)) continue;
      const verdict = await provider.evaluate({ guildId: input.guildId, discordUserId });
      eligibility.set(discordUserId, verdict.status === "unavailable" ? "unknown" : verdict.status);
    }
    const plan = planClanSponsorship({ accounts, eligibility, holders });

    const recipients: string[] = [];
    let alreadyHeld = plan.alreadyHeld.length;
    let unknown = plan.unknown.length;
    for (const discordUserId of plan.grant) {
      // A member who already has the role, or cannot be read, is never given a grant for it.
      const role = await input.roles.read(discordUserId, terms.roleId);
      if (role === "absent") recipients.push(discordUserId);
      else if (role === "present") alreadyHeld += 1;
      else if (role === "unknown") unknown += 1;
    }
    if (recipients.length === 0) return refused("No member of that clan can be confirmed eligible for a new entry right now.");
    if (recipients.length > terms.maxRecipients) {
      return refused(`${recipients.length} members are eligible, above the limit of ${terms.maxRecipients} entries per sponsorship.`);
    }
    return {
      status: "ready",
      clan,
      clans,
      terms,
      recipients,
      roster: { accounts: accounts.length, members: members.length },
      skipped: { alreadyHeld, ineligible: plan.ineligible.length, unknown, unlinkedAccounts: plan.unlinkedPlayerTags.length },
    };
  }

  /**
   * Purpose: reserve once for the confirmed count, then send each recipient's role once. Repeating a request
   * ID only reports the order it already made.
   */
  async purchase(
    input: MemberScope & {
      clanTag: string;
      requestId: string;
      expectedRevision: number;
      expectedCount: number;
      roles: DuskRoleGateway;
    },
  ): Promise<DuskSponsorshipPurchase> {
    const replay = await this.replay(input);
    if (replay) return replay;
    const preview = await this.preview(input);
    if (preview.status !== "ready") return preview.status === "refused" ? preview : refused("Choose a clan first.");
    const { terms, recipients, clan } = preview;
    if (terms.configRevision !== input.expectedRevision) return refused(CHANGED);
    if (recipients.length !== input.expectedCount) return { status: "count_changed", count: recipients.length };

    const env = this.options.env ?? process.env;
    let created: DuskSponsorship | null = null;
    try {
      await duskLedgerService.reserve(
        {
          guildId: input.guildId,
          discordUserId: input.discordUserId,
          amount: terms.priceDuskits,
          sourceEventType: "dusk-sponsorship",
          sourceEventId: input.requestId,
          idempotencyKey: `dusk-sponsorship:${input.requestId}`,
          reason: "Dusk Market: clan-wide +1 sponsorship",
        },
        async (tx, reservation) => {
          const order = await tx.duskSponsorship.create({
            data: {
              guildId: input.guildId,
              sponsorDiscordUserId: input.discordUserId,
              clanTag: clan.clanTag,
              requestId: input.requestId,
              reservationId: reservation.id,
              roleId: terms.roleId,
              priceDuskits: terms.priceDuskits,
              configRevision: terms.configRevision,
              recipientCount: recipients.length,
            },
          });
          // One open entry per member is a partial unique index, so a competing sponsor rolls this whole order back.
          for (const discordUserId of recipients) {
            await createDuskGrant(tx, {
              guildId: input.guildId,
              discordUserId,
              sourceType: "sponsorship",
              sourceId: order.id,
              effectKey: DUSK_CLAN_PLUS_ONE_EFFECT_KEY,
              roleId: terms.roleId,
              configRevision: terms.configRevision,
            }, this.now());
          }
          created = order;
        },
        async (tx) => {
          const authority = await getDuskGuildEconomyAuthorityLocked(input.guildId, tx, env);
          if (
            authority.source !== "database" ||
            authority.config.revision !== terms.configRevision ||
            authority.config.market.mode !== "open"
          ) {
            throw new SponsorshipSettingsChangedError();
          }
          await assertDuskRewardPurchaseOpenInTx(input.guildId, tx, true, env);
        },
      );
    } catch (error) {
      const concurrent = await this.replay(input);
      if (concurrent) return concurrent;
      if (error instanceof DuskMarketPurchaseClosedError) return refused(CLOSED.held);
      if (error instanceof SponsorshipSettingsChangedError) return refused(CHANGED);
      if (error instanceof DuskInsufficientBalanceError) return { status: "insufficient" };
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        return refused("Someone in that clan was just sponsored. Nothing was charged; refresh and try again.");
      }
      throw error;
    }
    const order = created as DuskSponsorship | null;
    if (!order) return (await this.replay(input)) ?? refused("That sponsorship could not be recorded.");
    for (const grant of await grantsOf(prisma, order)) await this.deliver(grant, input.roles);
    const summary = await this.summarize(order.id);
    dozzleLog.info(
      `[dusk-rewards] event=sponsorship_ordered order=${order.id} state=${summary.state} delivered=${summary.delivered} total=${summary.total}`,
    );
    return { status: "accepted", order: summary };
  }

  /**
   * Purpose: record what one recipient's evidence shows and, when it is the last open recipient of a uniform
   * order, spend or return the hold in the same transaction. The last grant stays PENDING until then, so an
   * interrupted settlement is picked up again by the scheduler.
   */
  async resolve(grant: DuskRewardGrant, outcome: DuskSponsorshipDelivery): Promise<void> {
    const apply = async (tx: Prisma.TransactionClient) => {
      if (outcome.delivered) await activateDuskGrant(tx, grant.id, this.now());
      else await failDuskGrant(tx, grant.id, outcome.proof, outcome.reason, this.now());
    };
    try {
      const finish = await prisma.$transaction(async (tx) => {
        // Serializes the recipients of one order, so exactly one of them sees itself as the last.
        await tx.$queryRaw`SELECT "id" FROM "DuskSponsorship" WHERE "id" = ${grant.sourceId} FOR UPDATE`;
        const order = await tx.duskSponsorship.findUniqueOrThrow({ where: { id: grant.sourceId } });
        const grants = await grantsOf(tx, order);
        if (grants.find((row) => row.id === grant.id)?.state !== "PENDING") return null;
        const others = grants.filter((row) => row.id !== grant.id);
        const uniform = others.every(
          (row) => row.state !== "PENDING" && (row.state !== "FAILED") === outcome.delivered,
        );
        if (order.state === "PENDING" && uniform) return order;
        await apply(tx);
        return null;
      });
      if (!finish) return;
      const resolution = {
        guildId: finish.guildId,
        reservationId: finish.reservationId,
        reason: outcome.delivered ? "Every sponsored entry verified" : "No sponsored entry was delivered",
      };
      const close = async (tx: Prisma.TransactionClient) => {
        await apply(tx);
        await tx.duskSponsorship.update({
          where: { id: finish.id },
          data: { state: outcome.delivered ? "SETTLED" : "RELEASED", resolvedAt: this.now() },
        });
      };
      if (outcome.delivered) await duskLedgerService.settle(resolution, close);
      else await duskLedgerService.release(resolution, close);
    } catch (error) {
      // Another caller resolved it first, or non-delivery is not proven after all.
      if (!(error instanceof DuskGrantTransitionError || error instanceof DuskReservationStateError)) throw error;
    }
  }

  /** Sends one recipient's role, once, then records only what a fresh read proves. */
  private async deliver(grant: DuskRewardGrant, roles: DuskRoleGateway): Promise<void> {
    const roleId = grant.roleId!;
    try {
      if (!(await claimDuskGrantAttempt(grant.id, this.now()))) return;
      const sent = await roles.grant(grant.discordUserId, roleId);
      if (sent === "rejected") await recordDuskGrantRejected(grant.id, this.now());
      const role = await roles.read(grant.discordUserId, roleId);
      // A role present after a refused request came from elsewhere, so it is not a delivered entry.
      if (sent === "rejected") {
        if (role !== "unknown") await this.resolve(grant, { delivered: false, proof: "rejected", reason: "Discord refused the role grant" });
      } else if (role === "present") await this.resolve(grant, { delivered: true });
    } catch (error) {
      // The grant stays open for the scheduler; other recipients are still served.
      dozzleLog.error(`[dusk-rewards] event=sponsorship_delivery_failed grant=${grant.id} error=${formatError(error)}`);
    }
  }

  private async replay(input: MemberScope & { requestId: string }): Promise<DuskSponsorshipPurchase | null> {
    const order = await prisma.duskSponsorship.findUnique({
      where: { guildId_requestId: { guildId: input.guildId, requestId: input.requestId } },
    });
    if (!order) return null;
    if (order.sponsorDiscordUserId !== input.discordUserId) return refused("That request belongs to another member.");
    return { status: "accepted", order: await this.summarize(order.id) };
  }

  private async summarize(sponsorshipId: string): Promise<DuskSponsorshipSummary> {
    const order = await prisma.duskSponsorship.findUniqueOrThrow({ where: { id: sponsorshipId } });
    const grants = await grantsOf(prisma, order);
    const count = (state: DuskRewardGrantState) => grants.filter((row) => row.state === state).length;
    const pending = count("PENDING");
    const failed = count("FAILED");
    return {
      sponsorshipId: order.id,
      state: order.state as DuskSponsorshipSummary["state"],
      clanTag: order.clanTag,
      priceDuskits: order.priceDuskits,
      total: order.recipientCount,
      delivered: grants.length - pending - failed,
      pending,
      failed,
      createdAt: order.createdAt,
    };
  }

  /** Purpose: the sponsor's own recent orders, as receipts. Read-only. */
  async listOrders(scope: MemberScope, take = 3): Promise<DuskSponsorshipSummary[]> {
    const orders = await prisma.duskSponsorship.findMany({
      where: { guildId: scope.guildId, sponsorDiscordUserId: scope.discordUserId },
      orderBy: { createdAt: "desc" },
      take,
      select: { id: true },
    });
    return Promise.all(orders.map((order) => this.summarize(order.id)));
  }

  /** Purpose: the member's open sponsored entry, for `/dusk-admin` to verify a win against. */
  findOpenEntry(scope: MemberScope): Promise<DuskRewardGrant | null> {
    const { guildId, discordUserId } = scope;
    return findOpenDuskGrant({ guildId, discordUserId, effectKey: DUSK_CLAN_PLUS_ONE_EFFECT_KEY });
  }

  /**
   * Purpose: end an active sponsored entry after its role is gone: CONSUMED for a verified win, REVOKED for an
   * administrator's correction. The caller owns authorization and proof of the win.
   */
  async consume(
    input: MemberScope & {
      actorDiscordUserId: string;
      reason: string;
      roles: DuskRoleGateway;
      outcome?: "CONSUMED" | "REVOKED";
    },
  ): Promise<"ended" | "refused"> {
    const grant = await this.findOpenEntry(input);
    const reason = input.reason.trim();
    if (!grant || grant.state !== "ACTIVE" || !reason) return "refused";
    const role = await input.roles.read(input.discordUserId, grant.roleId!);
    if (role !== "absent" && role !== "member_absent") return "refused";
    const ended = await endDuskGrant({
      id: grant.id,
      outcome: input.outcome ?? "CONSUMED",
      reason,
      endedByUserId: input.actorDiscordUserId,
      now: this.now(),
    });
    return ended ? "ended" : "refused";
  }
}

export const duskSponsorshipService = new DuskSponsorshipService();
