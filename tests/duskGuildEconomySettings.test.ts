import { describe, expect, it } from "vitest";
import {
  duskEarningRuleAt,
  duskEligibilityRuleSetting,
  defaultDuskGuildEconomyConfig,
  parseDuskGuildEconomyConfig,
  DUSK_MARKET_PERSONAL_PLUS_ONE_DEFAULT_PRICE,
  getDuskGuildEconomyAuthority,
} from "../src/services/DuskGuildEconomySettings";
import { DEFAULT_DISCORD_LEVEL_CONFIG } from "../src/services/discordLeveling/contracts";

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
    expect(config.discordLeveling).toEqual(DEFAULT_DISCORD_LEVEL_CONFIG);
  });

  it("prices each activity by the earning rule in force when it happened", () => {
    const base = defaultDuskGuildEconomyConfig(GUILD);
    const { audit: _audit, ...before } = base;
    const after = { ...before, revision: 1, earning: { ...before.earning, rules: { fwaWar: { enabled: true, amount: 6 } } } };
    const config = { ...base, ...after, audit: [{ revision: 1, actor: "admin", reason: "rate", at: "2026-12-20T00:00:00.000Z", oldValue: before, newValue: after }] };
    expect(duskEarningRuleAt(config, "fwaWar", new Date("2026-12-19T23:59:59.000Z"))).toEqual({ enabled: true, amount: 4 });
    expect(duskEarningRuleAt(config, "fwaWar", new Date("2026-12-20T00:00:00.000Z"))).toEqual({ enabled: true, amount: 6 });
    expect(duskEarningRuleAt(config, "repAction", new Date("2026-12-27T00:00:00.000Z"))).toEqual({ enabled: true, amount: 2 });
    expect(parseDuskGuildEconomyConfig(GUILD, JSON.stringify(config))).not.toBeNull();
    for (const rules of [{ fwaWar: { enabled: true, amount: 31 } }, { repAction: { enabled: true, amount: 0 } }, { mystery: { enabled: true, amount: 1 } }]) {
      expect(parseDuskGuildEconomyConfig(GUILD, JSON.stringify({ ...base, earning: { ...base.earning, rules } }))).toBeNull();
    }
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

  it("keeps Discord leveling settings default-off when old rows omit them and rejects invalid values", () => {
    const base = defaultDuskGuildEconomyConfig(GUILD);
    const { discordLeveling: _ignored, ...legacy } = base;
    expect(parseDuskGuildEconomyConfig(GUILD, JSON.stringify(legacy))?.discordLeveling)
      .toEqual(DEFAULT_DISCORD_LEVEL_CONFIG);
    expect(parseDuskGuildEconomyConfig(GUILD, JSON.stringify({
      ...base,
      discordLeveling: { ...DEFAULT_DISCORD_LEVEL_CONFIG, rawAnalyticsEnabled: true },
    }))).toBeNull();
    expect(parseDuskGuildEconomyConfig(GUILD, JSON.stringify({
      ...base,
      discordLeveling: { ...DEFAULT_DISCORD_LEVEL_CONFIG, messageCooldownSeconds: -1 },
    }))).toBeNull();
    for (const cooldown of [30, 900]) {
      expect(parseDuskGuildEconomyConfig(GUILD, JSON.stringify({
        ...base,
        discordLeveling: { ...DEFAULT_DISCORD_LEVEL_CONFIG, messageCooldownSeconds: cooldown },
      }))?.discordLeveling.messageCooldownSeconds).toBe(120);
    }
    for (const cap of [0, 1, 2, 3]) {
      expect(parseDuskGuildEconomyConfig(GUILD, JSON.stringify({
        ...base,
        discordLeveling: { ...DEFAULT_DISCORD_LEVEL_CONFIG, weeklyPresentIssuanceCap: cap },
      }))).not.toBeNull();
    }
    expect(parseDuskGuildEconomyConfig(GUILD, JSON.stringify({
      ...base,
      discordLeveling: { ...DEFAULT_DISCORD_LEVEL_CONFIG, weeklyPresentIssuanceCap: 4 },
    }))).toBeNull();
    expect(parseDuskGuildEconomyConfig(GUILD, JSON.stringify({
      ...base,
      discordLeveling: { ...DEFAULT_DISCORD_LEVEL_CONFIG, excludedChannelIds: ["not-a-snowflake"] },
    }))).toBeNull();
    expect(parseDuskGuildEconomyConfig(GUILD, JSON.stringify({
      ...base,
      discordLeveling: { ...DEFAULT_DISCORD_LEVEL_CONFIG, levelingActivatedAt: "not-a-date" },
    }))).toBeNull();
    expect(DEFAULT_DISCORD_LEVEL_CONFIG).toMatchObject({
      levelingActivatedAt: null,
      presentsActivatedAt: null,
      excludedChannelIds: [],
      excludedCategoryIds: [],
    });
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

  it("reads saved eligibility requirements, defaults the rest on, and rejects malformed ones", () => {
    const guildId = "123456789012345678";
    const base = defaultDuskGuildEconomyConfig(guildId);
    const saved = (eligibility: unknown) => parseDuskGuildEconomyConfig(guildId, JSON.stringify({ ...base, market: { ...base.market, eligibility } }));
    const config = saved({ "fwa-attacks": { enabled: false, days: 14 } })!;
    expect(duskEligibilityRuleSetting(config, "fwa-attacks")).toEqual({ enabled: false, days: 14 });
    expect(duskEligibilityRuleSetting(config, "other-attacks")).toEqual({ enabled: true, days: null });
    for (const bad of [{ "fwa-attacks": { enabled: "no", days: null } }, { "fwa-attacks": { enabled: true, days: 0 } }, { "fwa-attacks": { enabled: true, days: 181 } }, { ownership: { enabled: false, days: null } }]) {
      expect(saved(bad)).toBeNull();
    }
  });
});

describe("settings authority before the one-time import", () => {
  const start = "2026-12-25T08:00:00.000Z";
  const marker = { key: "dusk_guild_economy_authority", value: JSON.stringify({ version: 1, actor: "operator", reason: "import", at: start, importedGuildCount: 1 }) };
  const reader = (rows: Array<{ key: string; value: string }> = []) =>
    ({ botSetting: { findMany: async () => rows } }) as never;
  const read = (env: NodeJS.ProcessEnv, rows?: Array<{ key: string; value: string }>) =>
    getDuskGuildEconomyAuthority(GUILD, reader(rows), env);

  it("gives a server with no legacy configuration durable settings with every route closed", async () => {
    const otherServersOnly = {
      GUILD_ID: "223456789012345678",
      DUSK_EARNING_GUILDS: `223456789012345678=${start}`,
      DUSK_MARKET_ROLE_IDS: "223456789012345678:323456789012345678",
    };
    expect(await read(otherServersOnly)).toEqual({ source: "database", config: defaultDuskGuildEconomyConfig(GUILD) });
  });

  it.each([
    ["GUILD_ID", GUILD],
    ["DUSK_EARNING_GUILDS", `${GUILD}=${start}`],
    ["DUSK_EARNING_GUILDS", `${GUILD}=not-a-date`],
    ["DUSK_PROACTIVE_SWAP_GUILDS", `${GUILD}=${start}`],
    ["DUSK_EARNING_RUNTIME_CONTROL_GUILDS", `223456789012345678, ${GUILD}`],
    ["DUSK_MARKET_RUNTIME_CONTROL_GUILD_IDS", GUILD],
    ["DUSK_MARKET_PURCHASE_GUILD_IDS", GUILD],
    ["DUSK_MARKET_TEST_GUILD_IDS", GUILD],
    ["DUSK_MARKET_ROLE_IDS", `${GUILD}:323456789012345678`],
    ["DUSK_TRANSFER_ACCEPT_GUILDS", GUILD],
    ["DUSK_TRANSFER_GUILD_CLANS", `223456789012345678=#P0Y000,#Q0Y000;${GUILD}=#P0Y000,#Q0Y000`],
    ["DUSK_TRANSFER_PAYOUT_GUILDS", `${GUILD}=${start}`],
  ])("keeps a server named in %s on its legacy behaviour until the import", async (variable, value) => {
    expect(await read({ [variable]: value })).toEqual({ source: "legacy" });
    expect((await read({ [variable]: value }, [marker])).source).toBe("database");
  });

  it("stays unavailable for every server while the import marker is unreadable", async () => {
    expect(await read({}, [{ key: marker.key, value: "{}" }])).toEqual({ source: "unavailable" });
  });
});
