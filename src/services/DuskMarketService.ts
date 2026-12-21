import { DuskMarketPurchase, DuskMarketPurchaseState, Prisma } from "@prisma/client";

import { prisma } from "../prisma";
import { DuskInsufficientBalanceError, duskLedgerService } from "./DuskLedgerService";

/**
 * Dusk Market, first slice: the one agreed item. Duskits stay in the existing wallet and immutable ledger;
 * this service only sequences "reserve the member's single slot -> charge once -> grant once" so a retry,
 * a duplicate click or a restart can never charge or grant twice.
 *
 * Nothing here talks to Discord or to production eligibility evidence. Both are injected providers, and the
 * defaults are "unavailable", so a deployment of this slice cannot grant a role or open purchases.
 */

export const DUSK_MARKET_ITEM = Object.freeze({
  key: "DUSKITS_PLUS_ONE",
  name: "Duskits +1 giveaway entry",
  priceDuskits: 100,
  /** The dedicated, user-confirmed role. Resolved by ID, never by display text. */
  roleId: "1570682697649754142",
});

export const DUSK_MARKET_PURCHASE_FLAG = "DUSK_MARKET_PURCHASES_ENABLED";
const PRODUCTION_ENVIRONMENT_VALUES = new Set(["prod", "production", "live"]);
const OPTIONAL_RUNTIME_ENVIRONMENT_KEYS = ["DEPLOY_ENV", "APP_ENV", "ENVIRONMENT", "NODE_ENV"] as const;
const PURCHASE_SOURCE_EVENT_TYPE = "DUSK_MARKET_PURCHASE";
const DEFAULT_GRANT_LEASE_MS = 2 * 60 * 1000;
const MAX_ADVANCE_STEPS = 8;

/** Purpose: purchases need the explicit flag and the active production runtime, like wallet mutations. */
export function isDuskMarketPurchaseEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const pollingMode = String(env.POLLING_MODE ?? "").trim().toLowerCase();
  const pollingEnvironment = String(env.POLLING_ENV ?? "").trim().toLowerCase();
  if (pollingMode !== "active" || !PRODUCTION_ENVIRONMENT_VALUES.has(pollingEnvironment)) return false;
  for (const key of OPTIONAL_RUNTIME_ENVIRONMENT_KEYS) {
    const configured = String(env[key] ?? "").trim().toLowerCase();
    if (configured && !PRODUCTION_ENVIRONMENT_VALUES.has(configured)) return false;
  }
  return String(env[DUSK_MARKET_PURCHASE_FLAG] ?? "").trim().toLowerCase() === "true";
}

export type DuskMarketEligibility =
  | { status: "eligible" }
  | { status: "ineligible"; reason: string }
  | { status: "unavailable"; reason: string };

/** Purpose: the only source of "may this member buy". It must never infer eligibility from missing data. */
export interface DuskMarketEligibilityProvider {
  evaluate(input: { guildId: string; discordUserId: string }): Promise<DuskMarketEligibility>;
}

export type DuskMarketRolePresence = "present" | "absent" | "unknown";
export type DuskMarketRoleGrantResult =
  | { status: "granted" }
  /** The provider can prove the role was not granted (for example missing permission). */
  | { status: "failed"; code: string }
  /** Timeout, transport error or any answer that cannot prove whether the role was granted. */
  | { status: "unknown" };

export interface DuskMarketRoleProvider {
  checkRole(input: { guildId: string; discordUserId: string; roleId: string }): Promise<DuskMarketRolePresence>;
  grantRole(input: {
    guildId: string;
    discordUserId: string;
    roleId: string;
    auditReason: string;
  }): Promise<DuskMarketRoleGrantResult>;
}

/** Eligibility evidence (tenure, 30-day compliance, swaps, base errors) is not implemented, so it is unavailable. */
export const unavailableEligibilityProvider: DuskMarketEligibilityProvider = {
  async evaluate() {
    return {
      status: "unavailable",
      reason: "Dusk cannot yet verify alliance tenure and 30-day compliance evidence for purchases.",
    };
  },
};

/** No Discord role provider is wired in this slice, so nothing can be granted or verified. */
export const unconfiguredRoleProvider: DuskMarketRoleProvider = {
  async checkRole() {
    return "unknown";
  },
  async grantRole() {
    return { status: "failed", code: "PROVIDER_NOT_CONFIGURED" };
  },
};

export type DuskMarketPurchaseResult =
  | { outcome: "disabled" }
  | { outcome: "eligibility_unavailable" | "ineligible"; reason: string }
  | { outcome: "role_unverifiable" }
  | { outcome: "role_already_held" }
  | { outcome: "insufficient_funds"; balance: number | null }
  /** The entitlement is active. duplicate is true when this call changed nothing. */
  | { outcome: "purchased"; purchaseId: string; duplicate: boolean }
  /** Another call is mid-step, or a transient error left a safe persisted state. Retrying is safe. */
  | { outcome: "in_progress"; purchaseId: string; state: DuskMarketPurchaseState }
  /** Charged, but Discord proved the role was not granted. Only an authorized admin reversal releases it. */
  | { outcome: "grant_failed"; purchaseId: string }
  /** Charged, but whether the role was granted could not be established. Never retried blindly. */
  | { outcome: "under_review"; purchaseId: string }
  /** The charge was technically reversed by an admin, so this request ended without an entitlement. */
  | { outcome: "reversed"; purchaseId: string };

export type DuskMarketPreview = {
  item: typeof DUSK_MARKET_ITEM;
  purchasesOpen: boolean;
  balance: number;
  eligibility: DuskMarketEligibility;
  /** The member's current slot-holding purchase state, or null when the slot is free. */
  heldState: DuskMarketPurchaseState | null;
};

export type DuskMarketServiceOptions = {
  ledger?: Pick<typeof duskLedgerService, "getWalletRef" | "spend" | "hasReversal">;
  roleProvider?: DuskMarketRoleProvider;
  eligibilityProvider?: DuskMarketEligibilityProvider;
  isEnabled?: () => boolean;
  now?: () => Date;
  grantLeaseMs?: number;
};

const SLOT_RELEASED: DuskMarketPurchaseState[] = ["NOT_CHARGED", "REVERSED"];

function isPrismaErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code: unknown }).code === code;
}

function normalizeId(value: string, name: string, maxLength: number): string {
  const normalized = String(value ?? "").trim();
  if (!normalized || normalized.length > maxLength) {
    throw new Error(`${name} must be non-empty and at most ${maxLength} characters.`);
  }
  return normalized;
}

export class DuskMarketService {
  private readonly ledger: NonNullable<DuskMarketServiceOptions["ledger"]>;
  private readonly roleProvider: DuskMarketRoleProvider;
  private readonly eligibilityProvider: DuskMarketEligibilityProvider;
  private readonly isEnabled: () => boolean;
  private readonly now: () => Date;
  private readonly grantLeaseMs: number;

  constructor(options: DuskMarketServiceOptions = {}) {
    this.ledger = options.ledger ?? duskLedgerService;
    this.roleProvider = options.roleProvider ?? unconfiguredRoleProvider;
    this.eligibilityProvider = options.eligibilityProvider ?? unavailableEligibilityProvider;
    this.isEnabled = options.isEnabled ?? (() => isDuskMarketPurchaseEnabled());
    this.now = options.now ?? (() => new Date());
    this.grantLeaseMs = options.grantLeaseMs ?? DEFAULT_GRANT_LEASE_MS;
  }

  /** Purpose: read-only member preview. It never creates a wallet, row or ledger entry and never calls Discord. */
  async getPreview(input: { guildId: string; discordUserId: string }): Promise<DuskMarketPreview> {
    const guildId = normalizeId(input.guildId, "guildId", 64);
    const discordUserId = normalizeId(input.discordUserId, "discordUserId", 64);
    const ref = await this.ledger.getWalletRef(guildId, discordUserId);
    const [eligibility, held] = await Promise.all([
      this.eligibilityProvider.evaluate({ guildId, discordUserId }),
      ref ? this.findHeld(guildId, ref.identityId) : Promise.resolve(null),
    ]);
    return {
      item: DUSK_MARKET_ITEM,
      purchasesOpen: this.isEnabled(),
      balance: ref?.balance ?? 0,
      eligibility,
      heldState: held?.state ?? null,
    };
  }

  /**
   * Purpose: buy the item, or finish an earlier purchase. requestId identifies one click; replaying it, or
   * clicking again with a new id, resumes the member's one outstanding purchase instead of charging again.
   */
  async purchase(input: { guildId: string; discordUserId: string; requestId: string }): Promise<DuskMarketPurchaseResult> {
    if (!this.isEnabled()) return { outcome: "disabled" };
    const guildId = normalizeId(input.guildId, "guildId", 64);
    const discordUserId = normalizeId(input.discordUserId, "discordUserId", 64);
    const requestId = normalizeId(input.requestId, "requestId", 128);

    const ref = await this.ledger.getWalletRef(guildId, discordUserId);
    if (ref) {
      const byRequest = await prisma.duskMarketPurchase.findUnique({
        where: { guildId_identityId_requestId: { guildId, identityId: ref.identityId, requestId } },
      });
      if (byRequest) return this.advance(byRequest, discordUserId);
      const held = await this.findHeld(guildId, ref.identityId);
      if (held) return this.advance(held, discordUserId);
    }

    const eligibility = await this.eligibilityProvider.evaluate({ guildId, discordUserId });
    if (eligibility.status === "unavailable") return { outcome: "eligibility_unavailable", reason: eligibility.reason };
    if (eligibility.status === "ineligible") return { outcome: "ineligible", reason: eligibility.reason };

    // A role already on the member is never paid for, and an unverifiable role is never assumed absent.
    const presence = await this.safeCheckRole(guildId, discordUserId);
    if (presence === "unknown") return { outcome: "role_unverifiable" };
    if (presence === "present") return { outcome: "role_already_held" };

    if (!ref || ref.balance < DUSK_MARKET_ITEM.priceDuskits) {
      return { outcome: "insufficient_funds", balance: ref?.balance ?? 0 };
    }

    let created: DuskMarketPurchase;
    try {
      created = await prisma.duskMarketPurchase.create({
        data: {
          guildId,
          identityId: ref.identityId,
          walletId: ref.walletId,
          requestId,
          itemKey: DUSK_MARKET_ITEM.key,
          priceDuskits: DUSK_MARKET_ITEM.priceDuskits,
          roleId: DUSK_MARKET_ITEM.roleId,
          state: "CHARGE_PENDING",
        },
      });
    } catch (error) {
      if (!isPrismaErrorCode(error, "P2002")) throw error;
      // A concurrent click won the slot or the request id; join its purchase.
      const existing =
        (await prisma.duskMarketPurchase.findUnique({
          where: { guildId_identityId_requestId: { guildId, identityId: ref.identityId, requestId } },
        })) ?? (await this.findHeld(guildId, ref.identityId));
      if (!existing) throw error;
      return this.advance(existing, discordUserId);
    }
    return this.advance(created, discordUserId);
  }

  private findHeld(guildId: string, identityId: string): Promise<DuskMarketPurchase | null> {
    return prisma.duskMarketPurchase.findFirst({
      where: { guildId, identityId, itemKey: DUSK_MARKET_ITEM.key, state: { notIn: SLOT_RELEASED } },
    });
  }

  private async safeCheckRole(guildId: string, discordUserId: string): Promise<DuskMarketRolePresence> {
    try {
      return await this.roleProvider.checkRole({ guildId, discordUserId, roleId: DUSK_MARKET_ITEM.roleId });
    } catch {
      return "unknown";
    }
  }

  /** Compare-and-set: only one concurrent caller moves a purchase out of `from`. Returns the fresh row. */
  private async transition(
    purchase: DuskMarketPurchase,
    from: DuskMarketPurchaseState,
    data: Prisma.DuskMarketPurchaseUncheckedUpdateManyInput,
  ): Promise<{ won: boolean; purchase: DuskMarketPurchase }> {
    const result = await prisma.duskMarketPurchase.updateMany({
      where: { id: purchase.id, state: from },
      data: { ...data, updatedAt: this.now() },
    });
    const fresh = await prisma.duskMarketPurchase.findUniqueOrThrow({ where: { id: purchase.id } });
    return { won: result.count === 1, purchase: fresh };
  }

  /** Runs the persisted state machine as far as it safely can. Every step is idempotent or compare-and-set. */
  private async advance(start: DuskMarketPurchase, discordUserId: string): Promise<DuskMarketPurchaseResult> {
    let purchase = start;
    for (let step = 0; step < MAX_ADVANCE_STEPS; step += 1) {
      const id = purchase.id;
      switch (purchase.state) {
        case "ACTIVE":
          return { outcome: "purchased", purchaseId: id, duplicate: start.state === "ACTIVE" };
        case "NOT_CHARGED": {
          const ref = await this.ledger.getWalletRef(purchase.guildId, discordUserId);
          return { outcome: "insufficient_funds", balance: ref?.balance ?? null };
        }
        case "REVERSED":
          return { outcome: "reversed", purchaseId: id };

        case "CHARGE_PENDING": {
          // The ledger call is idempotent on the purchase id, so a crash after the debit is simply replayed.
          let entryId: string;
          try {
            const result = await this.ledger.spend({
              guildId: purchase.guildId,
              discordUserId,
              sourceEventType: PURCHASE_SOURCE_EVENT_TYPE,
              sourceEventId: purchase.id,
              idempotencyKey: `dusk-market:${purchase.id}:charge`,
              amount: purchase.priceDuskits,
              reason: `Dusk Market purchase: ${DUSK_MARKET_ITEM.name}`,
            });
            if (result.outcome !== "applied") return { outcome: "in_progress", purchaseId: id, state: purchase.state };
            entryId = result.entry.id;
          } catch (error) {
            if (error instanceof DuskInsufficientBalanceError) {
              purchase = (await this.transition(purchase, "CHARGE_PENDING", { state: "NOT_CHARGED", detailCode: "INSUFFICIENT_FUNDS" })).purchase;
              continue;
            }
            return { outcome: "in_progress", purchaseId: id, state: purchase.state };
          }
          purchase = (await this.transition(purchase, "CHARGE_PENDING", { state: "CHARGED", chargeEntryId: entryId })).purchase;
          continue;
        }

        case "CHARGED": {
          const claimed = await this.transition(purchase, "CHARGED", { state: "GRANTING" });
          purchase = claimed.purchase;
          if (!claimed.won) {
            if (purchase.state === "CHARGED") return { outcome: "in_progress", purchaseId: id, state: purchase.state };
            continue;
          }
          // Only the caller that won the claim ever calls the provider for this purchase.
          let grant: DuskMarketRoleGrantResult;
          try {
            grant = await this.roleProvider.grantRole({
              guildId: purchase.guildId,
              discordUserId,
              roleId: purchase.roleId,
              auditReason: "Dusk Market purchase",
            });
          } catch {
            grant = { status: "unknown" };
          }
          const next: Prisma.DuskMarketPurchaseUncheckedUpdateManyInput =
            grant.status === "granted"
              ? { state: "ACTIVE", detailCode: null }
              : grant.status === "failed"
                ? { state: "GRANT_FAILED", detailCode: grant.code.slice(0, 64) }
                : { state: "GRANT_UNKNOWN", detailCode: "GRANT_OUTCOME_UNKNOWN" };
          try {
            purchase = (await this.transition(purchase, "GRANTING", next)).purchase;
          } catch {
            // The outcome could not be recorded; GRANTING is resolved from observed presence on a later call.
            return { outcome: "under_review", purchaseId: id };
          }
          continue;
        }

        case "GRANTING": {
          if (this.now().getTime() - purchase.updatedAt.getTime() < this.grantLeaseMs) {
            return { outcome: "in_progress", purchaseId: id, state: purchase.state };
          }
          // The grant call was started but its result was never recorded. Presence is evidence; absence is not.
          const presence = await this.safeCheckRole(purchase.guildId, discordUserId);
          purchase = (
            await this.transition(
              purchase,
              "GRANTING",
              presence === "present"
                ? { state: "ACTIVE", detailCode: "OBSERVED_PRESENT" }
                : { state: "GRANT_UNKNOWN", detailCode: "GRANT_OUTCOME_UNRECORDED" },
            )
          ).purchase;
          continue;
        }

        case "GRANT_UNKNOWN": {
          const presence = await this.safeCheckRole(purchase.guildId, discordUserId);
          const reversed = purchase.chargeEntryId
            ? await this.ledger.hasReversal(purchase.guildId, purchase.walletId, purchase.chargeEntryId)
            : false;
          if (presence === "present" && !reversed) {
            purchase = (await this.transition(purchase, "GRANT_UNKNOWN", { state: "ACTIVE", detailCode: "RECONCILED_PRESENT" })).purchase;
            continue;
          }
          if (reversed && presence === "absent") {
            purchase = (await this.transition(purchase, "GRANT_UNKNOWN", { state: "REVERSED", detailCode: "ADMIN_REVERSAL" })).purchase;
            continue;
          }
          // A missing role is not proof of failure or of a giveaway win, and a reversal with the role present conflicts.
          return { outcome: "under_review", purchaseId: id };
        }

        case "GRANT_FAILED": {
          const reversed = purchase.chargeEntryId
            ? await this.ledger.hasReversal(purchase.guildId, purchase.walletId, purchase.chargeEntryId)
            : false;
          if (reversed) {
            purchase = (await this.transition(purchase, "GRANT_FAILED", { state: "REVERSED", detailCode: "ADMIN_REVERSAL" })).purchase;
            continue;
          }
          return { outcome: "grant_failed", purchaseId: id };
        }

        default:
          return { outcome: "in_progress", purchaseId: id, state: purchase.state };
      }
    }
    return { outcome: "in_progress", purchaseId: purchase.id, state: purchase.state };
  }
}

/** Production wiring: purchases stay closed because no provider can verify eligibility or grant roles. */
export const duskMarketService = new DuskMarketService();
