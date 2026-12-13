import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCompoFillPause } from "../src/helper/compoFillAllocation";
import { createCompoRosterCompletionPlanner } from "../src/helper/compoRosterCompletion";
import * as actualStateService from "../src/services/CompoActualStateService";
import * as returnerService from "../src/services/CompoCwlReturnerService";
import { CompoFillService, type CompoFillCachedResult } from "../src/services/CompoFillService";
import { CompoFillBusyError, createCompoFillRuntime } from "../src/services/compoFillRuntime";
import {
  CompoOperationalReferenceService,
  type CompoOperationalReference,
} from "../src/services/CompoOperationalReferenceService";
import * as fillerAccountService from "../src/services/FillerAccountService";
import { prisma } from "../src/prisma";
import { referencePopulation, syntheticRosters, syntheticRoster, seededRandom } from "./helpers/compoCompletionFixture";
import { fixtureClan, fixtureContext, LADDER, ladderReference } from "./helpers/compoPlacementFixture";

const without = (...weights: number[]) => LADDER.filter((weight) => !weights.includes(weight));

const fillerRow = (tag: string, weight: number) => ({
  tag,
  name: tag.slice(1),
  weight,
  weightSource: "FwaPlayerCatalog",
  clanTag: null,
  clanName: null,
  clanState: "no_clan",
  discordUserId: null,
  discordUsername: null,
  linkedName: null,
  isFiller: true,
});

/** Enough clans and fillers for several pages. */
function alliance(missing = 8) {
  const clans = Array.from({ length: 12 }, (_, clanIndex) =>
    fixtureClan(
      `#C${clanIndex}`,
      `Clan number ${clanIndex} with a long name`,
      LADDER.slice(missing).map((weight, index) => ({ weight, playerTag: `#C${clanIndex}M${index}` })),
    ),
  );
  const fillers = Array.from({ length: 96 }, (_, index) => fillerRow(`#F${index}`, LADDER[index % 8]!));
  return { clans, fillers };
}

const DAY = 24 * 60 * 60 * 1000;

/** A reference whose stated age agrees with its timestamp, as the real service returns it. */
function currentReference(): CompoOperationalReference {
  const reference = ladderReference();
  if (reference.status !== "ELIGIBLE") throw new Error("fixture reference must be eligible");
  const { population } = reference;
  return {
    status: "ELIGIBLE",
    ageDays: 2,
    population: {
      ...population,
      provenance: { ...population.provenance, evaluationAtIso: new Date(Date.now() - 2 * DAY - 60_000).toISOString() },
    },
  };
}

function setup() {
  const state = { ...alliance(), reference: currentReference() };
  vi.spyOn(actualStateService, "loadCompoActualStateContext").mockImplementation(async () => fixtureContext(state.clans));
  vi.spyOn(fillerAccountService, "listFillerAccountsForGuild").mockImplementation(async () => state.fillers as any);
  const load = vi.fn(async () => state.reference);
  let clock = 0;
  const runtime = createCompoFillRuntime<CompoFillCachedResult>({ now: () => clock });
  const service = new CompoFillService({ load }, undefined, runtime);
  const page = (pageIndex?: number, userId = "user-1") => service.readFill("guild-1", { userId, pageIndex });
  return { state, service, runtime, load, page, advance: (ms: number) => (clock += ms) };
}

describe("/compo fill paging", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(prisma.trackedClan, "findMany").mockResolvedValue([] as any);
    vi.spyOn(returnerService, "loadCompoCwlReturnersByClan").mockResolvedValue(new Map());
  });

  const calculations = () =>
    vi.mocked(console.log).mock.calls.filter(([line]) => String(line).includes("stage=build_plan_start")).length;

  it("verifies the reference and serves another page without recalculating while nothing changed", async () => {
    const { load, page } = setup();
    const first = await page();
    expect(first.pageCount).toBeGreaterThan(1);
    const second = await page(1);
    expect(load).toHaveBeenCalledTimes(2);
    expect(calculations()).toBe(1);
    expect(second.pageIndex).toBe(1);
    expect(second.plannedMoveCount).toBe(first.plannedMoveCount);
    expect(second.embeds[0]!.toJSON().fields).not.toEqual(first.embeds[0]!.toJSON().fields);
    // A second read of the same page is unchanged: the retained fields are not mutated.
    expect((await page(1)).embeds[0]!.toJSON()).toEqual(second.embeds[0]!.toJSON());
  });

  it("recalculates on a new command, for another requester and after the retention time", async () => {
    const { load, page, advance } = setup();
    await page();
    await page();
    expect(calculations()).toBe(2);
    await page(1, "user-2");
    expect(calculations()).toBe(3);
    advance(10 * 60 * 1000);
    await page(1);
    expect(calculations()).toBe(4);
    expect(load).toHaveBeenCalledTimes(4);
  });

  it.each(["rollback", "disablement", "altered reference", "age", "rosters", "fillers", "returners"])(
    "recalculates after %s, loading the reference only once",
    async (change) => {
      const { state, load, page } = setup();
      await page();
      const reference = state.reference;
      if (reference.status !== "ELIGIBLE") throw new Error("fixture reference must be eligible");
      const { population } = reference;
      if (change === "rollback") {
        state.reference = {
          ...reference,
          population: { ...population, provenance: { ...population.provenance, generationId: "gen-0", fenceToken: "3" } },
        };
      }
      if (change === "disablement") state.reference = { status: "UNAVAILABLE", reason: "not_activated", ageDays: null };
      // Same generation and fence, different rosters.
      if (change === "altered reference") {
        state.reference = { ...reference, population: { ...population, rosters: population.rosters.slice(1) } };
      }
      if (change === "age") state.reference = { ...reference, ageDays: reference.ageDays + 1 };
      if (change === "rosters") state.clans = alliance(9).clans;
      if (change === "fillers") state.fillers = state.fillers.slice(1);
      if (change === "returners") {
        vi.spyOn(returnerService, "loadCompoCwlReturnersByClan").mockRejectedValue(new Error("down"));
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
      }
      const next = await page(1);
      expect(calculations()).toBe(2);
      expect(load).toHaveBeenCalledTimes(2);
      if (change === "disablement") expect(next.plannedMoveCount).toBe(0);
    },
  );

  it("does not serve a cached page once verification fails without a generation or fence change", async () => {
    const { state } = setup();
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const eligible = state.reference;
    if (eligible.status !== "ELIGIBLE") throw new Error("fixture reference must be eligible");
    const loadCurrent = vi.fn(async () => ({ status: "AVAILABLE" as const, population: eligible.population }));
    const references = new CompoOperationalReferenceService({
      settings: { get: async () => "enabled", set: async () => {} },
      populations: { loadCurrent: loadCurrent as any },
    });
    const service = new CompoFillService(references, undefined, createCompoFillRuntime<CompoFillCachedResult>());
    const request = { userId: "user-9", pageIndex: undefined as number | undefined };
    const first = await service.readFill("guild-1", request);
    expect(first.plannedMoveCount).toBeGreaterThan(0);

    loadCurrent.mockResolvedValue({ status: "UNKNOWN", reason: "reference_lineage_evidence_mismatch" } as any);
    const next = await service.readFill("guild-1", { ...request, pageIndex: 1 });
    expect(next.plannedMoveCount).toBe(0);
    expect(JSON.stringify(next.embeds[0]!.toJSON())).toContain("Recommendations unavailable");
    expect(loadCurrent).toHaveBeenCalledTimes(2);
  });

  it("reads records when a queued calculation is admitted, not when it was requested", async () => {
    const { state, runtime, load, page } = setup();
    let release!: () => void;
    const busy = runtime.run("other", () => new Promise<any>((resolve) => (release = () => resolve(null))));
    const queued = [page(undefined, "user-1"), page(undefined, "user-2")];
    await new Promise((resolve) => setImmediate(resolve));
    expect(actualStateService.loadCompoActualStateContext).not.toHaveBeenCalled();
    expect(fillerAccountService.listFillerAccountsForGuild).not.toHaveBeenCalled();

    state.fillers = state.fillers.slice(0, 1);
    release();
    await busy;
    const results = await Promise.all(queued);
    for (const result of results) expect(result.plannedMoveCount).toBe(1);
    // Both waited for the same guild, so they share one reading and one calculation.
    expect(actualStateService.loadCompoActualStateContext).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("does not hand a calculation that already started to a later request", async () => {
    const { state, load, page } = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const reference = state.reference;
    load.mockImplementationOnce(async () => {
      await gate;
      return reference;
    });
    const first = page();
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    state.fillers = state.fillers.slice(0, 1);
    const second = page();
    release();
    expect((await first).plannedMoveCount).toBeGreaterThan(1);
    expect((await second).plannedMoveCount).toBe(1);
  });
});

describe("/compo fill returner lookup", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(prisma.trackedClan, "findMany").mockResolvedValue([] as any);
  });

  const render = async (missing: number[]) => {
    vi.spyOn(actualStateService, "loadCompoActualStateContext").mockResolvedValue(
      fixtureContext([fixtureClan("#AAA111", "Alpha", without(...missing))]),
    );
    vi.spyOn(fillerAccountService, "listFillerAccountsForGuild").mockResolvedValue([fillerRow("#P1", 175_000)] as any);
    const service = new CompoFillService({ load: async () => ladderReference() });
    const result = await service.readFill("guild-1", { userId: "user-1" });
    return JSON.stringify(result.embeds[0]!.toJSON());
  };

  it("says none were detected only when the lookup succeeded", async () => {
    vi.spyOn(returnerService, "loadCompoCwlReturnersByClan").mockResolvedValue(new Map());
    const text = await render([175_000, 165_000]);
    expect(text).toContain("no CWL returners detected");
    expect(text).not.toContain("unknown (lookup failed)");
  });

  it.each([
    ["a clan left short", [175_000, 165_000]],
    ["a clan the plan completes", [175_000]],
  ])("says returners are unknown when the lookup failed, for %s", async (_label, missing) => {
    vi.spyOn(returnerService, "loadCompoCwlReturnersByClan").mockRejectedValue(new Error("down"));
    const text = await render(missing);
    expect(text).toContain("CWL returners unknown (lookup failed)");
    expect(text).not.toContain("no CWL returners detected");
  });
});

describe("/compo fill runtime", () => {
  const deferred = () => {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => (release = resolve));
    return { promise, release };
  };

  it("runs one calculation at a time, shares waiting ones and rejects beyond the queue", async () => {
    const runtime = createCompoFillRuntime<number>({ maxWaiting: 2 });
    const gate = deferred();
    const started: string[] = [];
    const run = (key: string) =>
      runtime.run(key, async () => {
        started.push(key);
        await gate.promise;
        return key;
      });
    // The second "a" arrives after the first started, so it waits for its own turn; the third joins the second.
    const results = [run("a"), run("a"), run("a"), run("b")];
    await expect(run("c")).rejects.toBeInstanceOf(CompoFillBusyError);
    expect(started).toEqual(["a"]);
    gate.release();
    expect(await Promise.all(results)).toEqual(["a", "a", "a", "b"]);
    expect(started).toEqual(["a", "a", "b"]);
    expect(await run("d")).toBe("d");
  });

  it("releases its place when a calculation fails", async () => {
    const runtime = createCompoFillRuntime<number>();
    await expect(runtime.run("a", () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await runtime.run("a", async () => 1)).toBe(1);
  });

  it("retains a bounded number of results, oldest dropped first", () => {
    const runtime = createCompoFillRuntime<number>({ maxCachedResults: 2 });
    runtime.remember("a", 1);
    runtime.remember("b", 2);
    runtime.remember("c", 3);
    expect([runtime.recall("a"), runtime.recall("b"), runtime.recall("c")]).toEqual([null, 2, 3]);
  });
});

describe("/compo fill pacing", () => {
  it("lets other work run while a slice-exceeding calculation is in progress", async () => {
    let turns = 0;
    let running = true;
    const tick = () => {
      turns += 1;
      if (running) setImmediate(tick);
    };
    setImmediate(tick);
    const pause = createCompoFillPause(0);
    for (let step = 0; step < 5; step += 1) await pause();
    running = false;
    expect(turns).toBeGreaterThanOrEqual(5);
  });

  it("plans in steps to the same result as planning at once", () => {
    const random = seededRandom(3);
    const planner = createCompoRosterCompletionPlanner(referencePopulation(syntheticRosters(60, 7)));
    const input = {
      clanTag: "#C",
      membership: "confirmed" as const,
      members: syntheticRoster(random).slice(0, 42).map((weight, index) => ({ playerTag: `#M${index}`, weight })),
    };
    const steps = planner.planSteps(input);
    let count = 0;
    let step = steps.next();
    for (; !step.done; step = steps.next()) count += 1;
    expect(count).toBeGreaterThanOrEqual(5);
    expect(step.value).toEqual(planner.plan(input));
  });
});
