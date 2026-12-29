import { duskLedgerService, DuskBalanceSummary } from "./DuskLedgerService";
import { duskMarketEligibilityProvider } from "./DuskMarketEligibilityService";
import { isActivePollingMode, resolveRuntimeEnvironment } from "./PollingModeService";
import { getDuskGuildEconomyAuthority, type DuskGuildEconomyAuthority } from "./DuskGuildEconomySettings";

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

export type DuskMarketItem = { key: string; name: string; priceDuskits: number };
export type DuskMarketGuildConfig = {
  source: "database" | "legacy" | "unavailable";
  enabled: boolean;
  itemEnabled: boolean;
  mode: "closed" | "open" | "held";
  item: DuskMarketItem;
  roleId: string | null;
  revision: number | null;
};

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

export function isDuskMarketActiveRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return isActivePollingMode(env) && resolveRuntimeEnvironment(env) === "prod";
}

/** Resolve the effective supported catalog item and guild-local role. Database state wins when present. */
export async function getDuskMarketGuildConfig(
  guildId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DuskMarketGuildConfig> {
  const authority: DuskGuildEconomyAuthority = await getDuskGuildEconomyAuthority(guildId, undefined, env);
  if (authority.source === "unavailable") {
    return { source: "unavailable", enabled: false, itemEnabled: false, mode: "closed", item: DUSK_MARKET_ITEM, roleId: null, revision: null };
  }
  if (authority.source === "database") {
    const product = authority.config.market.personalPlusOne;
    return {
      source: "database",
      enabled: authority.config.market.mode === "open" && product.enabled,
      itemEnabled: product.enabled,
      mode: authority.config.market.mode,
      item: { ...DUSK_MARKET_ITEM, priceDuskits: product.priceDuskits },
      roleId: product.roleId,
      revision: authority.config.revision,
    };
  }
  const roleId = resolveDuskMarketRoleId(guildId, env);
  return {
    source: "legacy",
    enabled: isDuskMarketPurchasingEnabled(guildId, env),
    itemEnabled: isDuskMarketPurchasingEnabled(guildId, env) || (env.DUSK_MARKET_TEST_GUILD_IDS ?? "").split(",").some((id) => id.trim() === guildId),
    mode: isDuskMarketPurchasingEnabled(guildId, env) ? "open" : "closed",
    item: DUSK_MARKET_ITEM,
    roleId,
    revision: null,
  };
}

/** Active production and the platform hold remain required even when a guild opens its local shop. */
export async function canStartDuskMarketPurchase(
  guildId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DuskMarketGuildConfig> {
  const config = await getDuskMarketGuildConfig(guildId, env);
  if (!isDuskMarketActiveRuntime(env)) return { ...config, enabled: false };
  return config;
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
  item: DuskMarketItem;
  configRevision: number | null;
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
    const [balance, eligibility, guildConfig] = await Promise.all([
      this.ledger.getBalanceSummary(input.guildId, input.discordUserId),
      this.eligibilityProvider.evaluate(input),
      getDuskMarketGuildConfig(input.guildId),
    ]);
    return { item: guildConfig.item, configRevision: guildConfig.revision, balance, eligibility };
  }
}

export const duskMarketService = new DuskMarketService();
