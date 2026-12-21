import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ACTIVE_COMPO_WEIGHT_SCHEME, computeCompoWeightSchemeFingerprint } from "../src/helper/compoWeightScheme";
import { parseFwaCompoDiffFixture, runFwaCompoDiffCli } from "../src/scripts/reportFwaCompoDiff";
import { buildFwaCompoDiffReport } from "../src/services/fwa-feeds/FwaCompoDiffReport";

const hours = (n: number) => new Date(Date.UTC(2026, 11, 15, 0) + n * 3600_000).toISOString();
const roster = [
  ...Array(10).fill(170000), ...Array(30).fill(150000), ...Array(10).fill(130000),
] as number[];
const coreNearOnlyAfter = [
  ...Array(10).fill(170000), ...Array(30).fill(154900), ...Array(10).fill(115300),
] as number[];

function observation(id: string, clanTag: string, weights: Array<number | null>) {
  return {
    id, clanTag,
    members: weights.map((rawWeight, i) => ({
      observationId: id, position: i + 1, playerTag: `#PLAYER${i + 1}`, townHall: 19, rawWeight,
    })),
  };
}

function fixture() {
  const sightings = [];
  const observations = [];
  function sight(id: string, clanTag: string, opponentTag: string, opts: {
    fwa?: boolean; registered?: boolean; weights?: Array<number | null>; start?: number;
    seal?: string | null; observationId?: string; gap?: number;
  } = {}) {
    const observationId = opts.observationId ?? "roster-" + id;
    const start = opts.start ?? 24;
    sightings.push({
      id, clanTag, opponentTag, observationId, firstSeenAt: hours(start), lastSeenAt: hours(start + 1),
      sealedAt: opts.seal === null ? null : hours(start + 2), sealReason: opts.seal ?? null,
      previousFetchAt: null, fetchCount: 1, maxGapSeconds: opts.gap ?? 0,
      clanInCatalog: true, clanCatalogWeightSubmitDate: null, opponentInCatalog: opts.fwa ?? false,
      opponentCatalogWeightSubmitDate: null, opponentRegistryStatus: opts.registered ? "ACTIVE" : "ABSENT",
      opponentRegistryFirstSeenAt: opts.registered ? hours(1) : null,
    });
    observations.push(observation(observationId, clanTag, opts.weights ?? roster));
  }
  // A reciprocal event appears in two fetched sides, plus one continuing roster change.
  sight("a", "#AAA", "#BBB", { fwa: true, seal: "ROSTER_CHANGED" });
  sight("a2", "#AAA", "#BBB", { fwa: true, start: 26 });
  sight("b", "#BBB", "#AAA", { fwa: true });
  sight("bl", "#CCC", "#DDD", { registered: true });
  sight("mm", "#EEE", "#FFF");
  sight("unknown", "#GGG", "#HHH");
  sight("different", "#III", "#JJJ", { fwa: true, weights: coreNearOnlyAfter });
  sight("thin", "#KKK", "#LLL", { weights: [...roster.slice(0, 49), null] });
  sight("outside", "#PPP", "#QQQ", { weights: roster.map((w) => w + 4000) });
  sight("ambiguous", "#RRR", "#SSS", { gap: 49 * 3600 });
  return {
    fixtureType: "synthetic-fwa-compo-diff-v1",
    clanTag: "#FOCAL",
    sharedTarget: { provenance: "synthetic_fixture", weights: roster },
    from: hours(0), through: hours(70),
    current: roster.map((weight, i) => ({ playerTag: `#P${i}`, weight })),
    swap: { removePlayerTag: "#P11", add: { playerTag: "#NEW", weight: 155000 } },
    reference: {
      provenance: { generationId: "fixture", fenceToken: "1", contentFingerprint: "fixture", profileVersion: "fixture",
        generationPolicyVersion: "fixture", evaluationAtIso: hours(5), publishedAtIso: hours(6), expired: false },
      schemeFingerprint: computeCompoWeightSchemeFingerprint(ACTIVE_COMPO_WEIGHT_SCHEME),
      bands: [{ weightMinInclusive: 7_490_001, weightMaxInclusive: 7_550_000, estimated: false, targets: { TH17: 10, TH16: 0, TH15: 30, TH14: 0, TH13: 10 } }],
      rosters: Array.from({ length: 6 }, (_, i) => ({ clanTag: `#REF${i}`, weights: roster })),
    },
    sightings, observations,
    wars: [{ clanTag: "#EEE", opponentTag: "#FFF", matchType: "MM", warStartTime: hours(30), warEndTime: hours(60) }],
    registryNow: [{ clanTag: "#HHH", active: true, firstSeenAt: hours(65) }],
  };
}

describe("offline FWA composition diff", () => {
  it("uses the real fixture CLI, shows observed counts and shares, and covers reciprocal duplication and an actual swap", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cc-compo-diff-fixture-"));
    const path = join(directory, "synthetic.json");
    await writeFile(path, JSON.stringify(fixture()), "utf8");
    const output = vi.fn();
    await runFwaCompoDiffCli(["--fixture", path, "--json"], output);
    const report = JSON.parse(output.mock.calls[0][0]);
    expect(report).toMatchObject({
      status: "insufficient",
      band: { min: 7_490_001, max: 7_550_000 },
      composition: {
        currentTotalWeight: 7_500_000, proposedTotalWeight: 7_505_000, target: "synthetic_shared",
        rows: expect.arrayContaining([expect.objectContaining({ label: "TH16", reference: 0, delta: 1 })]),
      },
      current: { denominator: 4, byClass: { FWA: { count: 1, share: .25 }, BL: { count: 1 }, MM: { count: 1 }, unknown: { count: 1 } } },
      proposed: { denominator: 5, byClass: { FWA: { count: 2, share: .4 }, BL: { count: 1 }, MM: { count: 1 }, unknown: { count: 1 } } },
      sharedEpisodes: 4,
      exclusions: { ambiguousEpisode: 1, missingOrInvalidRoster: 1, outsideBand: 1 },
    });
    expect(output.mock.calls[0][0]).not.toMatch(/#AAA|#EEE|2026-12|syncTime/);
    await runFwaCompoDiffCli(["--fixture", path], output);
    expect(output.mock.calls[1][0]).toContain("not matchmaking odds");
    expect(output.mock.calls[1][0]).toContain("Total weight: 7500000 → 7505000");
    expect(output.mock.calls[1][0]).toContain("Weight bucket | Now | Proj | Ref | Diff (Proj − Ref)");
    expect(output.mock.calls[1][0]).toContain("Observed outcomes (separate from the shared target)");
    expect(output.mock.calls[1][0]).toContain("Unknown stays in each denominator.");
  });

  it("retains the shared target table for a cross-band swap but withholds confounded outcome shares", async () => {
    const f = fixture();
    f.reference.bands[0].weightMaxInclusive = 7_502_000;
    expect(buildFwaCompoDiffReport(parseFwaCompoDiffFixture(f))).toMatchObject({
      status: "unavailable",
      reason: expect.stringContaining("one common supported"),
      composition: {
        target: "synthetic_shared",
        rows: expect.arrayContaining([expect.objectContaining({ label: "TH16", reference: 0, delta: 1 })]),
      },
    });
    await expect(runFwaCompoDiffCli([])).rejects.toThrow("usage");
  });

  it("uses identical Ref counts for different clans and weight bands, without picking a band target", () => {
    const first = fixture();
    const second = fixture();
    second.clanTag = "#OTHER";
    second.current = second.current.map((member) => ({ ...member, weight: member.weight + 2000 }));
    second.swap.add.weight = 149000;
    second.reference.bands.push({
      weightMinInclusive: 7_550_001, weightMaxInclusive: 7_650_000, estimated: false,
      targets: { TH17: 20, TH16: 30, TH15: 0, TH14: 0, TH13: 0 },
    });
    const a = buildFwaCompoDiffReport(parseFwaCompoDiffFixture(first));
    const b = buildFwaCompoDiffReport(parseFwaCompoDiffFixture(second));
    expect(a.status).not.toBe("unavailable");
    expect(b.status).not.toBe("unavailable");
    const refs = (report: typeof a) => report.composition?.rows.map(({ label, reference }) => [label, reference]);
    expect(refs(a)).toEqual(refs(b));
    expect(b.composition?.currentTotalWeight).toBe(7_600_000);
    expect(b.composition?.rows.find((bucket) => bucket.label === "TH16"))
      .toMatchObject({ current: 30, projected: 29, reference: 0, delta: 29 });
  });

  it("leaves Ref and Diff unavailable without a valid shared target", () => {
    const f = fixture();
    for (const sharedTarget of [null, { provenance: "synthetic_fixture", weights: [150000] }]) {
      const report = buildFwaCompoDiffReport(parseFwaCompoDiffFixture({ ...f, sharedTarget }));
      expect(report.composition?.target).toBe("unavailable");
      expect(report.composition?.rows.every((row) => row.reference === null && row.delta === null)).toBe(true);
    }
    expect(() => parseFwaCompoDiffFixture({ ...f, sharedTarget: { ...f.sharedTarget, provenance: "production" } }))
      .toThrow("only a fixed synthetic");
  });

  it("withholds unsupported FWA suggestions and does not fill missing defensive weights", () => {
    const f = fixture();
    f.reference.rosters = f.reference.rosters.map((roster) => ({ ...roster, weights: roster.weights.map((w) => w + 15000) }));
    expect(buildFwaCompoDiffReport(parseFwaCompoDiffFixture(f))).toMatchObject({
      status: "unavailable", reason: expect.stringContaining("FWA compatibility"),
    });
  });

  it("treats a contradictory roster identity or evidence beyond the fixture cutoff as unavailable", () => {
    const f = fixture();
    f.sightings[0].lastSeenAt = hours(71);
    expect(() => parseFwaCompoDiffFixture(f)).toThrow("chronology");
    const clean = fixture();
    clean.sightings.push(clean.sightings[0]);
    expect(buildFwaCompoDiffReport(parseFwaCompoDiffFixture(clean))).toMatchObject({
      status: "unavailable", reason: expect.stringContaining("duplicate"),
    });
  });
});
