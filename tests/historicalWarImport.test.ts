import { beforeEach, describe, expect, it, vi } from "vitest";

// Entirely made-up tags and players. The database is in memory.
const prismaMock = vi.hoisted(() => ({
  clanWarHistory: { findFirst: vi.fn(), findUnique: vi.fn() },
  warLookup: { findUnique: vi.fn() },
  clanWarParticipation: { findMany: vi.fn() },
  trackedClan: { findFirst: vi.fn(async () => null), findUnique: vi.fn(async () => null) },
}));
vi.mock("../src/prisma", () => ({ prisma: prismaMock }));
vi.mock("../src/services/war-events/warIdAllocator", () => ({
  nextWarId: vi.fn(async (db: any) => 900 + db.tables.clanWarHistory.length),
}));

import { parseImportHistoricalWarsArgs } from "../src/scripts/importHistoricalWars";
import { parseChocolateClashWarPage } from "../src/services/ChocolateClashWarPage";
import {
  buildImportedArchive,
  HistoricalWarImportService,
  parseImportInput,
} from "../src/services/HistoricalWarImportService";
import { WarComplianceService } from "../src/services/WarComplianceService";
import { WarEventHistoryService } from "../src/services/war-events/history";

const GUILD = "guild-1";
// The guild's records are one second after the page.
const RECORD_START = new Date("2026-01-02T10:00:01.000Z");
const NOW = () => new Date("2026-02-01T00:00:00.000Z");

type Hit = [target: number, stars: number, percent: number];
const OURS: Hit[][] = [
  [
    [1, 3, 100],
    [2, 2, 70],
  ],
  [[2, 3, 100]],
  [[3, 2, 60]],
  [],
  [[1, 1, 30]],
];
const THEIRS: Hit[][] = [[[1, 2, 80]], [], [], [], []];

const cell = (hits: Hit[], suffix: string) =>
  hits.length === 0
    ? "No attacks"
    : hits
        .map(([t, s, p], i) => `${i + 1}. Hit #${t}: ${s} stars ${p}${suffix}<br>`)
        .join("");

const member = (side: string, position: number, name: string, css = "") =>
  `<td${css}>${position}</td><td>${name} (<a href="https://cc.test/member.php?tag=${side}${position}">#${side}${position}</a>)</td>`;

function page(
  options: { ours?: Hit[][]; header?: string; status?: string; updated?: string } = {},
): string {
  const ours = options.ours ?? OURS;
  const rows = ours
    .map(
      (hits, index) =>
        `<tr>${member("PA", index + 1, index === 0 ? "A &amp; (B)" : `Ours${index + 1}`)}<td>${cell(hits, "%")}</td>` +
        `${member("PB", index + 1, `Theirs${index + 1}`, ' class="lb"')}<td>${cell(THEIRS[index], "")}</td></tr>`,
    )
    .join("");
  return `<a href="warinspect.php?n=42&amp;showflags">flags</a>
    <b>Prep. Day Start: </b>2026-01-01 11:00:00<br>
    <b>Battle Day Start: </b>2026-01-02 10:00:00<br>
    <b>War Ends: </b>2026-01-03 10:00:00<br><br>
    <b>Status: </b>${options.status ?? "War Ended"}<br>
    <b>Last Updated: </b>${options.updated ?? "2026-01-03 12:00:00"}<br>
    <table><tbody><tr><td>&nbsp;</td><td colspan="2" style="width:48%"><b>Clan A</b></td></tr>
    <tr><td style="width:2%">&nbsp;</td>
    <td colspan="2">
      Alpha (<a href="https://cc.test/clan.php?tag=AAA">#AAA</a>) lvl. 5<br>
      5 people,
      ${options.header ?? "8★\n52%\n5 Attacks"}
    </td>
    <td class="lb">&nbsp;</td>
    <td colspan="2">
      Bravo (<a href="https://cc.test/clan.php?tag=BBB">#BBB</a>) lvl. 5<br>
      5 people,
      2★
      16%
      1 Attacks
    </td></tr>
    <tr></tr>${rows}  </tbody></table>`;
}

function rawWar(overrides: Record<string, unknown> = {}) {
  return {
    chocolateClashWarId: 42,
    pageFile: "42.html",
    clanTag: "#AAA",
    opponentTag: "#BBB",
    syncNumber: 10,
    matchType: "FWA",
    expectedOutcome: "WIN",
    warLog: {
      endTime: "20260103T100001.000Z",
      teamSize: 5,
      result: "win",
      clan: { stars: 8, destructionPercentage: 52, attacks: 5 },
      opponent: { tag: "#BBB", stars: 2, destructionPercentage: 16 },
    },
    ...overrides,
  };
}

const input = (war = rawWar(), html = page()) =>
  parseImportInput({ guildId: GUILD, wars: [war] }, () => html);

type Row = Record<string, any>;

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, wanted]) => {
    const value = row[key];
    if (wanted && typeof wanted === "object" && !(wanted instanceof Date)) {
      if ("gte" in wanted) return value >= wanted.gte && value <= wanted.lte;
      if ("not" in wanted) return value !== wanted.not;
      return matches(row, wanted); // compound unique key
    }
    return wanted instanceof Date ? value?.getTime() === wanted.getTime() : value === wanted;
  });
}

function fakeDb() {
  const tables: Record<string, Row[]> = {
    clanWarHistory: [],
    clanWarParticipation: [],
    warLookup: [],
    warAttacks: [],
    currentWar: [{ clanTag: "#AAA", guildId: GUILD, startTime: null }],
    syncCycle: [{ guildId: GUILD, syncNumber: 10, syncTime: new Date("2026-01-01T09:00:00.000Z") }],
    clanPointsSync: [
      {
        guildId: GUILD,
        clanTag: "#AAA",
        warStartTime: RECORD_START,
        opponentTag: "#BBB",
        syncNum: 10,
        confirmedByClanMail: true,
        lastKnownMatchType: "FWA",
        lastKnownOutcome: "WIN",
      },
    ],
    warMailLifecycle: [],
    warPlanComplianceEvaluation: [],
  };
  let nextWarId = 900;
  const db: any = { tables };
  for (const name of Object.keys(tables)) {
    const find = async (args: any = {}) => tables[name].filter((row) => matches(row, args.where));
    const create = async ({ data }: any) => {
      const row = name === "clanWarHistory" ? { warId: nextWarId++, ...data } : { ...data };
      tables[name].push(structuredClone(row));
      return row;
    };
    db[name] = {
      findMany: find,
      findFirst: async (args: any) => (await find(args))[0] ?? null,
      findUnique: async (args: any) => (await find(args))[0] ?? null,
      count: async (args: any) => (await find(args)).length,
      create: vi.fn(create),
      createMany: async ({ data }: any) => {
        for (const item of data) await create({ data: item });
      },
    };
  }
  db.$transaction = async (run: any) => {
    const before = structuredClone(tables);
    try {
      return await run(db);
    } catch (error) {
      Object.assign(tables, before);
      throw error;
    }
  };
  return db;
}

const service = (db: any) => new HistoricalWarImportService(db, NOW);

/** Plan, then apply with the reviewed fingerprint. */
async function planAndApply(db: any, war = rawWar(), html = page()) {
  const [plan] = await service(db).run(input(war, html), { apply: false });
  const approved = { ...war, planFingerprint: plan.planFingerprint };
  const [applied] = await service(db).run(input(approved as any, html), { apply: true });
  return { plan, applied, approved };
}

describe("ChocolateClash war page", () => {
  it("reads both rosters and every observed attack", () => {
    const parsed = parseChocolateClashWarPage(page());

    expect(parsed.battleStartTime.toISOString()).toBe("2026-01-02T10:00:00.000Z");
    expect(parsed.sides.map((side) => side.members.length)).toEqual([5, 5]);
    expect(parsed.sides[0].members[0]).toMatchObject({ tag: "#PA1", name: "A & (B)" });
    expect(parsed.sides[0].members[3].attacks).toEqual([]);
    // The opponent column prints percentages without a percent sign.
    expect(parsed.sides[1].members[0].attacks).toEqual([
      { attackNumber: 1, defenderPosition: 1, stars: 2, destruction: 80 },
    ]);
  });

  it("keeps a player whose name was saved as markup, with the name unknown", () => {
    const html = page().replace(
      /<td>Ours3 \((<a [^>]*>#PA3<\/a>)\)<\/td>/,
      "<td><zz> ($1)</zz></td>",
    );
    expect(html).toContain("</zz>");

    const player = parseChocolateClashWarPage(html).sides[0].members[2];

    expect(player).toMatchObject({ tag: "#PA3", name: "" });
    expect(player.attacks).toHaveLength(1);
  });

  it.each([
    ["a truncated member row", page().replace("No attacks</td></tr>", "</td></tr>")],
    ["unrecognised attack text", page().replace("Hit #3", "Raid #3")],
    ["a target outside the roster", page().replace("Hit #3", "Hit #9")],
    ["a missing table", page().replace("<tr></tr>", "")],
  ])("rejects %s", (_name, html) => {
    expect(() => parseChocolateClashWarPage(html)).toThrow("war_page_unreadable");
  });

  it("requires the named page to be the listed war and a bare file name", () => {
    expect(() => input(rawWar({ chocolateClashWarId: 43 }))).toThrow("another chocolateClashWarId");
    expect(() => input(rawWar({ pageFile: "../42.html" }))).toThrow("pageFile");
  });

  it("keeps apply opt-in and requires the page directory", () => {
    expect(parseImportHistoricalWarsArgs(["--pages", "dir"])).toEqual({
      apply: false,
      pages: "dir",
    });
    expect(() => parseImportHistoricalWarsArgs(["--apply"])).toThrow("--pages");
    expect(() => parseImportHistoricalWarsArgs(["--pages", "dir", "--force"])).toThrow("--force");
  });
});

describe("HistoricalWarImportService", () => {
  it("plans without writing and takes the war start from the guild's record", async () => {
    const db = fakeDb();

    const [result] = await service(db).run(input(), { apply: false });

    expect(result).toMatchObject({
      status: "ready",
      warStartTime: RECORD_START.toISOString(),
      review: { participants: 5, attacks: 5, creditedTrueStars: 5 },
    });
    expect(db.tables.clanWarHistory).toEqual([]);
    expect(db.tables.clanWarParticipation).toEqual([]);
  });

  it("refuses to apply without the reviewed fingerprint", async () => {
    const db = fakeDb();

    const [result] = await service(db).run(input(), { apply: true });

    expect(result.reasons).toEqual(["approved_plan_fingerprint_required"]);
    expect(db.tables.clanWarHistory).toEqual([]);
  });

  it("inserts the observed war and leaves unknown information empty", async () => {
    const db = fakeDb();

    const { applied, approved } = await planAndApply(db);

    expect(applied.status).toBe("imported");
    expect(db.tables.clanWarHistory[0]).toMatchObject({
      warStartTime: RECORD_START,
      clanStars: 8,
      actualOutcome: "WIN",
      pointsAfterWar: null,
    });
    const rows = db.tables.clanWarParticipation;
    expect(rows.map((row: Row) => [row.attacksUsed, row.starsEarned, row.trueStars])).toEqual([
      [2, 5, 2],
      [1, 3, 1],
      [1, 2, 2],
      [0, 0, 0],
      [1, 1, 0],
    ]);
    for (const row of rows) {
      expect(row).toMatchObject({
        firstAttackAt: null,
        attackDelayMinutes: null,
        attackWindowMissed: null,
      });
    }
    const payload = db.tables.warLookup[0].payload;
    expect(payload.attacks).toHaveLength(5);
    expect(payload.opponentAttacks).toHaveLength(1);
    expect(payload.opponent.members).toHaveLength(5);
    expect(
      payload.attacks.every((a: Row) => a.order === null && a.attackSeenAt === null),
    ).toBe(true);
    expect(db.tables.warPlanComplianceEvaluation).toMatchObject([{ status: "SKIPPED" }]);

    const [again] = await service(db).run(input(approved as any), { apply: true });
    expect(again.status).toBe("already_imported");
    expect(db.tables.clanWarHistory).toHaveLength(1);
  });

  it("creates no compliance evaluation for a non-FWA war", async () => {
    const db = fakeDb();
    db.tables.clanPointsSync[0].confirmedByClanMail = false;

    const { applied } = await planAndApply(
      db,
      rawWar({ matchType: "BL", expectedOutcome: null }) as any,
    );

    expect(applied.status).toBe("imported");
    expect(db.tables.warPlanComplianceEvaluation).toEqual([]);
  });

  it("totals destruction from each base's best attack, not its highest percentage", async () => {
    // Base 3 already has 2 stars at 60%; a 1 star 90% attack must not count.
    const ours = OURS.map((hits, index): Hit[] => (index === 3 ? [[3, 1, 90]] : hits));
    const war = rawWar();
    const warLog = { ...war.warLog, clan: { ...war.warLog.clan, attacks: 6 } };

    const [result] = await service(fakeDb()).run(
      input({ ...war, warLog }, page({ ours, header: "8★\n52%\n6 Attacks" })),
      { apply: false },
    );

    expect(result.reasons).toEqual([]);
    expect(result.status).toBe("ready");
  });

  it("accepts an approved Battle Day snapshot only when updated after the war", async () => {
    const approve = rawWar({ acceptBattleDaySnapshot: true });
    // The war log ends one second after the page says: 10:00:01.
    const after = page({ status: "Battle Day", updated: "2026-01-03 10:00:24" });
    const atEnd = page({ status: "Battle Day", updated: "2026-01-03 10:00:01" });
    const plan = async (war: any, html: string) =>
      (await service(fakeDb()).run(input(war, html), { apply: false }))[0];

    expect((await plan(approve, after)).status).toBe("ready");
    expect((await plan(rawWar(), after)).reasons).toEqual(["page_war_not_ended"]);
    expect((await plan(approve, atEnd)).reasons).toEqual(["page_war_not_ended"]);
    expect(
      (await plan(approve, page({ status: "Preparation Day" }))).reasons,
    ).toEqual(["page_war_not_ended"]);

    // The snapshot approval never covers totals that differ from the war log.
    const warLog = { ...approve.warLog, clan: { ...approve.warLog.clan, attacks: 6 } };
    expect((await plan({ ...approve, warLog }, after)).reasons).toEqual([
      "attack_history_differs_from_war_log",
    ]);
    expect(
      (await plan({ ...approve, warLog, acceptedMissingAttacks: 1 }, after)).reasons,
    ).toEqual(["page_war_not_ended"]);
    expect(() => input(rawWar({ acceptBattleDaySnapshot: "yes" }), after)).toThrow(
      "acceptBattleDaySnapshot",
    );
  });

  it("accepts one approved missing attack and nothing else", async () => {
    const war = rawWar();
    const warLog = { ...war.warLog, clan: { ...war.warLog.clan, attacks: 6 } };

    const [refused] = await service(fakeDb()).run(input({ ...war, warLog }), { apply: false });
    const [accepted] = await service(fakeDb()).run(
      input({ ...war, warLog, acceptedMissingAttacks: 1 } as any),
      { apply: false },
    );
    // Approval for a missing attack does not excuse a complete page.
    const [unused] = await service(fakeDb()).run(
      input(rawWar({ acceptedMissingAttacks: 1 }) as any),
      { apply: false },
    );

    expect(refused.reasons).toEqual(["attack_history_differs_from_war_log"]);
    expect(accepted.status).toBe("ready");
    expect(unused.reasons).toEqual(["attack_history_differs_from_war_log"]);
  });

  it.each([
    [
      "stars differ from the war log",
      rawWar({ warLog: { ...rawWar().warLog, clan: { stars: 9, destructionPercentage: 52, attacks: 5 } } }),
      page(),
      "stars_differ_from_war_log",
    ],
    [
      "the opponent totals differ",
      rawWar({
        warLog: {
          ...rawWar().warLog,
          opponent: { tag: "#BBB", stars: 3, destructionPercentage: 16 },
        },
      }),
      page(),
      "opponent_totals_differ_from_war_log",
    ],
    [
      "the page header disagrees with its rows",
      rawWar(),
      page({ header: "8★\n52%\n6 Attacks" }),
      "page_totals_inconsistent",
    ],
  ])("blocks when %s", async (_name, war, html, reason) => {
    const [result] = await service(fakeDb()).run(input(war, html), { apply: false });

    expect(result.status).toBe("blocked");
    expect(result.reasons).toContain(reason);
  });

  it.each<[string, (tables: Record<string, Row[]>) => void, string]>([
    [
      "another guild tracks the clan",
      (t) => t.currentWar.push({ clanTag: "#AAA", guildId: "other", startTime: null }),
      "guild_does_not_solely_track_clan",
    ],
    ["no guild record names the war", (t) => t.clanPointsSync.splice(0), "no_guild_owned_war_record"],
    [
      "records disagree on the start",
      (t) =>
        t.warMailLifecycle.push({
          guildId: GUILD,
          clanTag: "#AAA",
          warStartTime: new Date("2026-01-02T10:00:00.000Z"),
          opponentTag: "#BBB",
        }),
      "war_records_disagree_on_start",
    ],
    [
      "another history row holds the war",
      (t) =>
        t.clanWarHistory.push({
          warId: 1,
          clanTag: "#AAA",
          warStartTime: new Date("2026-01-02T10:00:00.000Z"),
          opponentTag: "#BBB",
          matchType: "FWA",
        }),
      "another_history_row_holds_this_war",
    ],
    [
      "a stored history differs",
      (t) =>
        t.clanWarHistory.push({
          warId: 1,
          clanTag: "#AAA",
          warStartTime: RECORD_START,
          opponentTag: "#BBB",
          matchType: "FWA",
        }),
      "existing_history_differs",
    ],
    [
      "staged attacks still exist",
      (t) => t.warAttacks.push({ clanTag: "#AAA", warStartTime: RECORD_START }),
      "staged_rows_present_use_recovery",
    ],
    [
      "participation exists without history",
      (t) => t.clanWarParticipation.push({ clanTag: "#AAA", warStartTime: RECORD_START }),
      "archive_rows_without_history",
    ],
    ["the sync cycle is unknown", (t) => t.syncCycle.splice(0), "sync_cycle_missing"],
    [
      "the sync already has a war",
      (t) =>
        t.clanWarHistory.push({
          warId: 1,
          clanTag: "#AAA",
          syncNumber: 10,
          matchType: "FWA",
          warStartTime: new Date("2025-12-01T00:00:00.000Z"),
        }),
      "other_history_in_same_sync",
    ],
    [
      "the live war row is still on it",
      (t) => (t.currentWar[0].startTime = RECORD_START),
      "current_war_still_on_this_war",
    ],
  ])("blocks when %s", async (_name, change, reason) => {
    const db = fakeDb();
    change(db.tables);

    const [result] = await service(db).run(input(), { apply: false });

    expect(result.status).toBe("blocked");
    expect(result.reasons).toContain(reason);
  });

  it("ignores a SKIP row recorded at an earlier time", async () => {
    const db = fakeDb();
    db.tables.clanWarHistory.push({
      warId: 1,
      clanTag: "#AAA",
      syncNumber: 10,
      matchType: "SKIP",
      warStartTime: new Date("2026-01-02T09:30:00.000Z"),
    });

    const [result] = await service(db).run(input(), { apply: false });

    expect(result.status).toBe("ready");
  });

  it("rolls a failed war back and stops before the next one", async () => {
    const db = fakeDb();
    const [plan] = await service(db).run(input(), { apply: false });
    const approved = input({ ...rawWar(), planFingerprint: plan.planFingerprint } as any);
    db.warLookup.create.mockRejectedValueOnce(new Error("write failed"));

    const results = await service(db).run(
      { ...approved, wars: [approved.wars[0], approved.wars[0]] },
      { apply: true },
    );

    expect(results.map((result) => result.status)).toEqual(["failed", "not_attempted"]);
    expect(results[0].reasons).toEqual(["write failed", "no_history_row_written"]);
    expect(db.tables.clanWarHistory).toEqual([]);
    expect(db.tables.warPlanComplianceEvaluation).toEqual([]);
  });
});

describe("reading an imported war", () => {
  const archive = buildImportedArchive(
    GUILD,
    { ...input().wars[0], warStartTime: RECORD_START },
    900,
  );
  const stored = JSON.parse(JSON.stringify(archive.lookup.payload));

  beforeEach(() => {
    prismaMock.clanWarHistory.findFirst.mockResolvedValue({ warId: 900, ...archive.history });
    prismaMock.clanWarHistory.findUnique.mockResolvedValue({ warId: 900, ...archive.history });
    prismaMock.warLookup.findUnique.mockResolvedValue({ ...archive.lookup, payload: stored });
    prismaMock.clanWarParticipation.findMany.mockResolvedValue(archive.participation);
  });

  it("reports insufficient data instead of inventing violations", async () => {
    const evaluation = await new WarComplianceService().evaluateComplianceForCommand({
      guildId: GUILD,
      clanTag: "#AAA",
      scope: "war_id",
      warId: 900,
    });

    expect(evaluation).toMatchObject({
      status: "insufficient_data",
      participantsCount: 5,
      attacksCount: 0,
      report: null,
    });
  });

  it("counts as a complete archive", async () => {
    const complete = await WarEventHistoryService.prototype.isWarEndArchiveComplete.call(
      {} as WarEventHistoryService,
      {
        guildId: GUILD,
        clanTag: "#AAA",
        opponentTag: "#BBB",
        warStartTime: RECORD_START,
        warId: 900,
        expectedTeamSize: 5,
      },
    );

    expect(complete).toBe(true);
  });
});
