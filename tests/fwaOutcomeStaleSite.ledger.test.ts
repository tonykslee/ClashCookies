import { describe, expect, it, vi } from "vitest";
import {
  PointsEstimateResolverService,
  resolveSafeFwaPointsProjection,
  type PointsEstimateReadDb,
} from "../src/services/PointsEstimateResolverService";
import { FwaPointsBaselineService } from "../src/services/FwaPointsBaselineService";

const HOUR = 60 * 60 * 1000;
const activeStart = new Date("2026-09-16T12:00:00.000Z");
/** Start of the war `syncsAgo` syncs before the active one (one sync every 48h). */
const startOf = (syncsAgo: number) => new Date(activeStart.getTime() - syncsAgo * 48 * HOUR);
const ACTIVE_SYNC = 608;

/** One war-log row as FWAStats stores it, from `clanTag`'s own point of view. */
function war(clanTag: string, syncsAgo: number, overrides: Record<string, unknown> = {}) {
  const result = String(overrides.result ?? "win");
  return {
    clanTag,
    opponentTag: `#RVL${syncsAgo}`,
    endTime: new Date(startOf(syncsAgo).getTime() + 24 * HOUR),
    result,
    teamSize: 50,
    clanStars: result === "lose" ? 90 : 101,
    opponentStars: result === "win" ? 90 : 101,
    clanDestructionPercentage: 75,
    opponentDestructionPercentage: 75,
    opponentInfo: "FWA",
    ...overrides,
  };
}

/** A points page seen during the war `syncsAgo` syncs ago, before it ended. */
function baseline(clanTag: string, syncsAgo: number, balance: number, overrides: Record<string, unknown> = {}) {
  return {
    clanTag,
    opponentTag: `#RVL${syncsAgo}`,
    syncNumber: ACTIVE_SYNC - syncsAgo,
    balance,
    observedAt: new Date(startOf(syncsAgo).getTime() + HOUR),
    ...overrides,
  };
}

function db(input: { baselines?: unknown[]; wars?: unknown[]; points?: unknown[]; histories?: unknown[] }) {
  const byTag = (rows: any[]) => vi.fn(async (args: any) => rows.filter((row) => row.clanTag === args.where.clanTag));
  return {
    clanPointsSync: {
      findMany: vi.fn(async (args: any) => {
        const rows = (input.points ?? []) as any[];
        const where: any[] = args.where.OR ?? [args.where];
        return rows.filter((row) => where.some((clause) =>
          (clause.clanTag === undefined || clause.clanTag === row.clanTag) &&
          (clause.opponentTag === undefined || clause.opponentTag === row.opponentTag)));
      }),
    },
    clanWarHistory: { findMany: byTag((input.histories ?? []) as any[]) },
    fwaClanPointsBaseline: { findMany: byTag((input.baselines ?? []) as any[]) },
    fwaClanWarLogCurrent: { findMany: byTag((input.wars ?? []) as any[]) },
  } as unknown as PointsEstimateReadDb;
}

const resolve = (database: PointsEstimateReadDb, clanTag = "#EXT") =>
  new PointsEstimateResolverService(database).resolveForClan({
    guildId: "guild-1",
    clanTag,
    activeWar: { warStartTime: activeStart, opponentTag: "#CLAN", syncNumber: ACTIVE_SYNC, matchType: "FWA" },
  });

/** Baseline two syncs ago at 10 points, then the given war one sync ago (after an FWA win: -1). */
const chain = (lastWar: Record<string, unknown>) =>
  db({ baselines: [baseline("#EXT", 2, 10)], wars: [war("#EXT", 2), war("#EXT", 1, lastWar)] });

describe("stale points site: war-log reconstruction", () => {
  it("#608: infers an outcome for an external opponent from its baseline and war log", async () => {
    const database = db({
      baselines: [baseline("#CLAN", 1, 8, { opponentTag: "#RVL1" }), baseline("#EXT", 2, 10)],
      wars: [war("#CLAN", 1, { result: "lose" }), war("#EXT", 2), war("#EXT", 1)],
    });
    await expect(resolveSafeFwaPointsProjection({
      resolver: new PointsEstimateResolverService(database),
      guildId: "guild-1",
      clanTag: "#CLAN",
      opponentTag: "#EXT",
      activeWar: { warStartTime: activeStart, opponentTag: "#EXT", syncNumber: ACTIVE_SYNC, matchType: "FWA" },
    })).resolves.toEqual({ clanBalance: 9, opponentBalance: 8, syncNumber: ACTIVE_SYNC, estimated: true });
  });

  it.each([
    ["FWA win", { result: "win" }, 8],
    ["FWA loss", { result: "lose" }, 10],
    ["blacklist win below 60%", { opponentInfo: "Blacklisted", clanDestructionPercentage: 40 }, 12],
    ["blacklist non-win at exactly 60%", { opponentInfo: "Blacklisted", result: "lose", clanDestructionPercentage: 60 }, 11],
    ["blacklist perfect war by destruction", { opponentInfo: "Blacklisted", result: "tie", clanStars: 150, opponentStars: 150, clanDestructionPercentage: 100, opponentDestructionPercentage: 100 }, 12],
    ["blacklist perfect war by stars", { opponentInfo: "Blacklisted", result: "tie", clanStars: 150, opponentStars: 150, clanDestructionPercentage: null, opponentDestructionPercentage: null }, 12],
  ])("applies the %s delta once", async (_name, lastWar, balance) => {
    // The baseline war itself (FWA win) is applied first: 10 -> 9.
    await expect(resolve(chain(lastWar))).resolves.toMatchObject({
      balance, projectionSafe: true, isEstimate: true, source: "war_log_reconstruction",
    });
  });

  it.each([
    ["blacklist non-win below 60%", { opponentInfo: "Blacklisted", result: "lose", clanDestructionPercentage: 59.99 }],
    ["opponent of unknown type", { opponentInfo: "Unknown" }],
    ["result contradicting the stars", { result: "win", clanStars: 80, opponentStars: 90 }],
    ["missing result", { result: null }],
  ])("stays unresolved for a %s", async (_name, lastWar) => {
    await expect(resolve(chain(lastWar))).resolves.toMatchObject({ balance: null, projectionSafe: false });
  });

  it("does not use a war log read only for the owner console", async () => {
    const database = chain({ result: "win" });
    database.linkedClanHealth = { findMany: async () => [{ clanTag: "#EXT" }] };
    await expect(resolve(database)).resolves.toMatchObject({ balance: null, projectionSafe: false });
  });

  it("stays unresolved without a baseline", async () => {
    await expect(resolve(db({ wars: [war("#EXT", 2), war("#EXT", 1)] }))).resolves.toMatchObject({
      balance: null, projectionSafe: false,
    });
  });

  it("does not cross a missing war", async () => {
    const database = db({ baselines: [baseline("#EXT", 3, 10)], wars: [war("#EXT", 3), war("#EXT", 1)] });
    await expect(resolve(database)).resolves.toMatchObject({ projectionSafe: false });
  });

  it("does not trust a page seen after its matchup had ended", async () => {
    const database = db({
      baselines: [baseline("#EXT", 2, 10, { observedAt: new Date(startOf(2).getTime() + 30 * HOUR) })],
      wars: [war("#EXT", 2), war("#EXT", 1)],
    });
    await expect(resolve(database)).resolves.toMatchObject({ projectionSafe: false });
  });

  it("uses a current-matchup baseline without applying any war", async () => {
    const database = db({ baselines: [baseline("#EXT", 0, 7, { opponentTag: "#CLAN" })] });
    await expect(resolve(database)).resolves.toMatchObject({ balance: 7, projectionSafe: true, appliedWarIds: [] });
  });

  it("counts duplicate observations of one war once", async () => {
    const database = db({
      baselines: [baseline("#EXT", 2, 10), baseline("#EXT", 2, 10, { observedAt: new Date(startOf(2).getTime() + 2 * HOUR) })],
      wars: [war("#EXT", 2), war("#EXT", 1), war("#EXT", 1, { endTime: new Date(startOf(1).getTime() + 24 * HOUR + 60_000) })],
    });
    await expect(resolve(database)).resolves.toMatchObject({ balance: 8, projectionSafe: true });
  });

  it("stays unresolved when two pre-war observations disagree", async () => {
    const database = db({
      baselines: [baseline("#EXT", 1, 10), baseline("#EXT", 1, 12)],
      wars: [war("#EXT", 1)],
    });
    await expect(resolve(database)).resolves.toMatchObject({ projectionSafe: false });
  });

  it("anchors on stored points-sync evidence from an earlier meeting", async () => {
    const database = db({
      points: [{
        clanTag: "#CLAN", opponentTag: "#EXT", warId: "1", warStartTime: startOf(1), syncNum: ACTIVE_SYNC - 1,
        clanPoints: 5, opponentPoints: 10, needsValidation: true, lastKnownPoints: 5, lastKnownSyncNumber: ACTIVE_SYNC - 1,
        syncFetchedAt: new Date(startOf(1).getTime() + HOUR), lastSuccessfulPointsApiFetchAt: new Date(startOf(1).getTime() + HOUR),
        isFwa: true, outcome: null, lastKnownMatchType: "FWA", lastKnownOutcome: null,
      }],
      wars: [war("#EXT", 1, { opponentTag: "#CLAN", result: "lose" })],
    });
    await expect(resolve(database)).resolves.toMatchObject({ balance: 11, projectionSafe: true });
  });
});

describe("war-log rows dated to the day, as FWAStats publishes them", () => {
  /** Real shape: the war starts 05:45Z and its row says it ended at 00:00Z the next day. */
  const active = new Date("2026-12-25T06:10:00.000Z");
  const previous = new Date("2026-12-23T05:45:00.000Z");
  const older = new Date("2026-12-21T06:20:00.000Z");
  const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
  const dated = (syncsAgo: 1 | 2, overrides: Record<string, unknown> = {}) =>
    war("#EXT", syncsAgo, { endTime: day(syncsAgo === 1 ? "2026-12-24" : "2026-12-22"), ...overrides });
  const page = (syncsAgo: 1 | 2, balance: number, observedAt: Date) =>
    baseline("#EXT", syncsAgo, balance, { observedAt });
  const resolveDated = (database: PointsEstimateReadDb) =>
    new PointsEstimateResolverService(database).resolveForClan({
      guildId: "guild-1",
      clanTag: "#EXT",
      activeWar: { warStartTime: active, opponentTag: "#CLAN", syncNumber: ACTIVE_SYNC, matchType: "FWA" },
    });
  const duringOlder = new Date(older.getTime() + HOUR);
  const meeting = (warStartTime: Date) => ({
    clanTag: "#CLAN", opponentTag: "#EXT", warId: "1", warStartTime, syncNum: ACTIVE_SYNC - 1,
    clanPoints: 5, opponentPoints: 10, needsValidation: true, lastKnownPoints: 5, lastKnownSyncNumber: ACTIVE_SYNC - 1,
    syncFetchedAt: new Date(warStartTime.getTime() + HOUR),
    lastSuccessfulPointsApiFetchAt: new Date(warStartTime.getTime() + HOUR),
    isFwa: true, outcome: null, lastKnownMatchType: "FWA", lastKnownOutcome: null,
  });

  it("reconstructs through dated rows from a points page", async () => {
    const database = db({ baselines: [page(2, 10, duringOlder)], wars: [dated(2), dated(1)] });
    await expect(resolveDated(database)).resolves.toMatchObject({ balance: 8, projectionSafe: true });
  });

  it("matches an exact points-sync war start to its dated row", async () => {
    const database = db({ points: [meeting(previous)], wars: [dated(1, { opponentTag: "#CLAN", result: "lose" })] });
    await expect(resolveDated(database)).resolves.toMatchObject({ balance: 11, projectionSafe: true });
  });

  it("applies this clan's own history to a dated row", async () => {
    const database = db({
      baselines: [page(1, 10, new Date(previous.getTime() + HOUR))],
      wars: [dated(1)],
      histories: [{ clanTag: "#EXT", opponentTag: "#RVL1", warStartTime: previous, matchType: "MM" }],
    });
    await expect(resolveDated(database)).resolves.toMatchObject({ balance: 10, projectionSafe: true });
  });

  it("does not trust a page read when the dated war may already have ended", async () => {
    const database = db({
      baselines: [page(1, 10, new Date("2026-12-23T18:00:00.000Z"))],
      wars: [dated(1)],
    });
    await expect(resolveDated(database)).resolves.toMatchObject({ projectionSafe: false });
  });

  it("refuses an exact war start on a different day from the dated row", async () => {
    const database = db({
      points: [meeting(new Date("2026-12-22T05:45:00.000Z"))],
      wars: [dated(1, { opponentTag: "#CLAN", result: "lose" })],
    });
    await expect(resolveDated(database)).resolves.toMatchObject({ projectionSafe: false });
  });

  it("refuses two different wars dated the same day", async () => {
    const database = db({
      baselines: [page(2, 10, duringOlder)],
      wars: [dated(2), dated(1), dated(1, { opponentTag: "#OTHER" })],
    });
    await expect(resolveDated(database)).resolves.toMatchObject({ projectionSafe: false });
  });

  it("does not cross a missing dated war", async () => {
    const database = db({ baselines: [page(2, 10, duringOlder)], wars: [dated(2)] });
    await expect(resolveDated(database)).resolves.toMatchObject({ projectionSafe: false });
  });
});

describe("points page baseline retention", () => {
  const page = {
    clanTag: "#EXT",
    balance: 12,
    header: { syncNumber: 607, primaryTag: "CLAN", opponentTag: "EXT" },
    observedAtMs: activeStart.getTime(),
  };
  const record = async (input: Partial<typeof page>, active = true) => {
    const createMany = vi.fn().mockResolvedValue({ count: 1 });
    await new FwaPointsBaselineService({ fwaClanPointsBaseline: { createMany } }, () => active)
      .recordFromPointsPage({ ...page, ...input });
    return createMany;
  };

  it("keeps a balance for either side of the page's matchup, first sighting only", async () => {
    const createMany = await record({});
    expect(createMany).toHaveBeenCalledWith({
      data: [{ clanTag: "#EXT", opponentTag: "#CLAN", syncNumber: 607, balance: 12, observedAt: activeStart }],
      skipDuplicates: true,
    });
  });

  it.each([
    ["a matchup that does not name the clan", { header: { syncNumber: 607, primaryTag: "CLAN", opponentTag: "RVL" } }],
    ["a page without a balance", { balance: null as unknown as number }],
    ["a page without a sync", { header: { syncNumber: null as unknown as number, primaryTag: "CLAN", opponentTag: "EXT" } }],
  ])("keeps nothing for %s", async (_name, input) => {
    expect(await record(input)).not.toHaveBeenCalled();
  });

  it("does not write from a mirror runtime", async () => {
    expect(await record({}, false)).not.toHaveBeenCalled();
  });
});

describe("later confirmation", () => {
  it("replaces an inferred balance with the validated same-war balance", async () => {
    const database = db({
      baselines: [baseline("#EXT", 2, 10)],
      wars: [war("#EXT", 2), war("#EXT", 1)],
      points: [{
        clanTag: "#EXT", opponentTag: "#CLAN", warId: null, warStartTime: activeStart, syncNum: ACTIVE_SYNC,
        clanPoints: 6, opponentPoints: 9, needsValidation: false, lastKnownPoints: 6, lastKnownSyncNumber: ACTIVE_SYNC,
        syncFetchedAt: activeStart, lastSuccessfulPointsApiFetchAt: activeStart,
      }],
    });
    await expect(resolve(database)).resolves.toMatchObject({
      balance: 6, isEstimate: false, isValidatedCurrentMatchupEvidence: true, source: "validated_same_war",
    });
  });
});
