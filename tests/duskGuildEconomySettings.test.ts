import { describe, expect, it } from "vitest";
import {
  defaultDuskGuildEconomyConfig,
  parseDuskGuildEconomyConfig,
  DUSK_MARKET_PERSONAL_PLUS_ONE_DEFAULT_PRICE,
} from "../src/services/DuskGuildEconomySettings";

const GUILD = "123456789012345678";

describe("guild Dusk economy settings", () => {
  it("defaults every product route off and the supported personal +1 preset to 100 Duskits", () => {
    const config = defaultDuskGuildEconomyConfig(GUILD);
    expect(config.earning).toEqual({ enabled: false, effectiveStartsAt: null });
    expect(config.proactiveSwap).toEqual({ enabled: false, effectiveStartsAt: null });
    expect(config.transfer).toEqual({ mode: "off", paidEnabled: false, clanTags: [], effectiveStartsAt: null, paidEffectiveStartsAt: null });
    expect(config.market).toEqual({
      mode: "closed",
      personalPlusOne: { enabled: false, priceDuskits: DUSK_MARKET_PERSONAL_PLUS_ONE_DEFAULT_PRICE, roleId: null },
    });
    expect(config.accountEligibility).toEqual({ requireVerifiedAccounts: false });
  });

  it("reads older saved rows as ordinary linked-account policy and rejects malformed strict policy", () => {
    const legacy = defaultDuskGuildEconomyConfig(GUILD);
    const { accountEligibility: _ignored, ...beforePolicy } = legacy;
    expect(parseDuskGuildEconomyConfig(GUILD, JSON.stringify(beforePolicy))?.accountEligibility)
      .toEqual({ requireVerifiedAccounts: false });
    expect(parseDuskGuildEconomyConfig(GUILD, JSON.stringify({
      ...legacy,
      accountEligibility: { requireVerifiedAccounts: "yes" },
    }))).toBeNull();
  });

  it("fails closed for malformed, wrong-guild, unknown-version and invalid-price database values", () => {
    const valid = defaultDuskGuildEconomyConfig(GUILD);
    expect(parseDuskGuildEconomyConfig(GUILD, "not-json")).toBeNull();
    expect(parseDuskGuildEconomyConfig("223456789012345678", JSON.stringify(valid))).toBeNull();
    expect(parseDuskGuildEconomyConfig(GUILD, JSON.stringify({ ...valid, version: 2 }))).toBeNull();
    expect(parseDuskGuildEconomyConfig(GUILD, JSON.stringify({
      ...valid,
      audit: [{ revision: 1, actor: "admin", reason: "setup", at: "2026-12-25T09:00:00.000Z", oldValue: {}, newValue: {} }],
    }))).toBeNull();
    expect(parseDuskGuildEconomyConfig(GUILD, JSON.stringify({
      ...valid,
      market: { ...valid.market, personalPlusOne: { ...valid.market.personalPlusOne, priceDuskits: 0 } },
    }))).toBeNull();
  });
});
