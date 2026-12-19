import { describe, expect, it } from "vitest";
import { requireUnambiguousLegacyGuildOwner, resolveTrackedClanGuildConfig, type LegacyTrackedClanConfig } from "../src/services/TrackedClanGuildConfigService";

const legacy: LegacyTrackedClanConfig = {
  tag: "#CLAN", clanBadge: "legacy badge", shortName: "RD", mailChannelId: "old-mail",
  logChannelId: "old-log", leaderChannelId: "old-leader", chatChannelId: "old-chat",
  clanRoleId: "old-clan-role", leadRoleId: "old-lead-role", repRoleId: "old-rep-role",
  notifyChannelId: "old-notify", notifyRole: "old-notify-role", notifyEnabled: true,
};

describe("resolveTrackedClanGuildConfig", () => {
  it("preserves legacy Rising Dawn behavior until a scoped config exists", () => {
    expect(resolveTrackedClanGuildConfig("guild-a", "#CLAN", legacy, null)).toEqual({
      ...legacy, fwaPoliceDmEnabled: false, fwaPoliceLogEnabled: false,
      mailConfig: undefined, guildId: "guild-a", tag: "#CLAN",
    });
  });

  it("resolves two guilds independently without leaking Discord routing identifiers", () => {
    const guildA = resolveTrackedClanGuildConfig("guild-a", "#CLAN", legacy, {
      ...legacy, id: "a", guildId: "guild-a", clanTag: "#CLAN", clanBadge: "A badge",
      shortName: "A", logChannelId: "a-log", createdAt: new Date(), updatedAt: new Date(),
    });
    const guildB = resolveTrackedClanGuildConfig("guild-b", "#CLAN", legacy, {
      ...legacy, id: "b", guildId: "guild-b", clanTag: "#CLAN", clanBadge: "B badge",
      shortName: "B", logChannelId: "b-log", createdAt: new Date(), updatedAt: new Date(),
    });
    expect(guildA.logChannelId).toBe("a-log");
    expect(guildB.logChannelId).toBe("b-log");
    expect(guildA.clanBadge).toBe("A badge");
    expect(guildB.clanBadge).toBe("B badge");
  });

  it("refuses a missing or ambiguous legacy ownership mapping", () => {
    expect(() => requireUnambiguousLegacyGuildOwner([])).toThrow("TB8_BACKFILL_OWNER_MISSING");
    expect(() => requireUnambiguousLegacyGuildOwner(["guild-a", "guild-b"])).toThrow("TB8_BACKFILL_OWNER_AMBIGUOUS");
    expect(requireUnambiguousLegacyGuildOwner(["guild-a", "guild-a"])).toBe("guild-a");
  });
});
