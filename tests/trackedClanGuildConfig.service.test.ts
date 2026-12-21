import { afterEach, describe, expect, it, vi } from "vitest";
import { requireUnambiguousLegacyGuildOwner, resolveTrackedClanGuildConfig, type LegacyTrackedClanConfig, upsertTrackedClanGuildConfig } from "../src/services/TrackedClanGuildConfigService";

const legacy: LegacyTrackedClanConfig = {
  tag: "#CLAN", clanBadge: "legacy badge", shortName: "RD", mailChannelId: "old-mail",
  logChannelId: "old-log", leaderChannelId: "old-leader", chatChannelId: "old-chat",
  clanRoleId: "old-clan-role", leadRoleId: "old-lead-role", repRoleId: "old-rep-role",
  notifyChannelId: "old-notify", notifyRole: "old-notify-role", notifyEnabled: true,
  mailConfig: { lastWarId: "legacy-war" }, fwaPoliceDmEnabled: true, fwaPoliceLogEnabled: false,
};

afterEach(() => vi.unstubAllEnvs());

function makeWriterDb() {
  const stored: Record<string, unknown> = {};
  const db = {
    trackedClan: { findUnique: vi.fn(async () => legacy) },
    trackedClanGuildConfig: {
      upsert: vi.fn(async ({ create, update }: any) => Object.assign(stored, create, update)),
    },
  };
  return { db: db as any, stored, upsert: db.trackedClanGuildConfig.upsert };
}

describe("resolveTrackedClanGuildConfig", () => {
  it("preserves legacy Rising Dawn behavior until a scoped config exists", () => {
    expect(resolveTrackedClanGuildConfig("guild-a", "#CLAN", legacy, null)).toEqual({
      ...legacy, fwaPoliceDmEnabled: true, fwaPoliceLogEnabled: false,
      mailConfig: { lastWarId: "legacy-war" }, guildId: "guild-a", tag: "#CLAN",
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

  it("preserves every untouched legacy field on the first mail-only scoped write", async () => {
    vi.stubEnv("GUILD_ID", "guild-owner");
    const { db, stored } = makeWriterDb();
    await upsertTrackedClanGuildConfig({
      db, guildId: "guild-owner", clanTag: "#CLAN", update: { mailConfig: { lastWarId: "new-war" } },
    });

    expect(stored).toMatchObject({
      clanBadge: "legacy badge", shortName: "RD", mailChannelId: "old-mail", logChannelId: "old-log",
      leaderChannelId: "old-leader", chatChannelId: "old-chat", clanRoleId: "old-clan-role",
      leadRoleId: "old-lead-role", repRoleId: "old-rep-role", notifyChannelId: "old-notify",
      notifyRole: "old-notify-role", notifyEnabled: true, fwaPoliceDmEnabled: true,
      fwaPoliceLogEnabled: false, mailConfig: { lastWarId: "new-war" },
    });
    expect(resolveTrackedClanGuildConfig("guild-owner", "#CLAN", legacy, stored as any)).toMatchObject({
      logChannelId: "old-log", clanBadge: "legacy badge", repRoleId: "old-rep-role",
      fwaPoliceDmEnabled: true, mailConfig: { lastWarId: "new-war" },
    });
  });

  it("preserves legacy mail and routing when the first scoped write changes police preferences", async () => {
    vi.stubEnv("GUILD_ID", "guild-owner");
    const { db, stored } = makeWriterDb();
    await upsertTrackedClanGuildConfig({
      db, guildId: "guild-owner", clanTag: "#CLAN",
      update: { fwaPoliceDmEnabled: false, fwaPoliceLogEnabled: true },
    });

    expect(resolveTrackedClanGuildConfig("guild-owner", "#CLAN", legacy, stored as any)).toMatchObject({
      clanBadge: "legacy badge", shortName: "RD", mailChannelId: "old-mail", logChannelId: "old-log",
      leaderChannelId: "old-leader", chatChannelId: "old-chat", clanRoleId: "old-clan-role",
      leadRoleId: "old-lead-role", repRoleId: "old-rep-role", notifyChannelId: "old-notify",
      notifyRole: "old-notify-role", notifyEnabled: true, mailConfig: { lastWarId: "legacy-war" },
      fwaPoliceDmEnabled: false, fwaPoliceLogEnabled: true,
    });
  });

  it("never copies legacy Discord settings into another guild's first scoped row", async () => {
    vi.stubEnv("GUILD_ID", "guild-owner");
    const { db, stored } = makeWriterDb();
    await upsertTrackedClanGuildConfig({
      db, guildId: "guild-other", clanTag: "#CLAN", update: { mailChannelId: "other-mail" },
    });

    expect(db.trackedClan.findUnique).not.toHaveBeenCalled();
    expect(stored).toMatchObject({ guildId: "guild-other", clanTag: "#CLAN", mailChannelId: "other-mail" });
    expect(stored).toMatchObject({ clanBadge: null, logChannelId: null, repRoleId: null });
    expect(stored.mailConfig).not.toEqual(legacy.mailConfig);
  });

  it("updates only the requesting guild when another guild stores the same clan config", async () => {
    const rows = new Map<string, Record<string, unknown>>([
      ["guild-a/#CLAN", {
        guildId: "guild-a", clanTag: "#CLAN", mailChannelId: "mail-a",
        mailConfig: { lastWarId: "war-a" }, fwaPoliceDmEnabled: true,
      }],
      ["guild-b/#CLAN", {
        guildId: "guild-b", clanTag: "#CLAN", mailChannelId: "mail-b",
        mailConfig: { lastWarId: "war-b" }, fwaPoliceDmEnabled: false,
      }],
    ]);
    const db = {
      trackedClan: { findUnique: vi.fn(async () => legacy) },
      trackedClanGuildConfig: {
        upsert: vi.fn(async ({ where, create, update }: any) => {
          const { guildId, clanTag } = where.guildId_clanTag;
          const key = `${guildId}/${clanTag}`;
          const row = { ...(rows.get(key) ?? create), ...update };
          rows.set(key, row);
          return row;
        }),
      },
    } as any;

    await upsertTrackedClanGuildConfig({
      db, guildId: "guild-a", clanTag: "#CLAN",
      update: { mailConfig: { lastWarId: "war-a-updated" }, fwaPoliceDmEnabled: false },
    });

    expect(rows.get("guild-a/#CLAN")).toMatchObject({
      mailChannelId: "mail-a", mailConfig: { lastWarId: "war-a-updated" }, fwaPoliceDmEnabled: false,
    });
    expect(rows.get("guild-b/#CLAN")).toEqual({
      guildId: "guild-b", clanTag: "#CLAN", mailChannelId: "mail-b",
      mailConfig: { lastWarId: "war-b" }, fwaPoliceDmEnabled: false,
    });
  });
});
