/** Purpose: the clan-wide +1 as `/duskit` lists it. No price is shown while it is not on sale. */
import type { DuskCatalogEntry } from "./contracts";
import {
  DUSK_SPONSORSHIP_KEY,
  DUSK_SPONSORSHIP_NAME,
  DuskSponsorshipTermsOptions,
  readDuskSponsorshipSale,
} from "./sponsorshipTerms";

export async function getDuskSponsorshipCatalogEntry(
  guildId: string,
  options: DuskSponsorshipTermsOptions = {},
): Promise<DuskCatalogEntry> {
  const sale = await readDuskSponsorshipSale(guildId, options);
  return {
    key: DUSK_SPONSORSHIP_KEY,
    name: DUSK_SPONSORSHIP_NAME,
    detail: "Fund one extra giveaway entry for each eligible member of your clan, kept until they win.",
    priceDuskits: sale.status === "on_sale" ? sale.terms.priceDuskits : null,
    availability: sale.status === "on_sale" ? { status: "on_sale" } : { status: "off_sale", reason: sale.reason },
  };
}
