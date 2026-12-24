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
