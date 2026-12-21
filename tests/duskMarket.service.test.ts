import { describe, expect, it, vi } from "vitest";
import {
  DUSK_MARKET_ITEM,
  DuskMarketService,
  duskMarketService,
  unavailableEligibilityProvider,
} from "../src/services/DuskMarketService";

describe("Dusk Market preview service", () => {
  it("describes the one agreed item", () => {
    expect(DUSK_MARKET_ITEM).toMatchObject({ priceDuskits: 100, roleId: "1570682697649754142" });
  });

  it("reads the balance only and reports eligibility as unavailable by default", async () => {
    const getBalance = vi.fn().mockResolvedValue(250);
    const service = new DuskMarketService({ ledger: { getBalance } });
    const preview = await service.getPreview({ guildId: "g1", discordUserId: "u1" });
    expect(getBalance).toHaveBeenCalledWith("g1", "u1");
    expect(preview).toMatchObject({ balance: 250, eligibility: { status: "unavailable" } });
  });

  it("never turns missing evidence into eligibility", async () => {
    expect(await unavailableEligibilityProvider.evaluate()).toMatchObject({ status: "unavailable" });
    const service = new DuskMarketService({
      ledger: { getBalance: vi.fn().mockResolvedValue(10_000) },
      eligibilityProvider: { evaluate: async () => ({ status: "ineligible", reason: "violation in the last 30 days" }) },
    });
    expect((await service.getPreview({ guildId: "g1", discordUserId: "u1" })).eligibility.status).toBe("ineligible");
  });

  it("exposes no purchase, charge or grant operation until the ledger can reserve funds", () => {
    const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(duskMarketService)).filter((name) => name !== "constructor");
    expect(methods).toEqual(["getPreview"]);
  });
});
