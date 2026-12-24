import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";

/**
 * The season panel through CwlSeasonService and PostgreSQL, with a synthetic Clash API.
 * Skipped unless CWL_SEASON_PG_TEST_URL names a disposable database.
 */
const databaseUrl = process.env.CWL_SEASON_PG_TEST_URL;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, "cwl_season_test");
  process.env.DATABASE_URL = databaseUrl;
}
const database = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);

const GUILD = "900000000000000001";
const ADMIN = "900000000000000002";
const NOW = new Date("2030-03-23T12:00:00Z");

/** Invented clans: tag -> live name and war league. A null entry cannot be read. */
let live: Record<string, { name: string; leagueName: string } | null>;
const loadClan = vi.fn(async (tag: string) => {
  const clan = live[tag];
  if (!clan) throw new Error("not found");
  return clan;
});

const CHAMP = "#2PP0";
const MASTER_A = "#2PP2";
const MASTER_B = "#2PP8";
const CRYSTAL = "#2PP9";
const UNREADABLE = "#2PPY";
const NEW_NORMAL = "#2QQ0";
const NEW_LAZY = ["#2QQ2", "#2QQ8", "#2QQ9", "#2QQY"];

async function service(now: Date = NOW) {
  const { CwlSeasonService } = await import("../src/services/CwlSeasonService");
  return new CwlSeasonService({ loadClan, now: () => now });
}

async function seedRegistry(season = "2030-03") {
  for (const [index, tag] of [CHAMP, MASTER_A, MASTER_B, CRYSTAL, UNREADABLE].entries()) {
    await database.cwlTrackedClan.create({
      data: { season, tag, name: `Old ${tag}`, leagueLabel: "Master League I", createdAt: new Date(2030, 0, index + 1) },
    });
  }
}

async function seedRoster(clanTag: string, title: string, settings: Record<string, unknown> = {}) {
  return database.roster.create({
    data: { guildId: GUILD, rosterType: "CWL", rosterCategory: "signup", clanTag, title, timezone: "UTC", ...settings },
  });
}

/** Everything the draft must never write. */
async function protectedState() {
  return {
    registry: await database.cwlTrackedClan.findMany({ orderBy: [{ season: "asc" }, { tag: "asc" }] }),
    rosters: await database.roster.findMany({ orderBy: { id: "asc" } }),
    signups: await database.rosterSignup.findMany(),
  };
}

afterAll(async () => {
  await database.$disconnect();
});

const byTag = <T extends { tag: string }>(clans: T[], tag: string) => clans.find((clan) => clan.tag === tag)!;

describe.skipIf(!databaseUrl)("CWL season draft on PostgreSQL", () => {
  beforeEach(async () => {
    await resetDisposableDatabase(
      database,
      databaseUrl!,
      [
        "CwlSeasonDraft",
        "CwlSeasonDraftClan",
        "CwlTrackedClan",
        "Roster",
        "PlayerLink",
        "ExternalPlayerWeightCurrent",
        "BotSetting",
      ],
      "cwl_season_test",
    );
    loadClan.mockClear();
    live = {
      [CHAMP]: { name: "Alpha", leagueName: "Champion League III" },
      [MASTER_A]: { name: "Bravo", leagueName: "Master League I" },
      [MASTER_B]: { name: "Charlie", leagueName: "Master League I" },
      [CRYSTAL]: { name: "Delta", leagueName: "Crystal League I" },
      [UNREADABLE]: null,
      [NEW_NORMAL]: { name: "Nova", leagueName: "Unranked" },
      ...Object.fromEntries(NEW_LAZY.map((tag, i) => [tag, { name: `Lazy ${i + 1}`, leagueName: "Unranked" }])),
    };
  });
  it("drafts next month from the current clan list with live names, leagues and proposals", async () => {
    await seedRegistry();
    const before = await protectedState();

    const view = await (await service()).open({ guildId: GUILD, userId: ADMIN });

    expect(view.season).toBe("2030-04");
    expect(view.selectableSeasons).toEqual(["2030-03", "2030-04"]);
    expect(view.clans.map((clan) => [clan.name, clan.league, clan.effectiveDecision])).toEqual([
      ["Alpha", "CH3", "CARRY"],
      ["Bravo", "M1", "CARRY"],
      ["Charlie", "M1", "CARRY"],
      ["Delta", "BELOW", "RETIRE"],
      [`Old ${UNREADABLE}`, "UNKNOWN", "CARRY"],
    ]);
    expect(view.rosters.map((roster) => roster.title)).toEqual([
      "Champions 3 | Alpha | 2030-04",
      "Masters 1 [A] | Bravo | 2030-04",
      "Masters 1 [B] | Charlie | 2030-04",
    ]);
    expect(view.warnings.join("\n")).toContain(`League could not be read: Old ${UNREADABLE}.`);
    expect(await protectedState()).toEqual(before);
  });

  it("targets the current month until its signups close", async () => {
    await seedRegistry("2030-02");
    const early = await (await service(new Date("2030-03-01T07:59:00Z"))).open({ guildId: GUILD, userId: ADMIN });
    const late = await (await service(new Date("2030-03-01T08:00:00Z"))).open({ guildId: "other-guild", userId: ADMIN });
    expect(early.season).toBe("2030-03");
    expect(late.season).toBe("2030-04");
  });

  it("switches between the current and next month and refuses any other", async () => {
    await seedRegistry();
    const panel = await service();
    const current = await panel.open({ guildId: GUILD, userId: ADMIN, season: "2030-03" });
    const next = await panel.open({ guildId: GUILD, userId: ADMIN, season: "2030-04" });
    expect(current.draftId).not.toBe(next.draftId);
    await expect(panel.open({ guildId: GUILD, userId: ADMIN, season: "2030-05" })).rejects.toThrow(
      "Only the current or next month",
    );
  });

  it("resumes the same draft, keeps choices and follows the clan list", async () => {
    await seedRegistry();
    const panel = await service();
    const first = await panel.open({ guildId: GUILD, userId: ADMIN });
    await panel.apply({
      guildId: GUILD,
      draftId: first.draftId,
      userId: ADMIN,
      change: { kind: "setDecision", clanTag: CRYSTAL, decision: "CARRY" },
    });
    await database.cwlTrackedClan.deleteMany({ where: { tag: MASTER_B } });
    live[MASTER_A] = null;

    const again = await (await service()).open({ guildId: GUILD, userId: ADMIN });

    expect(again.draftId).toBe(first.draftId);
    expect(again.clans.map((clan) => clan.tag)).not.toContain(MASTER_B);
    expect(byTag(again.clans, CRYSTAL)).toMatchObject({ proposed: "RETIRE", effectiveDecision: "CARRY" });
    expect(byTag(again.clans, MASTER_A)).toMatchObject({ name: "Bravo", league: "M1" });
    expect(again.rosters.map((roster) => roster.title)).toContain("Masters 3 | Delta | 2030-04");
    expect(await database.cwlSeasonDraft.count()).toBe(1);
  });

  it("creates one draft when opened twice at once", async () => {
    await seedRegistry();
    const panel = await service();
    const [a, b] = await Promise.all([
      panel.open({ guildId: GUILD, userId: ADMIN }),
      panel.open({ guildId: GUILD, userId: ADMIN }),
    ]);
    expect(a.draftId).toBe(b.draftId);
    expect(a.clans).toHaveLength(5);
  });

  it("plans five new seeds with a changeable target and never retires them", async () => {
    await seedRegistry();
    const before = await protectedState();
    const panel = await service();
    const { draftId } = await panel.open({ guildId: GUILD, userId: ADMIN });

    const added = await panel.apply({
      guildId: GUILD,
      draftId,
      userId: ADMIN,
      change: { kind: "setNewSeeds", normal: NEW_NORMAL, lazy: NEW_LAZY.join(", ") },
    });
    const retargeted = await panel.apply({
      guildId: GUILD,
      draftId,
      userId: ADMIN,
      change: { kind: "setSeedTarget", clanTag: NEW_LAZY[0], target: "CH3" },
    });

    const seeds = added.view.clans.filter((clan) => clan.isNewSeed);
    expect(seeds).toHaveLength(5);
    expect(seeds.every((clan) => clan.seedTarget === "CH2" && clan.effectiveDecision === "CARRY")).toBe(true);
    expect(added.view.warnings.join("\n")).not.toContain("seed(s) entered");
    expect(byTag(retargeted.view.clans, NEW_LAZY[0]).seedTarget).toBe("CH3");
    expect(retargeted.view.rosters.filter((roster) => roster.isNewSeed).map((roster) => roster.title)).toEqual([
      "Champions 2 [A] | Nova | 2030-04",
      "Champions 2 [B] | Lazy 2 | 2030-04",
      "Champions 2 [C] | Lazy 3 | 2030-04",
      "Champions 2 [D] | Lazy 4 | 2030-04",
      "Champions 3 [B] | Lazy 1 | 2030-04",
    ]);
    // No Masters 2 or 3 clan exists, so none is invented.
    expect(retargeted.view.rosters.some((roster) => roster.league === "M2")).toBe(false);
    expect(await protectedState()).toEqual(before);
  });

  it("warns about an unusual seed count and drops a seed that is no longer entered", async () => {
    await seedRegistry();
    const panel = await service();
    const { draftId } = await panel.open({ guildId: GUILD, userId: ADMIN });
    const set = (normal: string, lazy: string) =>
      panel.apply({ guildId: GUILD, draftId, userId: ADMIN, change: { kind: "setNewSeeds", normal, lazy } });

    const first = await set(NEW_NORMAL, `${CHAMP} ${NEW_LAZY[0]} !!`);
    expect(first.notices.join("\n")).toContain("Ignored invalid tags");
    expect(first.notices).toContain(`${CHAMP} was already listed and is now a new seed.`);
    expect(first.view.warnings).toContain("2 new lazy seed(s) entered; 4 expected.");

    const second = await set("", NEW_LAZY[0]);
    expect(second.view.clans.map((clan) => clan.tag)).not.toContain(NEW_NORMAL);
    expect(byTag(second.view.clans, CHAMP)).toMatchObject({ isNewSeed: false, seedTarget: null });
  });

  it("seeds presets from last month's roster settings and copies them into the next draft", async () => {
    await seedRegistry();
    await seedRoster(CHAMP, "Champions 3 | Alpha | 2030-03", { maxMembers: 30, minimumWeight: 180000 });
    await seedRoster(MASTER_A, "Masters 1 [A] | Bravo | 2030-03", {
      maxMembers: 40,
      minTownhall: 19,
      rosterRoleId: "role-m1",
      endsAt: new Date("2030-03-01T08:00:00Z"),
      visitorSignupOpensAt: new Date("2030-02-28T08:00:00Z"),
      importMembers: true,
    });
    const panel = await service();
    const march = await panel.open({ guildId: GUILD, userId: ADMIN });

    const [champ, masterA, masterB] = march.rosters;
    expect(champ.settings).toMatchObject({ maxMembers: 30, minimumWeight: 180000 });
    expect(masterB.settings).toEqual(masterA.settings);
    expect(masterB.settings).toMatchObject({
      maxMembers: 40,
      minTownhall: 19,
      rosterRoleId: "role-m1",
      visitorSignupLeadMinutes: 1440,
    });
    expect(masterB.closesAt.toISOString()).toBe("2030-04-01T08:00:00.000Z");

    await panel.apply({
      guildId: GUILD,
      draftId: march.draftId,
      userId: ADMIN,
      change: { kind: "setClanType", clanTag: MASTER_A, clanType: "NORMAL" },
    });
    await database.roster.deleteMany();
    const april = await (await service(new Date("2030-04-23T00:00:00Z"))).open({ guildId: GUILD, userId: ADMIN });

    expect(april.season).toBe("2030-05");
    expect(byTag(april.clans, MASTER_A).clanType).toBe("NORMAL");
    expect(april.rosters.find((roster) => roster.clanTag === MASTER_A)!.settings.maxMembers).toBe(40);
  });

  it("counts each linked account once against the seed thresholds", async () => {
    await seedRegistry();
    const weights = [...Array(20).fill(186000), ...Array(10).fill(183000), ...Array(5).fill(170000)];
    for (const [index, weight] of weights.entries()) {
      // Player tags use only the Clash tag alphabet.
      const playerTag = `#PPPP${"0289PYLQGRJCUV"[Math.floor(index / 14)]}${"0289PYLQGRJCUV"[index % 14]}`;
      await database.playerLink.create({ data: { playerTag, discordUserId: `${index}` } });
      await database.externalPlayerWeightCurrent.create({
        data: { playerTag, weight, source: "TEST", measuredAt: NOW },
      });
    }
    // A linked account with no known weight never counts.
    await database.playerLink.create({ data: { playerTag: "#VVVVVV", discordUserId: "unknown-weight" } });
    const panel = await service();
    const { draftId } = await panel.open({ guildId: GUILD, userId: ADMIN });
    await panel.apply({
      guildId: GUILD,
      draftId,
      userId: ADMIN,
      change: { kind: "setNewSeeds", normal: NEW_NORMAL, lazy: NEW_LAZY[0] },
    });
    await panel.apply({
      guildId: GUILD,
      draftId,
      userId: ADMIN,
      change: { kind: "setSeedTarget", clanTag: NEW_LAZY[0], target: "CH3" },
    });

    const preview = await panel.preview({ guildId: GUILD, draftId });

    expect(preview.pool.map(({ target, needed, onFile, available }) => ({ target, needed, onFile, available }))).toEqual([
      { target: "CH2", needed: 15, onFile: 20, available: 20 },
      // 30 meet 182k, but the CH2 seed already takes 15 of them.
      { target: "CH3", needed: 15, onFile: 30, available: 15 },
    ]);
  });

  it("does not let another server read or change a draft", async () => {
    await seedRegistry();
    const panel = await service();
    const { draftId } = await panel.open({ guildId: GUILD, userId: ADMIN });
    await expect(panel.view({ guildId: "other-guild", draftId })).rejects.toThrow("not found");
  });
});

describe.skipIf(!databaseUrl)("CWL season editing on PostgreSQL", () => {
  beforeEach(async () => {
    await resetDisposableDatabase(
      database,
      databaseUrl!,
      ["CwlSeasonDraft", "CwlSeasonDraftClan", "CwlTrackedClan", "Roster", "PlayerLink", "BotSetting"],
      "cwl_season_test",
    );
    live = {
      [CHAMP]: { name: "Alpha", leagueName: "Champion League III" },
      [MASTER_A]: { name: "Bravo", leagueName: "Master League I" },
      [MASTER_B]: { name: "Charlie", leagueName: "Master League I" },
      [CRYSTAL]: { name: "Delta", leagueName: "Crystal League I" },
      [UNREADABLE]: { name: "Echo", leagueName: "Master League II" },
    };
    await seedRegistry();
  });

  const APRIL_23 = new Date("2030-04-23T00:00:00Z");

  async function draft(now: Date = NOW) {
    const panel = await service(now);
    const opened = await panel.open({ guildId: GUILD, userId: ADMIN });
    const change = async (next: any) =>
      (await panel.apply({ guildId: GUILD, draftId: opened.draftId, userId: ADMIN, change: next })).view;
    return { panel, opened, change };
  }

  const rosterFor = (view: { rosters: Array<{ clanTag: string; settings: any }> }, tag: string) =>
    view.rosters.find((roster) => roster.clanTag === tag)!.settings;
  const M1_LAZY = { kind: "preset", league: "M1", clanType: "LAZY" } as const;

  it("applies a preset edit to its league and type and carries it to the next season", async () => {
    await seedRoster(MASTER_A, "Masters 1 [A] | Bravo | 2030-03", { maxMembers: 40, minTownhall: 18 });
    const before = await protectedState();
    const { change } = await draft();

    const view = await change({
      kind: "setRules",
      scope: M1_LAZY,
      rules: { maxMembers: "45", minTownhall: "", maxAccountsPerUser: "2" },
    });

    for (const tag of [MASTER_A, MASTER_B]) {
      expect(rosterFor(view, tag)).toMatchObject({ maxMembers: 45, minTownhall: null, maxAccountsPerUser: 2 });
    }
    expect(rosterFor(view, CHAMP)).toMatchObject({ maxMembers: null, maxAccountsPerUser: null });
    // Published rosters are never rewritten by a preset.
    expect(await protectedState()).toEqual(before);
    const next = (await draft(APRIL_23)).opened;
    expect(rosterFor(next, MASTER_B)).toMatchObject({ maxMembers: 45, minTownhall: null, maxAccountsPerUser: 2 });
  });

  it("changes only the overridden clan for this month, and can reset it", async () => {
    const { change } = await draft();
    await change({ kind: "setRules", scope: M1_LAZY, rules: { maxMembers: "45", minTownhall: "18" } });
    const scope = { kind: "clan", clanTag: MASTER_A } as const;

    // An unchanged prefilled value keeps following the preset; a blank one removes the limit.
    const view = await change({ kind: "setRules", scope, rules: { maxMembers: "45", minTownhall: "" } });
    await change({ kind: "setRules", scope: M1_LAZY, rules: { maxMembers: "50" } });
    const after = await change({ kind: "setClanType", clanTag: MASTER_A, clanType: "LAZY" });

    expect(rosterFor(view, MASTER_B)).toMatchObject({ maxMembers: 45, minTownhall: 18 });
    expect(rosterFor(after, MASTER_A)).toMatchObject({ maxMembers: 50, minTownhall: null });
    expect(byTag(after.clans, MASTER_A).overrides).toEqual({ minTownhall: null });
    const next = (await draft(APRIL_23)).opened;
    expect(rosterFor(next, MASTER_A)).toMatchObject({ maxMembers: 50, minTownhall: 18 });

    const reset = await change({ kind: "clearOverrides", clanTag: MASTER_A });
    expect(rosterFor(reset, MASTER_A)).toMatchObject({ maxMembers: 50, minTownhall: 18 });
  });

  it("moves one clan to another preset without changing its league title", async () => {
    const { change } = await draft();
    await change({ kind: "setRules", scope: { kind: "preset", league: "M2", clanType: "NORMAL" }, rules: { maxMembers: "15" } });

    const view = await change({ kind: "setPresetSource", clanTag: MASTER_A, source: { league: "M2", clanType: "NORMAL" } });

    expect(rosterFor(view, MASTER_A).maxMembers).toBe(15);
    expect(rosterFor(view, MASTER_B).maxMembers).toBeNull();
    expect(view.rosters.find((roster) => roster.clanTag === MASTER_A)!.title).toBe("Masters 1 [A] | Bravo | 2030-04");
    const back = await change({ kind: "setPresetSource", clanTag: MASTER_A, source: null });
    expect(rosterFor(back, MASTER_A).maxMembers).toBeNull();
  });

  it("refuses rules that cannot be read or contradict each other, keeping what was saved", async () => {
    const { panel, opened, change } = await draft();
    await change({ kind: "setRules", scope: M1_LAZY, rules: { minimumWeight: "170k" } });
    const refuse = (rules: any, scope: any = M1_LAZY) => expect(change({ kind: "setRules", scope, rules })).rejects;

    await refuse({ maxMembers: "lots" }).toThrow("Max members must be a whole number");
    await refuse({ maximumWeight: "160,000" }).toThrow("minimum signup weight cannot be greater");
    await refuse({ maximumWeight: "160000" }, { kind: "clan", clanTag: MASTER_A }).toThrow("cannot be greater");

    const saved = await panel.view({ guildId: GUILD, draftId: opened.draftId });
    expect(rosterFor(saved, MASTER_A)).toMatchObject({ minimumWeight: 170000, maximumWeight: null, maxMembers: null });
  });

  it("skips a clan for one month without retiring it", async () => {
    const { change } = await draft();
    const view = await change({ kind: "setDecision", clanTag: MASTER_A, decision: "SKIP" });

    expect(view.rosters.map((roster) => roster.clanTag)).not.toContain(MASTER_A);
    expect(byTag(view.clans, MASTER_A).effectiveDecision).toBe("SKIP");
    expect(byTag((await draft(APRIL_23)).opened.clans, MASTER_A).effectiveDecision).toBe("CARRY");
  });

  it("keeps each clan's own roster roles over the preset, unless the organiser changes them", async () => {
    const roles = (roster: string | null, required: string | null) => ({ rosterRoleId: roster, requiredSignupRoleId: required });
    await seedRoster(MASTER_A, "Masters 1 [A] | Bravo | 2030-03", roles("role-bravo", "need-bravo"));
    await seedRoster(MASTER_B, "Masters 1 [B] | Charlie | 2030-03", roles("role-charlie", null));
    const { opened, change } = await draft();

    expect(rosterFor(opened, MASTER_A)).toMatchObject(roles("role-bravo", "need-bravo"));
    expect(rosterFor(opened, MASTER_B)).toMatchObject(roles("role-charlie", null));

    const presetEdited = await change({
      kind: "setRules",
      scope: M1_LAZY,
      rules: { rosterRoleId: "role-preset", requiredSignupRoleId: "need-preset" },
    });
    expect(rosterFor(presetEdited, MASTER_A)).toMatchObject(roles("role-bravo", "need-bravo"));
    // Charlie has no signup role of its own, so the preset one applies.
    expect(rosterFor(presetEdited, MASTER_B)).toMatchObject(roles("role-charlie", "need-preset"));

    const view = await change({
      kind: "setRules",
      scope: { kind: "clan", clanTag: MASTER_A },
      rules: { rosterRoleId: "role-new" },
    });
    expect(rosterFor(view, MASTER_A)).toMatchObject(roles("role-new", "need-bravo"));

    // The role stays with the clan in the next draft, even with last month's rosters gone.
    await database.roster.deleteMany();
    const next = (await draft(APRIL_23)).opened;
    expect(rosterFor(next, MASTER_A)).toMatchObject(roles("role-new", "need-bravo"));
    expect(rosterFor(next, MASTER_B)).toMatchObject(roles("role-charlie", "need-preset"));
  });

  it("applies preset roles to every clan that has no role of its own", async () => {
    await seedRoster(MASTER_A, "Masters 1 [A] | Bravo | 2030-03", { rosterRoleId: "role-bravo" });
    await seedRoster(MASTER_B, "Masters 1 [B] | Charlie | 2030-03");
    const { opened, change } = await draft();
    expect(rosterFor(opened, MASTER_B)).toMatchObject({ rosterRoleId: null, requiredSignupRoleId: null });

    const view = await change({
      kind: "setRules",
      scope: M1_LAZY,
      rules: { rosterRoleId: "role-preset", requiredSignupRoleId: "need-preset" },
    });

    expect(rosterFor(view, MASTER_B)).toMatchObject({ rosterRoleId: "role-preset", requiredSignupRoleId: "need-preset" });
    expect(rosterFor(view, MASTER_A)).toMatchObject({ rosterRoleId: "role-bravo", requiredSignupRoleId: "need-preset" });
  });

  it("keeps an explicit no-role choice, and reset goes back to following the preset", async () => {
    await seedRoster(MASTER_A, "Masters 1 [A] | Bravo | 2030-03", { rosterRoleId: "role-bravo" });
    const { change } = await draft();
    await change({ kind: "setRules", scope: M1_LAZY, rules: { rosterRoleId: "role-preset" } });
    const scope = { kind: "clan", clanTag: MASTER_A } as const;
    const none = await change({ kind: "setRules", scope, rules: { rosterRoleId: null } });
    expect(rosterFor(none, MASTER_A).rosterRoleId).toBeNull();
    // The roster made with no role must not undo the choice, and neither must reopening.
    await seedRoster(MASTER_A, "Masters 1 | Bravo | 2030-04", { createdAt: new Date(Date.now() + 60_000) });
    expect(rosterFor((await draft(APRIL_23)).opened, MASTER_A).rosterRoleId).toBeNull();

    const reset = await change({ kind: "clearOverrides", clanTag: MASTER_A });
    expect(rosterFor(reset, MASTER_A).rosterRoleId).toBe("role-preset");
    expect(rosterFor((await draft()).opened, MASTER_A).rosterRoleId).toBe("role-preset");
  });

  it("does not turn a followed preset role into the clan's own when its roster carries it", async () => {
    const { change } = await draft();
    await change({ kind: "setRules", scope: M1_LAZY, rules: { rosterRoleId: "role-preset" } });
    await seedRoster(MASTER_A, "Masters 1 | Bravo | 2030-04", {
      rosterRoleId: "role-preset",
      createdAt: new Date(Date.now() + 60_000),
    });
    const next = await draft(APRIL_23);

    const view = await next.change({ kind: "setRules", scope: M1_LAZY, rules: { rosterRoleId: "role-later" } });

    expect(rosterFor(view, MASTER_A).rosterRoleId).toBe("role-later");
  });

  it("gives new seeds no preset signup weights, only the season's seed minimum or their own", async () => {
    await seedRoster(MASTER_A, "Champions 2 | Bravo | 2030-03", { minimumWeight: 180_000, maximumWeight: 200_000 });
    live[NEW_NORMAL] = { name: "Nova", leagueName: "Unranked" };
    const { change } = await draft();
    const seeded = await change({ kind: "setNewSeeds", normal: NEW_NORMAL, lazy: "" });
    expect(seeded.settings.seedSignupMinimums).toEqual({ CH1: null, CH2: null, CH3: null });
    expect(rosterFor(seeded, NEW_NORMAL)).toMatchObject({ minimumWeight: null, maximumWeight: null });

    const set = await change({ kind: "setSettings", values: { seedMinimums: { CH2: "150k", CH3: "" } } });
    expect(rosterFor(set, NEW_NORMAL).minimumWeight).toBe(150_000);
    // Saving the prefilled value stores no override, so the clan keeps following the season.
    const scope = { kind: "clan", clanTag: NEW_NORMAL } as const;
    const same = await change({ kind: "setRules", scope, rules: { minimumWeight: "150000" } });
    expect(byTag(same.clans, NEW_NORMAL).overrides).toBeNull();
    const own = await change({ kind: "setRules", scope, rules: { minimumWeight: "160k" } });
    expect(rosterFor(own, NEW_NORMAL).minimumWeight).toBe(160_000);

    live[NEW_NORMAL] = { name: "Nova", leagueName: "Unranked" };
    const next = await draft(APRIL_23);
    expect(next.opened.settings.seedSignupMinimums).toEqual({ CH1: null, CH2: 150_000, CH3: null });
    const reseeded = await next.change({ kind: "setNewSeeds", normal: "#2QQ2", lazy: "" });
    expect(rosterFor(reseeded, "#2QQ2").minimumWeight).toBe(150_000);
  });

  it("checks weight and town hall limits against what each roster would actually get", async () => {
    const { panel, opened, change } = await draft();
    const clanScope = { kind: "clan", clanTag: MASTER_A } as const;
    await change({ kind: "setRules", scope: clanScope, rules: { minimumWeight: "170k" } });
    await change({ kind: "setRules", scope: { kind: "preset", league: "M2", clanType: "LAZY" }, rules: { maxTownhall: "15" } });
    await change({ kind: "setRules", scope: { kind: "clan", clanTag: MASTER_B }, rules: { minTownhall: "17" } });

    await expect(change({ kind: "setRules", scope: M1_LAZY, rules: { maximumWeight: "160k" } })).rejects.toThrow(
      "Bravo: the minimum signup weight cannot be greater than the maximum (170,000 > 160,000)",
    );
    await expect(
      change({ kind: "setPresetSource", clanTag: MASTER_B, source: { league: "M2", clanType: "LAZY" } }),
    ).rejects.toThrow("Charlie: the minimum town hall cannot be greater than the maximum (17 > 15)");

    const saved = await panel.view({ guildId: GUILD, draftId: opened.draftId });
    expect(rosterFor(saved, MASTER_A).maximumWeight).toBeNull();
    expect(byTag(saved.clans, MASTER_B).overrides).toEqual({ minTownhall: 17 });

    // A season seed minimum may not pass a seed's own maximum.
    live[NEW_NORMAL] = { name: "Nova", leagueName: "Unranked" };
    await change({ kind: "setNewSeeds", normal: NEW_NORMAL, lazy: "" });
    await change({ kind: "setRules", scope: { kind: "clan", clanTag: NEW_NORMAL }, rules: { maximumWeight: "150k" } });
    await expect(change({ kind: "setSettings", values: { seedMinimums: { CH2: "155k" } } })).rejects.toThrow(
      "Nova: the minimum signup weight cannot be greater",
    );
  });

  it("takes a role from a roster made after the earlier draft", async () => {
    await seedRoster(MASTER_A, "Masters 1 | Bravo | 2030-03", { rosterRoleId: "role-old" });
    await draft();
    await seedRoster(MASTER_A, "Masters 1 | Bravo | 2030-04", { rosterRoleId: "role-manual", createdAt: new Date(Date.now() + 60_000) });

    expect(rosterFor((await draft(APRIL_23)).opened, MASTER_A).rosterRoleId).toBe("role-manual");
  });

  it("takes the first draft's closing time, visitor opening, timezone and channel from last month", async () => {
    for (const [index, tag] of [MASTER_A, MASTER_B].entries()) {
      await seedRoster(tag, `Masters 1 | ${index} | 2030-03`, {
        timezone: "America/New_York",
        displayTimezone: "America/New_York",
        // 1 March 18:30 in New York.
        endsAt: new Date("2030-03-01T23:30:00Z"),
        visitorSignupOpensAt: new Date("2030-02-28T23:30:00Z"),
        postedChannelId: "channel-cwl",
      });
    }
    await seedRoster(CHAMP, "Champions 3 | Alpha | 2030-03", { endsAt: new Date("2030-03-02T12:00:00Z") });

    const { opened } = await draft();

    expect(opened.settings).toMatchObject({
      timezone: "America/New_York",
      closeDay: 1,
      closeTime: "18:30",
      visitorSignupLeadMinutes: 1440,
      channelId: "channel-cwl",
    });
    // 18:30 New York in April is UTC-4.
    expect(opened.rosters[0].closesAt.toISOString()).toBe("2030-04-01T22:30:00.000Z");
    expect(rosterFor(opened, MASTER_A)).toMatchObject({ timezone: "America/New_York", visitorSignupLeadMinutes: 1440 });
    // This roster closed without a visitor window, and keeps none.
    expect(rosterFor(opened, CHAMP)).toMatchObject({ timezone: "UTC", visitorSignupLeadMinutes: null });
  });

  it("edits the season settings and thresholds and carries them to the next season", async () => {
    const { panel, opened, change } = await draft();
    await change({ kind: "setNewSeeds", normal: NEW_NORMAL, lazy: "" });
    live[NEW_NORMAL] = { name: "Nova", leagueName: "Unranked" };

    const view = await change({
      kind: "setSettings",
      values: {
        publishDay: "22", openTime: "9:00", closeDay: "2", closeTime: "20:15",
        visitorHours: "12", timezone: "EST", channelId: "channel-new",
        thresholds: { CH2: "186k", CH3: "181,000" },
      },
    });

    expect(view.settings).toMatchObject({
      publishDay: 22, openTime: "09:00", closeDay: 2, closeTime: "20:15",
      visitorSignupLeadMinutes: 720, timezone: "America/New_York", channelId: "channel-new",
      seedThresholds: {
        CH1: { weight: 188000, status: "experimental" },
        CH2: { weight: 186000, status: "required" },
        CH3: { weight: 181000, status: "provisional" },
      },
    });
    expect(view.rosters[0].opensAt.toISOString()).toBe("2030-03-22T13:00:00.000Z");
    expect(view.rosters[0].closesAt.toISOString()).toBe("2030-04-03T00:15:00.000Z");
    expect(rosterFor(view, MASTER_A)).toMatchObject({ timezone: "America/New_York", visitorSignupLeadMinutes: 720 });
    const preview = await panel.preview({ guildId: GUILD, draftId: opened.draftId });
    expect(preview.pool.map((line) => line.threshold.weight)).toEqual([186000]);

    const refuse = (values: any) => expect(change({ kind: "setSettings", values })).rejects;
    await refuse({ closeDay: "31" }).toThrow("between 1 and 28");
    await refuse({ closeTime: "25:00" }).toThrow("HH:MM");
    await refuse({ timezone: "Mars/Base" }).toThrow("timezone");
    await refuse({ thresholds: { CH2: "" } }).toThrow("Champions 2 threshold");

    const next = (await draft(APRIL_23)).opened;
    expect(next.settings).toEqual(view.settings);
    expect(next.rosters.find((roster) => roster.clanTag === MASTER_A)!.closesAt.toISOString()).toBe(
      "2030-05-03T00:15:00.000Z",
    );
  });
});

/** A Discord interaction as the panel sees it; every payload it sends is kept in order. */
function interaction(input: {
  customId?: string;
  values?: string[];
  fields?: Record<string, string>;
  admin?: boolean;
  kind?: "command" | "button" | "select" | "modal";
}) {
  const sent: any[] = [];
  const record = vi.fn(async (payload: unknown) => {
    sent.push(typeof payload === "string" ? { content: payload } : JSON.parse(JSON.stringify(payload)));
  });
  const kind = input.kind ?? "button";
  return {
    sent,
    customId: input.customId ?? "",
    values: input.values ?? [],
    fields: { getTextInputValue: (id: string) => input.fields?.[id] ?? "" },
    guildId: GUILD,
    user: { id: ADMIN },
    member: { roles: { cache: new Map() } },
    memberPermissions: { has: () => input.admin ?? true },
    inGuild: () => true,
    isButton: () => kind === "button",
    isStringSelectMenu: () => kind === "select",
    isModalSubmit: () => kind === "modal",
    deferUpdate: vi.fn(async () => undefined),
    editReply: record,
    reply: record,
    followUp: record,
    showModal: record,
  } as any;
}

const cocService = { getClan: async (tag: string) => {
  const clan = await loadClan(tag);
  return { name: clan.name, warLeague: { name: clan.leagueName } };
} } as any;

const controlsOf = (payload: any): any[] => (payload.components ?? []).flatMap((row: any) => row.components);
const control = (payload: any, label: string) => controlsOf(payload).find((entry) => entry.label === label);
const screen = (payload: any) => payload.embeds[0].description as string;
const inputsOf = (modal: any): any[] => modal.components.flatMap((row: any) => row.components);

describe.skipIf(!databaseUrl)("/roster season panel on PostgreSQL", () => {
  beforeEach(async () => {
    await resetDisposableDatabase(
      database,
      databaseUrl!,
      ["CwlSeasonDraft", "CwlSeasonDraftClan", "CwlTrackedClan", "Roster", "PlayerLink", "BotSetting"],
      "cwl_season_test",
    );
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    loadClan.mockClear();
    live = { [CHAMP]: { name: "Alpha", leagueName: "Champion League III" } };
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function panel() {
    return import("../src/commands/RosterSeason");
  }

  async function openPanel() {
    const command = interaction({ kind: "command" });
    await (await panel()).runRosterSeasonCommand(command, cocService);
    return command.sent.at(-1);
  }

  async function press(customId: string, extra: Parameters<typeof interaction>[0] = {}) {
    const event = interaction({ ...extra, customId });
    await (await panel()).handleCwlSeasonInteraction(event, cocService);
    return event.sent.at(-1);
  }

  it("pages a clan list longer than one Discord menu", async () => {
    for (let index = 0; index < 30; index += 1) {
      const tag = `#PPPP${"0289PYLQGRJCUV"[Math.floor(index / 14)]}${"0289PYLQGRJCUV"[index % 14]}`;
      live[tag] = { name: `Clan ${String(index).padStart(2, "0")}`, leagueName: "Master League I" };
      await database.cwlTrackedClan.create({ data: { season: "2030-03", tag } });
    }
    const first = await openPanel();
    const second = await press(control(first, "Next").custom_id);

    expect(first.embeds[0].title).toContain("2030-04");
    expect(controlsOf(first)[0].options).toHaveLength(25);
    expect(controlsOf(second)[0].options).toHaveLength(5);
    expect(screen(second)).toContain("Clan 29");
    expect(control(second, "Next").disabled).toBe(true);
  });

  it("enters new seeds, changes a clan and previews the rules", async () => {
    await database.cwlTrackedClan.create({ data: { season: "2030-03", tag: CHAMP } });
    await database.roster.create({
      data: {
        guildId: GUILD, rosterType: "CWL", rosterCategory: "signup", clanTag: CHAMP,
        title: "Champions 3 | Alpha | 2030-03", timezone: "UTC", maxMembers: 30, minimumWeight: 180000,
      },
    });
    live[NEW_NORMAL] = { name: "Nova", leagueName: "Unranked" };
    const opened = await openPanel();

    const modal = await press(control(opened, "New seeds").custom_id);
    expect(modal.components).toHaveLength(2);
    const seeded = await press(modal.custom_id, { kind: "modal", fields: { normal: NEW_NORMAL, lazy: "" } });
    expect(screen(seeded)).toContain("Nova");
    expect(screen(seeded)).toContain("New seed for Champions 2");

    const detail = await press(controlsOf(seeded)[0].custom_id, { kind: "select", values: [NEW_NORMAL] });
    const target = controlsOf(detail).find((entry) => entry.placeholder === "Seed target");
    const retargeted = await press(target.custom_id, { kind: "select", values: ["CH3"] });
    expect(screen(retargeted)).toContain("New seed for Champions 3");

    const preview = await press(control(retargeted, "Preview").custom_id);
    expect(screen(preview)).toContain("Champions 3 [A] | Nova | 2030-04");
    expect(screen(preview)).toContain("Max 30 members");
    // The carried clan keeps the league preset's signup minimum; the new seed gets none.
    const rulesOf = (name: string) => screen(preview).split("**Champions").find((block) => block.includes(name));
    expect(rulesOf("Alpha")).toContain("Signup weight 180,000+");
    expect(rulesOf("Nova")).not.toContain("Signup weight");
    expect(JSON.stringify(preview.embeds)).toContain("accounts on file, not signups");
    expect(JSON.stringify(preview.embeds)).toContain("182,000+, provisional");

    const march = await press(control(await press(control(preview, "Back to clans").custom_id), "Draft 2030-03").custom_id);
    expect(march.embeds[0].title).toContain("2030-03");
  });

  it("edits season settings, thresholds and channel from the panel", async () => {
    await database.cwlTrackedClan.create({ data: { season: "2030-03", tag: CHAMP } });
    const opened = await openPanel();
    const settings = await press(control(opened, "Season settings").custom_id);
    expect(screen(settings)).toContain("182,000+ (provisional)");
    expect(screen(settings)).toContain("188,000+ (experimental)");

    const dates = await press(control(settings, "Dates & times").custom_id);
    expect(inputsOf(dates).map((entry) => entry.value ?? "")).toEqual(["23", "08:00", "1", "08:00", ""]);
    const saved = await press(dates.custom_id, {
      kind: "modal",
      fields: { publishDay: "23", openTime: "08:00", closeDay: "2", closeTime: "19:00", visitorHours: "24" },
    });
    expect(screen(saved)).toContain("day 2 at 19:00");

    const thresholds = await press(control(saved, "Seed thresholds").custom_id);
    const raised = await press(thresholds.custom_id, {
      kind: "modal",
      fields: { CH1: "188000", CH2: "186000", CH3: "182000" },
    });
    expect(screen(raised)).toContain("186,000+ (required)");

    const channel = controlsOf(raised).find((entry) => entry.placeholder === "Signup channel");
    const moved = await press(channel.custom_id, { kind: "select", values: ["channel-new"] });
    expect(screen(moved)).toContain("<#channel-new>");

    const bad = await press((await press(control(moved, "Timezone").custom_id)).custom_id, {
      kind: "modal",
      fields: { timezone: "Mars/Base" },
    });
    expect(bad.content).toContain("Unknown timezone");
  });

  it("edits the seed signup minimums from the panel", async () => {
    await database.cwlTrackedClan.create({ data: { season: "2030-03", tag: CHAMP } });
    const settings = await press(control(await openPanel(), "Season settings").custom_id);
    const form = await press(control(settings, "Seed signup minimums").custom_id);
    expect(inputsOf(form).map((entry) => entry.value ?? "")).toEqual(["", "", ""]);

    const saved = await press(form.custom_id, { kind: "modal", fields: { CH1: "", CH2: "150k", CH3: "" } });

    expect(screen(saved)).toContain("Champions 2: 150,000+");
    expect(screen(saved)).toContain("Champions 1: none");
  });

  it("prefills a visitor opening that is not whole hours so it can be saved unchanged", async () => {
    await database.cwlTrackedClan.create({ data: { season: "2030-03", tag: CHAMP } });
    await seedRoster(CHAMP, "Champions 3 | Alpha | 2030-03", {
      endsAt: new Date("2030-03-01T08:00:00Z"),
      visitorSignupOpensAt: new Date("2030-03-01T06:30:00Z"),
    });
    const settings = await press(control(await openPanel(), "Season settings").custom_id);
    const dates = await press(control(settings, "Dates & times").custom_id);
    const prefilled = Object.fromEntries(inputsOf(dates).map((entry) => [entry.custom_id, entry.value ?? ""]));
    expect(prefilled.visitorHours).toBe("90m");

    const saved = await press(dates.custom_id, { kind: "modal", fields: { ...prefilled, closeTime: "19:00" } });

    expect(screen(saved)).toContain("day 1 at 19:00");
    expect((await database.cwlSeasonDraft.findFirstOrThrow()).settings).toMatchObject({ visitorSignupLeadMinutes: 90 });
  });

  it("edits a preset and then overrides one clan from the panel", async () => {
    await database.cwlTrackedClan.create({ data: { season: "2030-03", tag: CHAMP } });
    const opened = await openPanel();

    const list = await press(control(opened, "Rules presets").custom_id);
    const preset = await press(controlsOf(list)[0].custom_id, { kind: "select", values: ["CH3.LAZY"] });
    const limits = await press(control(preset, "Limits").custom_id);
    expect(inputsOf(limits)).toHaveLength(5);
    const limited = await press(limits.custom_id, {
      kind: "modal",
      fields: { maxMembers: "30", maxAccountsPerUser: "", minTownhall: "17", maxTownhall: "", noRoleSignupLimit: "0" },
    });
    expect(screen(limited)).toContain("Max 30 members");
    const single = await press(control(limited, "Several accounts: yes").custom_id);
    expect(screen(single)).toContain("One account per user");

    const roles = await press(control(single, "Roles & display").custom_id);
    const roster = controlsOf(roles).find((entry) => entry.placeholder === "Roster role");
    const withRole = await press(roster.custom_id, { kind: "select", values: ["role-new"] });
    expect(screen(withRole)).toContain("Roster role <@&role-new>");
    const sort = controlsOf(withRole).find((entry) => entry.placeholder === "Sort signups by");
    const sorted = await press(sort.custom_id, { kind: "select", values: ["weight"] });
    expect(screen(sorted)).toContain("Sorted by weight");
    const cleared = await press(control(sorted, "No roster role").custom_id);
    expect(screen(cleared)).not.toContain("Roster role <@&");

    const presetRules = await press(control(cleared, "Back").custom_id);
    const presetList = await press(control(presetRules, "Back").custom_id);
    const clans = await press(control(presetList, "Back to clans").custom_id);
    const picked = await press(controlsOf(clans)[0].custom_id, { kind: "select", values: [CHAMP] });
    const own = await press(control(picked, "Rules").custom_id);
    const weights = await press(control(own, "Weights & timing").custom_id);
    const overridden = await press(weights.custom_id, {
      kind: "modal",
      fields: { minimumWeight: "180k", maximumWeight: "", visitorHours: "", timezone: "" },
    });
    expect(screen(overridden)).toContain("Signup weight 180,000+");
    expect((await database.cwlSeasonDraftClan.findFirstOrThrow()).overrides).toEqual({ minimumWeight: 180000 });

    const source = controlsOf(overridden).find((entry) => entry.placeholder === "Use another preset");
    expect(source.options).toHaveLength(13);
    const borrowed = await press(source.custom_id, { kind: "select", values: ["M1.LAZY"] });
    expect(screen(borrowed)).toContain("Masters 1 lazy");
    const reset = await press(control(borrowed, "Use preset values").custom_id);
    expect(screen(reset)).not.toContain("180,000");
    expect(screen(reset)).toContain("Max 30 members");
  });

  it("reads the account pool only when the first preview page is shown", async () => {
    for (let index = 0; index < 10; index += 1) {
      const tag = `#PPPP0${"0289PYLQGRJCUV"[index]}`;
      live[tag] = { name: `Clan ${index}`, leagueName: "Master League I" };
      await database.cwlTrackedClan.create({ data: { season: "2030-03", tag } });
    }
    live[NEW_NORMAL] = { name: "Nova", leagueName: "Unranked" };
    const opened = await openPanel();
    const modal = await press(control(opened, "New seeds").custom_id);
    const seeded = await press(modal.custom_id, { kind: "modal", fields: { normal: NEW_NORMAL, lazy: "" } });
    const { prisma } = await import("../src/prisma");
    const accountReads = vi.spyOn(prisma.playerLink, "findMany");

    const first = await press(control(seeded, "Preview").custom_id);
    expect(accountReads).toHaveBeenCalledTimes(1);
    const second = await press(control(first, "Next").custom_id);
    expect(second.embeds[0].footer.text).toContain("Page 2/2");
    expect(accountReads).toHaveBeenCalledTimes(1);
    const back = await press(control(second, "Previous").custom_id);
    expect(JSON.stringify(back.embeds)).toContain("accounts on file, not signups");
    expect(accountReads).toHaveBeenCalledTimes(2);
    accountReads.mockRestore();
  });

  it("refuses someone without the permission and changes nothing", async () => {
    await database.cwlTrackedClan.create({ data: { season: "2030-03", tag: CHAMP } });
    const opened = await openPanel();
    const row = await database.cwlSeasonDraftClan.findFirstOrThrow();

    const refused = await press(`cwl-season:decide:${row.draftId}:0:${CHAMP}:SKIP`, { admin: false });
    const modal = await press(control(opened, "New seeds").custom_id, { admin: false });

    expect(refused.content).toContain("permission");
    expect(modal.content).toContain("permission");
    expect((await database.cwlSeasonDraftClan.findFirstOrThrow()).decision).toBeNull();
  });
});
