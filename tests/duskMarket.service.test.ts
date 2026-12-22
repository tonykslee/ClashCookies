import { describe, expect, it, vi } from "vitest";
import {
  DUSK_MARKET_ITEM,
  DuskMarketService,
  isDuskMarketPurchasingEnabled,
  duskMarketService,
  unavailableEligibilityProvider,
} from "../src/services/DuskMarketService";

describe("Dusk Market preview service", () => {
  it("describes the one agreed item", () => {
    expect(DUSK_MARKET_ITEM).toMatchObject({ priceDuskits: 100, roleId: "1570682697649754142" });
  });

  it("reads the balance only and reports eligibility as unavailable by default", async () => {
    const getBalanceSummary = vi.fn().mockResolvedValue({ balance: 250, reserved: 100, available: 150 });
    const service = new DuskMarketService({ ledger: { getBalanceSummary } });
    const preview = await service.getPreview({ guildId: "g1", discordUserId: "u1" });
    expect(getBalanceSummary).toHaveBeenCalledWith("g1", "u1");
    expect(preview).toMatchObject({ balance: { available: 150 }, eligibility: { status: "unavailable" } });
  });

  it("never turns missing evidence into eligibility", async () => {
    expect(await unavailableEligibilityProvider.evaluate()).toMatchObject({ status: "unavailable" });
    const service = new DuskMarketService({
      ledger: { getBalanceSummary: vi.fn().mockResolvedValue({ balance: 10_000, reserved: 0, available: 10_000 }) },
      eligibilityProvider: { evaluate: async () => ({ status: "ineligible", reason: "violation in the last 30 days" }) },
    });
    expect((await service.getPreview({ guildId: "g1", discordUserId: "u1" })).eligibility.status).toBe("ineligible");
  });

  it("keeps the preview service read-only", () => {
    const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(duskMarketService)).filter((name) => name !== "constructor");
    expect(methods).toEqual(["getPreview"]);
  });

  it("keeps purchasing closed unless this guild is listed on the active production runtime", () => {
    const env = { POLLING_MODE: "active", POLLING_ENV: "prod", DUSK_MARKET_PURCHASE_GUILD_IDS: "g2, g1" };
    expect(isDuskMarketPurchasingEnabled("g1", env)).toBe(true);
    expect(isDuskMarketPurchasingEnabled("g3", env)).toBe(false);
    expect(isDuskMarketPurchasingEnabled("g1", {})).toBe(false);
    expect(isDuskMarketPurchasingEnabled("g1", { ...env, DUSK_MARKET_PURCHASE_GUILD_IDS: "" })).toBe(false);
    expect(isDuskMarketPurchasingEnabled("g1", { ...env, POLLING_MODE: "mirror" })).toBe(false);
    expect(isDuskMarketPurchasingEnabled("g1", { ...env, POLLING_ENV: "staging" })).toBe(false);
  });
});
