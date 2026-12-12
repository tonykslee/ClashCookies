import { describe, expect, it, vi } from "vitest";
import { CommandPermissionService, getCommandTargetsFromInteraction } from "../src/services/CommandPermissionService";
import {
  ClanRecruitmentProfileError,
  ClanRecruitmentProfileService,
  formatProfile,
  formatProfileList,
  parseBlacklistType,
} from "../src/services/ClanRecruitmentProfileService";

const CLANS = [
  { tag: "#2QG2C08UP", name: "Rising Dawn", shortName: "RD" },
  { tag: "#PQL0289", name: "Zero Gravity", shortName: "ZG" },
  { tag: "#9YYYYYYY", name: "Eternal Bliss", shortName: "EB" },
];

/** Purpose: an in-memory stand-in for the two tables the service touches. */
function fakeDb() {
  const rows: any[] = [];
  const key = (where: any) => where.guildId_clanTag;
  const db: any = {
    rows,
    trackedClan: {
      findMany: vi.fn(async () => CLANS.map((clan) => ({ ...clan }))),
      findFirst: vi.fn(async ({ where }: any) => {
        const wanted = where.OR.map((clause: any) => String(clause.tag.equals).toUpperCase());
        return CLANS.find((clan) => wanted.includes(clan.tag.toUpperCase()) || wanted.includes(clan.tag.slice(1).toUpperCase())) ?? null;
      }),
    },
    clanRecruitmentProfile: {
      findUnique: vi.fn(async ({ where }: any) => rows.find((r) => r.guildId === key(where).guildId && r.clanTag === key(where).clanTag) ?? null),
      findMany: vi.fn(async ({ where }: any) => rows.filter((r) => r.guildId === where.guildId)),
      upsert: vi.fn(async ({ where, create, update }: any) => {
        const found = rows.find((r) => r.guildId === key(where).guildId && r.clanTag === key(where).clanTag);
        if (found) return Object.assign(found, update, { updatedAt: new Date() });
        const row = { blacklistType: null, familyFriendly: null, acceptingRecruits: null, updatedAt: new Date(), ...create };
        rows.push(row);
        return row;
      }),
    },
  };
  return db;
}

describe("clan recruitment profiles", () => {
  it("reports clans as explicitly unconfigured until leadership sets them", async () => {
    const service = new ClanRecruitmentProfileService(fakeDb());
    const view = await service.getProfile("g1", "2QG2C08UP");
    expect(view).toMatchObject({ blacklistType: null, familyFriendly: null, acceptingRecruits: null, configured: false });
    expect(formatProfile(view)).toContain("Blacklist type: not configured");
    const list = await service.listProfiles("g1");
    expect(list).toHaveLength(3);
    expect(formatProfileList(list)).toContain("**RD** (#2QG2C08UP) — not configured");
  });

  it("persists the Rising Dawn example configuration and merges partial updates", async () => {
    const db = fakeDb();
    const service = new ClanRecruitmentProfileService(db);
    await service.setProfile({ guildId: "g1", clanInput: "#2qg2c08up", actorId: "u1", blacklistType: "A" });
    await service.setProfile({ guildId: "g1", clanInput: "9YYYYYYY", actorId: "u1", blacklistType: "b", familyFriendly: true, acceptingRecruits: false });
    await service.setProfile({ guildId: "g1", clanInput: "2QG2C08UP", actorId: "u2", acceptingRecruits: true });

    expect(await service.getProfile("g1", "#2QG2C08UP")).toMatchObject({
      blacklistType: "A", familyFriendly: null, acceptingRecruits: true, configured: true, updatedByDiscordUserId: "u2",
    });
    expect(await service.getProfile("g1", "#9YYYYYYY")).toMatchObject({ blacklistType: "B", familyFriendly: true, acceptingRecruits: false });
    // A clan nobody configured is still unconfigured, never defaulted.
    expect(await service.getProfile("g1", "PQL0289")).toMatchObject({ configured: false, blacklistType: null });
    expect(db.rows).toHaveLength(2);
    const list = formatProfileList(await service.listProfiles("g1"));
    expect(list).toContain("**EB** (#9YYYYYYY) — type B · family-friendly yes · accepting no");
    expect(list).toContain("**ZG** (#PQL0289) — not configured");
  });

  it("isolates guilds: another guild neither sees nor changes a profile", async () => {
    const service = new ClanRecruitmentProfileService(fakeDb());
    await service.setProfile({ guildId: "g1", clanInput: "PQL0289", actorId: "u1", blacklistType: "C" });
    expect((await service.getProfile("g2", "PQL0289")).configured).toBe(false);
    await service.setProfile({ guildId: "g2", clanInput: "PQL0289", actorId: "u9", blacklistType: "A" });
    expect((await service.getProfile("g1", "PQL0289")).blacklistType).toBe("C");
    expect((await service.listProfiles("g2")).find((v) => v.shortName === "ZG")?.blacklistType).toBe("A");
  });

  it("refuses invalid types, empty updates and unmanaged clans without writing", async () => {
    const db = fakeDb();
    const service = new ClanRecruitmentProfileService(db);
    await expect(service.setProfile({ guildId: "g1", clanInput: "PQL0289", actorId: "u1", blacklistType: "D" })).rejects.toThrow("A, B or C");
    await expect(service.setProfile({ guildId: "g1", clanInput: "PQL0289", actorId: "u1" })).rejects.toThrow("at least one");
    await expect(service.setProfile({ guildId: "g1", clanInput: "#QQQQQQQQ", actorId: "u1", blacklistType: "A" })).rejects.toThrow(ClanRecruitmentProfileError);
    await expect(service.getProfile("g1", "not a tag")).rejects.toThrow("not one of the managed clans");
    expect(db.clanRecruitmentProfile.upsert).not.toHaveBeenCalled();
    expect(parseBlacklistType("x")).toBeNull();
    expect(parseBlacklistType(" c ")).toBe("C");
  });
});

describe("clan recruitment profile authorization", () => {
  const interaction = (sub: string, roles: string[], admin = false) =>
    ({
      commandName: "recruitment",
      guildId: "g1",
      user: { id: "111111111111111111" },
      inGuild: () => true,
      memberPermissions: { has: () => admin },
      member: { roles },
      options: { getSubcommandGroup: () => "profile", getSubcommand: () => sub },
    }) as any;
  const settings = (leader: string | null) => ({ get: vi.fn(async (key: string) => (key === "fwa_leader_role:g1" && leader ? leader : null)) }) as any;

  it("maps each subcommand to its own target, distinct from the template commands", () => {
    expect(getCommandTargetsFromInteraction(interaction("view", []))).toEqual(["recruitment:profile:view"]);
    expect(getCommandTargetsFromInteraction(interaction("set", []))).toEqual(["recruitment:profile:set"]);
    expect(getCommandTargetsFromInteraction(interaction("list", []))).toEqual(["recruitment:profile:list"]);
  });

  it("allows only the FWA leader role or administrators by default", async () => {
    const service = new CommandPermissionService(settings("222222222222222222"));
    for (const sub of ["view", "set", "list"]) {
      const targets = getCommandTargetsFromInteraction(interaction(sub, []));
      expect(await service.canUseAnyTarget(targets, interaction(sub, ["222222222222222222"]))).toBe(true);
      expect(await service.canUseAnyTarget(targets, interaction(sub, [], true))).toBe(true);
      expect(await service.canUseAnyTarget(targets, interaction(sub, ["333333333333333333"]))).toBe(false);
    }
    expect(await new CommandPermissionService(settings(null)).canUseAnyTarget(["recruitment:profile:set"], interaction("set", ["222222222222222222"]))).toBe(false);
  });
});
