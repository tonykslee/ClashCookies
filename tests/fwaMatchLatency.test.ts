import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import axios from "axios";
import {
  ASSUMED_LATENCY_MS,
  busyMs,
  calls,
  clanTag,
  createCocServiceStub,
  createPrismaStub,
  discordClientStub,
  io,
  maxInFlight,
  opponentTag,
  pointsPage,
  state,
  type WorkloadState,
} from "./helpers/fwaMatchLatencyWorkload";

const prismaHolder = vi.hoisted(() => ({ current: null as any }));
vi.mock("../src/prisma", () => ({
  get prisma() {
    return new Proxy(
      {},
      {
        get: (_target, key: string) =>
          key === "then"
            ? undefined
            : new Proxy(function () {}, {
                get: (_fn, method: string) => (args: unknown) =>
                  prismaHolder.current[key][method](args),
                apply: (_fn, _self, args) => prismaHolder.current[key](...args),
              }),
      },
    );
  },
  hasInitializedPrismaClient: () => false,
}));

import {
  buildTrackedMatchOverviewForTest,
  clearPointsSnapshotCachesForTest,
  getClanPointsCachedForTest,
} from "../src/commands/Fwa";
import { CoCRequestQueueService } from "../src/services/CoCRequestQueueService";
import { GoogleSheetsService } from "../src/services/GoogleSheetsService";
import { TelemetryIngestService } from "../src/services/telemetry/ingest";

const SCENARIOS: Record<string, Omit<WorkloadState, "clans">> = {
  inWarUnconfirmed: { war: "inWar", storedSyncRows: false, storedMatchType: null },
  inWarConfirmed: { war: "inWar", storedSyncRows: true, storedMatchType: "FWA" },
  notInWar: { war: "notInWar", storedSyncRows: false, storedMatchType: null },
};

async function settle<T>(pending: Promise<T>): Promise<T> {
  let done = false;
  void pending.then(
    () => (done = true),
    () => (done = true),
  );
  for (let i = 0; i < 20_000 && !done; i += 1) await vi.advanceTimersByTimeAsync(1);
  return pending;
}

async function render(cocService: ReturnType<typeof createCocServiceStub>) {
  calls.length = 0;
  const startedAt = Date.now();
  const overview = await settle(
    buildTrackedMatchOverviewForTest(
      cocService as any,
      101,
      "g1",
      new Map(),
      discordClientStub as any,
    ),
  );
  const count = (kind: string) => calls.filter((c) => c.kind === kind).length;
  return {
    overview,
    wallMs: Date.now() - startedAt,
    pointsKeys: calls.filter((c) => c.kind === "points").map((c) => c.key),
    pointsMaxInFlight: maxInFlight("points"),
    pointsBusyMs: busyMs("points"),
    coc: count("coc"),
    db: count("db"),
    discord: count("discord"),
    sheet: count("sheet"),
  };
}

async function measure(scenario: keyof typeof SCENARIOS, clans: number) {
  Object.assign(state, SCENARIOS[scenario], { clans });
  clearPointsSnapshotCachesForTest();
  const queue = new CoCRequestQueueService();
  const coc = createCocServiceStub((task) => queue.enqueue(task));
  const cold = await render(coc);
  const warm = await render(coc);
  return { cold, warm };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-04-02T00:00:00.000Z"));
  prismaHolder.current = createPrismaStub();
  for (const name of ["log", "info", "debug", "warn", "error"] as const) {
    vi.spyOn(console, name).mockImplementation(() => {});
  }
  vi.spyOn(axios, "get").mockImplementation((async (url: string) =>
    io("points", url, pointsPage(url), ASSUMED_LATENCY_MS.points)) as any);
  vi.spyOn(GoogleSheetsService.prototype, "readLinkedValues").mockImplementation(() =>
    io("sheet", "actual", [], ASSUMED_LATENCY_MS.sheet),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("/fwa match latency benchmark (stubbed dependencies)", () => {
  it("reports cold and warm, alliance and single clan", async () => {
    const report: Record<string, unknown>[] = [];
    for (const clans of [8, 1]) {
      for (const scenario of Object.keys(SCENARIOS)) {
        const result = await measure(scenario, clans);
        for (const [cache, run] of Object.entries(result)) {
          report.push({
            scenario: `${clans === 1 ? "single" : "alliance8"} ${scenario} ${cache}`,
            wallMs: run.wallMs,
            pointsRequests: run.pointsKeys.length,
            pointsMaxInFlight: run.pointsMaxInFlight,
            pointsBusyMs: run.pointsBusyMs,
            coc: run.coc,
            db: run.db,
            discord: run.discord,
            sheet: run.sheet,
          });
        }
      }
    }
    if (process.env.FWA_MATCH_LATENCY_REPORT) {
      process.stdout.write(`${report.map((row) => JSON.stringify(row)).join("\n")}\n`);
    }
    expect(report).toHaveLength(12);
  });
});

/** Cold points URLs each scenario requested when the lookups were serial. */
const expectedPointsTags = (clans: number, opponents: boolean) =>
  Array.from({ length: clans }, (_, i) =>
    opponents ? [clanTag(i), opponentTag(i)] : [clanTag(i)],
  )
    .flat()
    .sort();

const requestedTags = (keys: string[]) =>
  keys.map((url) => decodeURIComponent(url).split("tag=")[1].replace("#", "")).sort();

const rowNames = (overview: { embed: { data: { fields?: { name: string }[] } } }) =>
  (overview.embed.data.fields ?? []).map((field) => field.name.match(/Clan [A-M]/)?.[0]);

const EIGHT_CLANS = [..."ABCDEFGH"].map((letter) => `Clan ${letter}`);

describe("/fwa match points lookups", () => {
  it.each([
    ["inWarUnconfirmed", true],
    ["notInWar", false],
  ] as const)(
    "%s: overlaps at most three lookups without changing requests or row order",
    async (scenario, opponents) => {
      const { cold, warm } = await measure(scenario, 8);

      expect(cold.pointsMaxInFlight).toBe(3);
      expect(requestedTags(cold.pointsKeys)).toEqual(expectedPointsTags(8, opponents));
      expect(rowNames(cold.overview)).toEqual(EIGHT_CLANS);
      expect(warm.pointsKeys).toEqual([]);
    },
  );

  it("keeps the limit when a cached page does not fit the current war", async () => {
    await measure("notInWar", 8);
    Object.assign(state, SCENARIOS.inWarUnconfirmed);
    const queue = new CoCRequestQueueService();
    const coc = createCocServiceStub((task) => queue.enqueue(task));

    const run = await render(coc);

    expect(run.pointsKeys.length).toBeGreaterThan(8);
    expect(run.pointsMaxInFlight).toBeLessThanOrEqual(3);
  });

  it("keeps the limit and the request volume across two concurrent commands", async () => {
    clearPointsSnapshotCachesForTest();
    Object.assign(state, SCENARIOS.inWarUnconfirmed, { clans: 8 });
    const queue = new CoCRequestQueueService();
    const coc = createCocServiceStub((task) => queue.enqueue(task));
    const overview = () =>
      buildTrackedMatchOverviewForTest(
        coc as any,
        101,
        "g1",
        new Map(),
        discordClientStub as any,
      );
    calls.length = 0;

    await settle(Promise.all([overview(), overview()]));

    const keys = calls.filter((c) => c.kind === "points").map((c) => c.key);
    expect(requestedTags(keys)).toEqual(expectedPointsTags(8, true));
    expect(maxInFlight("points")).toBeLessThanOrEqual(3);
  });

  it("keeps a started lookup when another purpose asks for the same tag", async () => {
    clearPointsSnapshotCachesForTest();
    Object.assign(state, SCENARIOS.inWarUnconfirmed, { clans: 8 });
    const queue = new CoCRequestQueueService();
    const coc = createCocServiceStub((task) => queue.enqueue(task));
    let other: Promise<unknown> | null = null;
    vi.mocked(axios.get).mockImplementation((async (url: string) => {
      // Once prefetching has begun, ask for a still-queued tag for a mail refresh.
      other ??= Promise.resolve().then(() =>
        getClanPointsCachedForTest({} as any, coc as any, clanTag(7), 101, undefined, {
          fetchReason: "mail_refresh",
        }),
      );
      return io("points", url, pointsPage(url), ASSUMED_LATENCY_MS.points);
    }) as any);
    calls.length = 0;

    await settle(
      buildTrackedMatchOverviewForTest(
        coc as any,
        101,
        "g1",
        new Map(),
        discordClientStub as any,
      ),
    );
    await settle(other!);

    const keys = calls.filter((c) => c.kind === "points").map((c) => c.key);
    // The mail refresh makes its own request, as before; the overview adds none.
    expect(requestedTags(keys)).toEqual(
      [...expectedPointsTags(8, true), clanTag(7)].sort(),
    );
  });

  it("does not retry a failed lookup, and leaves the unresolved clan out as before", async () => {
    vi.mocked(axios.get).mockImplementation((async (url: string) =>
      io(
        "points",
        url,
        url.includes(opponentTag(1)) ? { status: 403, data: "" } : pointsPage(url),
        ASSUMED_LATENCY_MS.points,
      )) as any);

    const { cold } = await measure("inWarUnconfirmed", 8);

    expect(requestedTags(cold.pointsKeys)).toEqual(expectedPointsTags(8, true));
    // Existing behavior: a clan with no resolvable match type has no row.
    expect(rowNames(cold.overview)).toEqual(EIGHT_CLANS.filter((name) => name !== "Clan B"));
  });
});

describe("/fwa match optional reads and stage timing", () => {
  it("reads the ACTUAL sheet only when a clan is not in war", async () => {
    expect((await measure("inWarUnconfirmed", 8)).cold.sheet).toBe(0);
    expect((await measure("notInWar", 8)).cold.sheet).toBe(1);
  });

  it("records one timing per fixed stage for a render", async () => {
    const record = vi.spyOn(TelemetryIngestService.getInstance(), "recordStageTiming");

    await measure("inWarUnconfirmed", 8);

    const stages = record.mock.calls.map(([event]) => event);
    // Two renders: cold, then warm.
    const perRender = [
      "match_war_lookup",
      "match_state_reads",
      "match_clan_rows",
      "match_points_wait",
      "match_total",
    ];
    expect(stages.map((event) => event.stage)).toEqual([...perRender, ...perRender]);
    expect(stages[0]).toMatchObject({
      guildId: "g1",
      commandName: "fwa",
      subcommand: "match",
      status: "success",
    });
  });
});
