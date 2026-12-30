import { describe, expect, it, vi } from "vitest";
import { scoreFwaLineupSimilarity, scoreFwaWarLineupSimilarity } from "../src/helper/fwaLineupSimilarity";
import { readCapturedFwaLineupSimilarity } from "../src/helper/fwaLineupSimilarityCapture";
import { computeCompoWeightSchemeFingerprint, ACTIVE_COMPO_WEIGHT_SCHEME } from "../src/helper/compoWeightScheme";
import { getCompoWarWeightBucket } from "../src/helper/compoWarWeightBuckets";
import { FwaFeedSchedulerService } from "../src/services/fwa-feeds/FwaFeedSchedulerService";
import {
  LINKED_CLAN_LIMIT,
  LINKED_SYNCS_PER_TICK,
  LinkedClanHealthService,
} from "../src/services/fwa-feeds/LinkedClanHealthService";

const NOW = new Date("2026-06-10T12:00:00.000Z");
const ago = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);
const SERVER = "200000000000000001";
const OFF = "200000000000000002";

const population = {
  provenance: {
    generationId: "generation-1", fenceToken: "fence-1", contentFingerprint: "fixture", profileVersion: "fixture",
    generationPolicyVersion: "fixture", evaluationAtIso: "2026-06-09T00:00:00.000Z",
    publishedAtIso: "2026-06-09T00:00:00.000Z", expired: false,
  },
  schemeFingerprint: computeCompoWeightSchemeFingerprint(ACTIVE_COMPO_WEIGHT_SCHEME),
  rosters: Array.from({ length: 6 }, (_, index) => ({ clanTag: `#REF${index}`, weights: Array(50).fill(150000) })),
} as any;

const roster = (clanTag: string, size = 50, unknown = 0, hours = 2) => Array.from({ length: size }, (_, index) => ({
  clanTag, playerTag: `#P${index + 1}`, weight: index < unknown ? 0 : 150000, sourceSyncedAt: ago(hours),
}));

const linked = (clanTag: string, extra: Record<string, unknown> = {}) => ({ guildId: SERVER, clanTag, type: "FWA", ...extra });

/** An in-memory stand-in for the tables the job reads and writes. */
function setup(input: {
  linked?: any[]; tracked?: string[]; catalog?: string[]; states?: any[]; rosters?: any[]; stored?: any[];
  held?: string[]; heldIn?: string[]; guildIds?: string[] | null; active?: boolean; reference?: any; fail?: string[];
} = {}) {
  const listed = input.linked ?? [linked("#AAA")];
  const states = new Map<string, Date>((input.states ?? []).map((row) => [row.scopeKey, row.lastAttemptAt]));
  const stored = new Map<string, any>((input.stored ?? []).map((row) => [row.clanTag, row]));
  const within = (where: any, value: string) => where.in.includes(value);
  const db = {
    guildClan: { findMany: async ({ where }: any) => listed.filter((row) => within(where.guildId, row.guildId) && row.type === where.type) },
    trackedClan: { findMany: async ({ where }: any) => (input.tracked ?? []).filter((tag) => within(where.tag, tag)).map((tag) => ({ tag })) },
    fwaClanCatalog: {
      findMany: async ({ where }: any) => (input.catalog ?? listed.map((row) => row.clanTag))
        .filter((tag) => within(where.clanTag, tag)).map((clanTag) => ({ clanTag })),
    },
    fwaFeedSyncState: {
      findMany: async ({ where }: any) => [...states].filter(([tag]) => within(where.scopeKey, tag))
        .map(([scopeKey, lastAttemptAt]) => ({ scopeKey, lastAttemptAt })),
    },
    fwaWarMemberCurrent: { findMany: async ({ where }: any) => (input.rosters ?? []).filter((row) => within(where.clanTag, row.clanTag)) },
    linkedClanHealth: {
      findMany: async ({ where }: any) => [...stored.values()].filter((row) => within(where.clanTag, row.clanTag)),
      upsert: async ({ where, create, update }: any) => {
        const existing = stored.get(where.clanTag);
        stored.set(where.clanTag, existing ? { ...existing, ...update } : { ...create });
      },
    },
  };
  const syncClan = vi.fn(async (clanTag: string) => {
    states.set(clanTag, NOW);
    if (input.fail?.includes(clanTag)) throw new Error("feed down");
  });
  const loadReference = vi.fn(async () => input.reference ?? { status: "ELIGIBLE", population, ageDays: 1 });
  const held = new Set(input.held ?? []);
  const service = new LinkedClanHealthService({
    db: db as any,
    syncClanWars: syncClan,
    loadReference,
    guildIds: async () => (input.guildIds === undefined ? [SERVER] : input.guildIds),
    heldClans: async () => (guildId: string, clanTag: string) => held.has(clanTag) || !!input.heldIn?.includes(`${guildId}:${clanTag}`),
    isActive: () => input.active ?? true,
  });
  const synced = () => syncClan.mock.calls.map((call) => call[0]);
  return { service, syncClan, synced, loadReference, stored, states };
}

describe("which linked clans are collected", () => {
  it("takes FWA clans of servers that are on, on the FWA list, not held and not tracked", async () => {
    const { service, synced } = setup({
      linked: [linked("#AAA"), linked("#AAA", { guildId: OFF }), linked("#HELD"), linked("#OURS"), linked("#NOLIST"),
        linked("#WAR", { type: "COMPETITIVE" }), linked("#OFF", { guildId: OFF })],
      catalog: ["#AAA", "#HELD", "#OURS", "#WAR", "#OFF"],
      held: ["#HELD"],
      tracked: ["#OURS"],
    });
    await service.run(NOW);
    expect(synced()).toEqual(["#AAA"]);
  });

  it("collects a clan one server holds while another server still runs it", async () => {
    const { service, synced } = setup({
      linked: [linked("#AAA"), linked("#AAA", { guildId: OFF })],
      guildIds: [SERVER, OFF],
      heldIn: [`${SERVER}:#AAA`],
    });
    await service.run(NOW);
    expect(synced()).toEqual(["#AAA"]);
  });

  it.each([
    ["in mirror mode", { active: false }],
    ["while the servers are unknown", { guildIds: null }],
  ])("reads and writes nothing %s", async (_, input) => {
    const { service, synced, loadReference, stored } = setup({ ...input, rosters: roster("#AAA") });
    await service.run(NOW);
    expect([synced(), loadReference.mock.calls.length, stored.size]).toEqual([[], 0, 0]);
  });

  it("collects no more than the clan limit, in tag order", async () => {
    const many = Array.from({ length: LINKED_CLAN_LIMIT + 5 }, (_, index) => linked(`#C${1000 + index}`)).reverse();
    const { service, synced } = setup({ linked: many });
    for (let tick = 0; tick < 40; tick += 1) await service.run(NOW);
    expect(synced()).toHaveLength(LINKED_CLAN_LIMIT);
    expect(synced()).not.toContain(`#C${1000 + LINKED_CLAN_LIMIT}`);
  });
});

describe("war log reads", () => {
  it("takes a few per tick, never tried and longest waiting, and none tried within 12 hours", async () => {
    const tags = ["#A", "#B", "#C", "#D", "#E", "#F", "#G", "#H"];
    const hours: Record<string, number> = { "#A": 11.9, "#B": 12, "#C": 40, "#D": 20, "#E": 30, "#F": 13, "#G": 14 };
    const { service, synced } = setup({
      linked: tags.map((tag) => linked(tag)),
      states: Object.entries(hours).map(([scopeKey, age]) => ({ scopeKey, lastAttemptAt: ago(age) })),
    });
    await service.run(NOW);
    expect(LINKED_SYNCS_PER_TICK).toBe(5);
    expect(synced().sort()).toEqual(["#C", "#D", "#E", "#G", "#H"]);
  });

  it("carries on past a failing clan and does not retry it on the next tick", async () => {
    const { service, synced } = setup({ linked: [linked("#A"), linked("#B")], fail: ["#A"] });
    await service.run(NOW);
    await service.run(new Date(NOW.getTime() + 15 * 60_000));
    expect(synced()).toEqual(["#A", "#B"]);
  });

  it("marks only the war logs it was first to read", async () => {
    const { service, stored } = setup({ linked: [linked("#A"), linked("#B")], states: [{ scopeKey: "#B", lastAttemptAt: ago(40) }] });
    await service.run(NOW);
    expect([...stored.values()].map((row) => [row.clanTag, row.warLogConsoleOnly])).toEqual([["#A", true]]);
  });

  it("does not start a second run while one is going", async () => {
    const scheduler = new FwaFeedSchedulerService() as any;
    let release!: () => void;
    const run = vi.fn(() => new Promise<void>((done) => { release = done; }));
    scheduler.linkedClanHealth = { run };
    const first = scheduler.runLinkedClanHealthJob();
    await scheduler.runLinkedClanHealthJob();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    release();
    await first;
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("similar lineups from the war roster", () => {
  it.each([0, 1, 3])("scores a roster with %i unknown weights exactly as the clan-health scorer does", (unknown) => {
    const members = roster("#OWN", 50, unknown).map((row) => ({ playerTag: row.playerTag, weight: row.weight || null }));
    const bucket = getCompoWarWeightBucket(150000)!;
    const actual = scoreFwaLineupSimilarity({
      clanTag: "#OWN", clanName: "Own", shortName: null,
      base: { memberCount: 50, rosterCoverage: "complete", bucketCounts: { [bucket]: 50 - unknown } },
      members: members.map((member) => ({ ...member, clanTag: "#OWN", playerName: "x", townHall: 15,
        resolvedWeight: member.weight, resolvedBucket: member.weight ? bucket : null,
        resolvedWeightSource: member.weight ? "member" : null })),
    } as any, population, NOW);
    expect(actual).not.toBeNull();
    expect(scoreFwaWarLineupSimilarity("#OWN", members, population, NOW)).toEqual(actual);
  });

  it("leaves the clan itself out of the reference", () => {
    const members = roster("#REF0").map((row) => ({ playerTag: row.playerTag, weight: row.weight }));
    expect(scoreFwaWarLineupSimilarity("#REF0", members, population, NOW)).toMatchObject({ referenceCount: 5 });
  });

  it("stores the capture with the roster's time", async () => {
    const { service, stored } = setup({ rosters: roster("#AAA") });
    await service.run(NOW);
    expect(stored.get("#AAA")).toMatchObject({ rosterSyncedAt: ago(2), computedAt: NOW });
    expect(readCapturedFwaLineupSimilarity(stored.get("#AAA").lineupCapture)).toMatchObject({ referenceCount: 6, similarCount: 6 });
  });

  it.each([
    ["is short of 50", roster("#AAA", 49)],
    ["has four unknown weights", roster("#AAA", 50, 4)],
  ])("clears the old figure when a newer roster %s", async (_, rosters) => {
    const { service, stored } = setup({ rosters, stored: [{ clanTag: "#AAA", lineupCapture: "old", rosterSyncedAt: ago(50), computedAt: ago(1) }] });
    await service.run(NOW);
    expect(stored.get("#AAA")).toMatchObject({ lineupCapture: null, rosterSyncedAt: ago(2) });
  });

  it("skips a roster older than 7 days", async () => {
    const { service, stored, loadReference } = setup({ rosters: roster("#AAA", 50, 0, 24 * 7 + 1), states: [{ scopeKey: "#AAA", lastAttemptAt: ago(1) }] });
    await service.run(NOW);
    expect([stored.size, loadReference.mock.calls.length]).toEqual([0, 0]);
  });

  it("keeps the stored figure and waits an hour when the reference is not eligible", async () => {
    const before = { clanTag: "#AAA", lineupCapture: "old", rosterSyncedAt: ago(50), computedAt: ago(30) };
    const { service, stored, loadReference } = setup({
      rosters: roster("#AAA"), stored: [before], states: [{ scopeKey: "#AAA", lastAttemptAt: ago(1) }], reference: { status: "UNAVAILABLE", reason: "reference_expired", ageDays: 15 },
    });
    await service.run(NOW);
    await service.run(new Date(NOW.getTime() + 15 * 60_000));
    expect(stored.get("#AAA")).toEqual(before);
    expect(loadReference).toHaveBeenCalledTimes(1);
  });

  it("recomputes daily, or sooner when the roster is newer, with one reference load", async () => {
    const stored = (clanTag: string, computed: number, rosterAge: number) =>
      ({ clanTag, lineupCapture: null, rosterSyncedAt: ago(rosterAge), computedAt: ago(computed) });
    const { service, stored: rows, loadReference } = setup({
      linked: [linked("#A"), linked("#B"), linked("#C")],
      rosters: [...roster("#A"), ...roster("#B"), ...roster("#C")],
      stored: [stored("#A", 1, 2), stored("#B", 25, 2), stored("#C", 1, 3)],
    });
    await service.run(NOW);
    expect(["#A", "#B", "#C"].map((tag) => rows.get(tag).computedAt)).toEqual([ago(1), NOW, NOW]);
    expect(loadReference).toHaveBeenCalledTimes(1);
  });
});
