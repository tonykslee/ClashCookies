import { duskLedgerService, DuskBalanceSummary } from "./DuskLedgerService";
import { duskMarketEligibilityProvider } from "./DuskMarketEligibilityService";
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
});

/** Rising Dawn's dedicated, user-confirmed role. It is valid only in the primary `GUILD_ID` server. */
export const RISING_DAWN_PLUS_ONE_ROLE_ID = "1570682697649754142";

/**
 * Purpose: the configured role for this guild from `DUSK_MARKET_ROLE_IDS` (`guildId:roleId,...`).
 * There is no default. A malformed or repeated entry, or Rising Dawn's role on another guild, gives none.
 */
export function resolveDuskMarketRoleId(guildId: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const entries = (env.DUSK_MARKET_ROLE_IDS ?? "")
    .split(",")
    .map((entry) => entry.split(":").map((part) => part.trim()))
    .filter(([entryGuildId]) => entryGuildId === guildId);
  if (entries.length !== 1 || entries[0].length !== 2) return null;
  const roleId = entries[0][1];
  if (!/^\d{15,22}$/.test(roleId)) return null;
  if (roleId === RISING_DAWN_PLUS_ONE_ROLE_ID && guildId !== (env.GUILD_ID ?? "").trim()) return null;
  return roleId;
}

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
    this.eligibilityProvider = options.eligibilityProvider ?? duskMarketEligibilityProvider;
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
