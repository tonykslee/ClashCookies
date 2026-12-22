import { describe, expect, it, vi } from "vitest";
import {
  DUSK_MARKET_ITEM,
  DuskMarketService,
  isDuskMarketPurchasingEnabled,
  duskMarketService,
  resolveDuskMarketRoleId,
  RISING_DAWN_PLUS_ONE_ROLE_ID,
} from "../src/services/DuskMarketService";

describe("Dusk Market preview service", () => {
  it("describes the one agreed item", () => {
    expect(DUSK_MARKET_ITEM).toMatchObject({ priceDuskits: 100 });
    expect(RISING_DAWN_PLUS_ONE_ROLE_ID).toBe("1570682697649754142");
  });

  it("takes the role only from this guild's own mapping, and keeps Rising Dawn's role at home", () => {
    const env = {
      GUILD_ID: "g1",
      DUSK_MARKET_ROLE_IDS: ` g1:${RISING_DAWN_PLUS_ONE_ROLE_ID}, g2 : 300000000000000002 `,
    };
    expect(resolveDuskMarketRoleId("g1", env)).toBe(RISING_DAWN_PLUS_ONE_ROLE_ID);
    expect(resolveDuskMarketRoleId("g2", env)).toBe("300000000000000002");
    expect(resolveDuskMarketRoleId("g3", env)).toBeNull();
    expect(resolveDuskMarketRoleId("g1", { GUILD_ID: "g1" })).toBeNull();
    const elsewhere = { GUILD_ID: "g1", DUSK_MARKET_ROLE_IDS: `g2:${RISING_DAWN_PLUS_ONE_ROLE_ID}` };
    expect(resolveDuskMarketRoleId("g2", elsewhere)).toBeNull();
    for (const DUSK_MARKET_ROLE_IDS of ["g2:abc", "g2", "g2:300000000000000002:1", "g2:300000000000000002,g2:300000000000000003"]) {
      expect(resolveDuskMarketRoleId("g2", { DUSK_MARKET_ROLE_IDS })).toBeNull();
    }
  });

  it("reads the balance only and never creates anything", async () => {
    const getBalanceSummary = vi.fn().mockResolvedValue({ balance: 250, reserved: 100, available: 150 });
    const eligibilityProvider = { evaluate: async () => ({ status: "unavailable" as const, reason: "no evidence" }) };
    const service = new DuskMarketService({ ledger: { getBalanceSummary }, eligibilityProvider });
    const preview = await service.getPreview({ guildId: "g1", discordUserId: "u1" });
    expect(getBalanceSummary).toHaveBeenCalledWith("g1", "u1");
    expect(preview).toMatchObject({ balance: { available: 150 }, eligibility: { status: "unavailable" } });
  });

  it("passes the provider's refusal through", async () => {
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
