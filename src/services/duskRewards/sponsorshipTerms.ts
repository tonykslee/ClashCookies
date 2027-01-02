/**
 * Purpose: whether the clan-wide +1 may be sold here, and on which approved terms. The sale gate is closed in
 * code: the price, role, sponsor tenure, entry limit and partial-delivery policy are open owner decisions.
 */
import { duskSponsorshipSetting, getDuskGuildEconomyAuthority } from "../DuskGuildEconomySettings";
import { getDuskMarketPurchaseControl } from "../DuskMarketPurchaseControl";
import { isDuskMarketActiveRuntime } from "../DuskMarketService";

/** Opening this is a reviewed code change. No setting or command does it. */
export const DUSK_SPONSORSHIP_SALE_OPEN: boolean = false;
export const DUSK_SPONSORSHIP_MAX_RECIPIENTS = 50;
export const DUSK_SPONSORSHIP_KEY = "DUSKITS_CLAN_PLUS_ONE";
export const DUSK_SPONSORSHIP_NAME = "Clan-wide +1 sponsorship";

export type DuskSponsorshipTerms = {
  priceDuskits: number;
  roleId: string;
  minTenureDays: number;
  /** The most entries one order may fund, never above the clan-size ceiling. */
  maxRecipients: number;
  configRevision: number;
};

export type DuskSponsorshipSale =
  | { status: "on_sale"; terms: DuskSponsorshipTerms }
  | { status: "off_sale"; reason: string };

export type DuskSponsorshipTermsOptions = { env?: NodeJS.ProcessEnv; saleOpen?: boolean };

export async function readDuskSponsorshipSale(
  guildId: string,
  options: DuskSponsorshipTermsOptions = {},
): Promise<DuskSponsorshipSale> {
  const env = options.env ?? process.env;
  const off = (reason: string): DuskSponsorshipSale => ({ status: "off_sale", reason });
  if (!(options.saleOpen ?? DUSK_SPONSORSHIP_SALE_OPEN)) return off("Not on sale yet. Its terms have not been approved.");
  if (!isDuskMarketActiveRuntime(env)) return off("Purchases are not available from this bot instance.");
  const authority = await getDuskGuildEconomyAuthority(guildId, undefined, env);
  if (authority.source !== "database") return off("This server's Market settings are not available.");
  if (authority.config.market.mode !== "open") return off("The Market is closed in this server.");
  const { roleId, priceDuskits, minTenureDays, entryLimit } = duskSponsorshipSetting(authority.config);
  if (!roleId || !priceDuskits || !minTenureDays || !entryLimit) return off("Sponsorship is not fully set up in this server.");
  const control = await getDuskMarketPurchaseControl(guildId, undefined, env);
  if (control !== "open" && control !== "uncontrolled") return off("New Market purchases are held right now.");
  return {
    status: "on_sale",
    terms: {
      roleId,
      priceDuskits,
      minTenureDays,
      maxRecipients: Math.min(entryLimit, DUSK_SPONSORSHIP_MAX_RECIPIENTS),
      configRevision: authority.config.revision,
    },
  };
}
