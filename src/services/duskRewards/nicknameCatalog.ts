/** Purpose: the one answer to "is the clean nickname on sale in this server, and for how much". */
import { duskCleanNicknameSetting, getDuskGuildEconomyAuthority } from "../DuskGuildEconomySettings";
import { getDuskMarketPurchaseControl } from "../DuskMarketPurchaseControl";
import { isDuskMarketActiveRuntime } from "../DuskMarketService";
import { policyDecision } from "../platformPolicy/activePolicy";
import { DUSK_CLEAN_NICKNAME_DAYS, type DuskCatalogEntry } from "./contracts";
import { isDuskRewardSaleApproved } from "./saleGate";

export type DuskNicknameSale =
  | { status: "on_sale"; priceDuskits: number; revision: number }
  | { status: "off_sale"; priceDuskits: number | null; reason: string };

export async function readDuskNicknameSale(guildId: string, env: NodeJS.ProcessEnv = process.env): Promise<DuskNicknameSale> {
  const off = (reason: string, priceDuskits: number | null = null): DuskNicknameSale =>
    ({ status: "off_sale", priceDuskits, reason });
  if (!isDuskRewardSaleApproved("clean-nickname", env)) return off("The clean nickname is not on sale yet.");
  if (policyDecision("duskit", { guildId }) === "refused") return off("Duskits are turned off here.");
  const authority = await getDuskGuildEconomyAuthority(guildId, undefined, env);
  if (authority.source !== "database") return off("The clean nickname is not set up in this server.");
  const { market, revision } = authority.config;
  const { enabled, priceDuskits } = duskCleanNicknameSetting(authority.config);
  if (!enabled) return off("The clean nickname is not offered here.", priceDuskits);
  if (priceDuskits === null) return off("No price has been set yet.");
  if (market.mode !== "open") return off("The Dusk Market is closed.", priceDuskits);
  const control = await getDuskMarketPurchaseControl(guildId, undefined, env);
  if (control !== "open" && control !== "uncontrolled") return off("New purchases are on hold.", priceDuskits);
  if (!isDuskMarketActiveRuntime(env)) return off("Purchases are not available right now.", priceDuskits);
  return { status: "on_sale", priceDuskits, revision };
}

export async function getDuskNicknameCatalogEntry(guildId: string): Promise<DuskCatalogEntry> {
  const sale = await readDuskNicknameSale(guildId);
  return {
    key: "clean-nickname",
    name: "Clean nickname",
    detail: `Your name without the clan tag for ${DUSK_CLEAN_NICKNAME_DAYS} days.`,
    priceDuskits: sale.priceDuskits,
    availability: sale.status === "on_sale" ? { status: "on_sale" } : { status: "off_sale", reason: sale.reason },
  };
}
