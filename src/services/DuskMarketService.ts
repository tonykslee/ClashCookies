import { duskLedgerService, DuskBalanceSummary } from "./DuskLedgerService";
import { isActivePollingMode, resolveRuntimeEnvironment } from "./PollingModeService";

/**
 * Dusk Market catalogue, availability and read-only preview. Purchases live in DuskEntitlementService.
 * Only the one agreed item is defined; a clan-wide +1 or a temporary cosmetic would be its own item key,
 * which stacks independently because the one-open-entitlement rule is per item.
 */

export const DUSK_MARKET_ITEM = Object.freeze({
  key: "DUSKITS_PLUS_ONE",
  name: "Duskits +1 giveaway entry",
  priceDuskits: 100,
  /** The dedicated, user-confirmed role. Resolved by ID, never by display text. */
  roleId: "1570682697649754142",
});

/**
 * Purchasing is off unless this guild is listed and the process is the active production runtime, so a
 * mirror or staging process can never charge or grant.
 */
export function isDuskMarketPurchasingEnabled(guildId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    (env.DUSK_MARKET_PURCHASE_GUILD_IDS ?? "").split(",").some((allowed) => allowed.trim() === guildId) &&
    isActivePollingMode(env) &&
    resolveRuntimeEnvironment(env) === "prod"
  );
}

export type DuskMarketEligibility =
  | { status: "eligible" }
  | { status: "ineligible"; reason: string }
  | { status: "unavailable"; reason: string };

/** Purpose: the only source of "may this member buy". It must never infer eligibility from missing data. */
export interface DuskMarketEligibilityProvider {
  evaluate(input: { guildId: string; discordUserId: string }): Promise<DuskMarketEligibility>;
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

export type DuskMarketPreview = {
  item: typeof DUSK_MARKET_ITEM;
  balance: DuskBalanceSummary;
  eligibility: DuskMarketEligibility;
};

export type DuskMarketServiceOptions = {
  ledger?: Pick<typeof duskLedgerService, "getBalanceSummary">;
  eligibilityProvider?: DuskMarketEligibilityProvider;
};

export class DuskMarketService {
  private readonly ledger: NonNullable<DuskMarketServiceOptions["ledger"]>;
  private readonly eligibilityProvider: DuskMarketEligibilityProvider;

  constructor(options: DuskMarketServiceOptions = {}) {
    this.ledger = options.ledger ?? duskLedgerService;
    this.eligibilityProvider = options.eligibilityProvider ?? unavailableEligibilityProvider;
  }

  /** Purpose: read-only member preview. It never creates a wallet, row or ledger entry and never calls Discord. */
  async getPreview(input: { guildId: string; discordUserId: string }): Promise<DuskMarketPreview> {
    const [balance, eligibility] = await Promise.all([
      this.ledger.getBalanceSummary(input.guildId, input.discordUserId),
      this.eligibilityProvider.evaluate(input),
    ]);
    return { item: DUSK_MARKET_ITEM, balance, eligibility };
  }
}

export const duskMarketService = new DuskMarketService();
