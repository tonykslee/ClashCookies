import { describe, expect, it, vi } from "vitest";
import {
  captureFwaMatchupSighting,
  decideSightingAction,
  deriveSightingCandidate,
  isFwaMatchupCaptureEnabled,
} from "../src/services/fwa-feeds/FwaMatchupSightingService";

const ON = { FWA_MATCHUP_CAPTURE_ENABLED: "true" } as NodeJS.ProcessEnv;
const t = (hours: number) => new Date(Date.UTC(2026, 11, 12, 0, 0, 0) + hours * 3_600_000);

type Row = Record<string, any>;

function fakeDb(input: { catalog?: Row[]; registry?: Row[] } = {}) {
  const rows: Row[] = [];
  let seq = 0;
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    fwaMatchupSighting: {
      findFirst: vi.fn(async ({ where }: any) => {
        const mine = rows
          .filter((row) => row.clanTag === where.clanTag)
          .sort((a, b) => b.firstSeenAt - a.firstSeenAt || b.id.localeCompare(a.id));
        return mine[0] ? { ...mine[0] } : null;
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const row = rows.find((candidate) => candidate.id === where.id)!;
        for (const [key, value] of Object.entries(data)) {
          row[key] =
            value && typeof value === "object" && "increment" in (value as object)
              ? row[key] + (value as any).increment
              : value;
        }
        return row;
      }),
      create: vi.fn(async ({ data }: any) => {
        rows.push({ id: `s${String(++seq).padStart(3, "0")}`, sealedAt: null, sealReason: null, ...data });
        return rows[rows.length - 1];
      }),
    },
    fwaClanCatalog: { findMany: vi.fn(async () => input.catalog ?? []) },
    blacklistClan: { findMany: vi.fn(async () => input.registry ?? []) },
  };
  return { rows, tx, runner: { $transaction: async (cb: any) => cb(tx) } as any };
}

function evidence(opponents: string[] = ["#PPP1"], structuralStatus = "VERIFIED") {
  return {
    contractVersion: "war-members-source-v2",
    exactWarBindingStatus: "UNAVAILABLE",
    observedOpponentTags: opponents,
    structuralStatus,
  } as any;
}

function observation(id = "obs1", overrides: Row = {}) {
  return { observationId: id, memberRowCount: 50, rosterCompletenessStatus: "COMPLETE", ...overrides } as any;
}

async function fetchOnce(
  db: ReturnType<typeof fakeDb>,
  at: number,
  options: { opponents?: string[]; obs?: string; previous?: number | null; env?: NodeJS.ProcessEnv; obsOverrides?: Row; structural?: string } = {},
) {
  return captureFwaMatchupSighting(
    db.runner,
    {
      clanTag: "#CLAN1",
      now: t(at),
      previousFetchAt: options.previous === undefined ? null : options.previous === null ? null : t(options.previous),
      evidence: evidence(options.opponents, options.structural),
      observation: observation(options.obs, options.obsOverrides),
    },
    { env: options.env ?? ON, isActiveRuntime: () => true },
  );
}

describe("FWA matchup sighting capture", () => {
  it("is disabled unless explicitly enabled and never writes while disabled", async () => {
    expect(isFwaMatchupCaptureEnabled({} as any)).toBe(false);
    expect(isFwaMatchupCaptureEnabled({ FWA_MATCHUP_CAPTURE_ENABLED: "false" } as any)).toBe(false);
    expect(isFwaMatchupCaptureEnabled({ FWA_MATCHUP_CAPTURE_ENABLED: "TRUE" } as any)).toBe(true);
    const db = fakeDb();
    const outcome = await fetchOnce(db, 0, { env: {} as any });
    expect(outcome).toEqual({ status: "SKIPPED", reason: "DISABLED" });
    expect(db.rows).toHaveLength(0);
    expect(db.tx.$executeRaw).not.toHaveBeenCalled();
  });

  it("writes nothing on a mirror runtime", async () => {
    const db = fakeDb();
    const outcome = await captureFwaMatchupSighting(
      db.runner,
      { clanTag: "#CLAN1", now: t(0), previousFetchAt: null, evidence: evidence(), observation: observation() },
      { env: ON, isActiveRuntime: () => false },
    );
    expect(outcome).toEqual({ status: "SKIPPED", reason: "MIRROR_MODE" });
    expect(db.rows).toHaveLength(0);
  });

  it("repeated identical fetches extend one row and record the largest gap", async () => {
    const db = fakeDb();
    await fetchOnce(db, 0);
    await fetchOnce(db, 18, { previous: 0 });
    await fetchOnce(db, 40, { previous: 18 });
    expect(db.rows).toHaveLength(1);
    expect(db.rows[0]).toMatchObject({ fetchCount: 3, maxGapSeconds: 22 * 3600, sealedAt: null });
    expect(db.rows[0].firstSeenAt).toEqual(t(0));
    expect(db.rows[0].lastSeenAt).toEqual(t(40));
  });

  it("does not double count a replayed or out-of-order sync clock", async () => {
    const db = fakeDb();
    await fetchOnce(db, 5);
    expect(await fetchOnce(db, 5, { previous: 5 })).toEqual({ status: "NOOP", reason: "NOT_NEWER" });
    expect(await fetchOnce(db, 2, { previous: 5 })).toEqual({ status: "NOOP", reason: "NOT_NEWER" });
    expect(db.rows).toHaveLength(1);
    expect(db.rows[0].fetchCount).toBe(1);
  });

  it("a changed opponent, then a return to the first, gives three rows (A, B, A)", async () => {
    const db = fakeDb();
    await fetchOnce(db, 0, { opponents: ["#AAA"] });
    await fetchOnce(db, 10, { opponents: ["#BBB"], previous: 0 });
    await fetchOnce(db, 20, { opponents: ["#AAA"], previous: 10 });
    expect(db.rows.map((row) => row.opponentTag)).toEqual(["#AAA", "#BBB", "#AAA"]);
    expect(db.rows.map((row) => row.sealReason)).toEqual(["OPPONENT_CHANGED", "OPPONENT_CHANGED", null]);
  });

  it("a roster change during the same war inserts a second sighting sealed as ROSTER_CHANGED", async () => {
    const db = fakeDb();
    await fetchOnce(db, 0, { obs: "obs1" });
    const outcome = await fetchOnce(db, 12, { obs: "obs2", previous: 0 });
    expect(outcome).toEqual({ status: "INSERTED", sealedPrevious: "ROSTER_CHANGED" });
    expect(db.rows.map((row) => [row.observationId, row.sealReason])).toEqual([
      ["obs1", "ROSTER_CHANGED"],
      ["obs2", null],
    ]);
  });

  it("a fetch with no opponent seals the run so a later identical matchup is a new row", async () => {
    const db = fakeDb();
    await fetchOnce(db, 0);
    expect(await fetchOnce(db, 24, { opponents: [], previous: 0 })).toEqual({ status: "SEALED", sealReason: "NO_OPPONENT" });
    expect(db.rows).toHaveLength(1);
    await fetchOnce(db, 48, { previous: 24 });
    expect(db.rows).toHaveLength(2);
    expect(db.rows[0].sealReason).toBe("NO_OPPONENT");
    expect(db.rows[1].sealReason).toBeNull();
  });

  it("conflicting opponents or an unsound roster write nothing new and seal an open run", async () => {
    const db = fakeDb();
    expect(await fetchOnce(db, 0, { opponents: ["#A", "#B"] })).toEqual({ status: "NOOP", reason: "NO_OPEN_RUN" });
    expect(db.rows).toHaveLength(0);
    await fetchOnce(db, 1);
    expect(await fetchOnce(db, 2, { opponents: ["#A", "#B"], previous: 1 })).toEqual({ status: "SEALED", sealReason: "OPPONENT_CONFLICT" });
    await fetchOnce(db, 3, { previous: 2 });
    expect(await fetchOnce(db, 4, { previous: 3, obsOverrides: { rosterCompletenessStatus: "CONFLICTING" } })).toEqual({ status: "SEALED", sealReason: "UNSOUND_ROSTER" });
    expect(db.rows).toHaveLength(2);
  });

  it("a successful fetch that was not captured between two captures breaks continuity instead of extending", async () => {
    const db = fakeDb();
    await fetchOnce(db, 0);
    // The sync state says this clan was last fetched successfully at hour 30, but nothing was captured then
    // (capture disabled, restart or a failed capture), so hour 48 cannot be called a continuation of hour 0.
    const outcome = await fetchOnce(db, 48, { previous: 30 });
    expect(outcome).toEqual({ status: "INSERTED", sealedPrevious: "UNCAPTURED_FETCH" });
    expect(db.rows[0]).toMatchObject({ fetchCount: 1, sealReason: "UNCAPTURED_FETCH" });
    expect(db.rows[1].previousFetchAt).toEqual(t(30));
  });

  it("a silent period with no fetches is not split but is recorded as a gap", async () => {
    const db = fakeDb();
    await fetchOnce(db, 0);
    await fetchOnce(db, 200, { previous: 0 });
    expect(db.rows).toHaveLength(1);
    expect(db.rows[0].maxGapSeconds).toBe(200 * 3600);
  });

  it("captures TH19-weight, missing-weight and non-catalog opponents with provenance, and never rewrites it", async () => {
    const db = fakeDb({
      catalog: [{ clanTag: "#CLAN1", estimatedWeight: 9_000_000, weightSubmitDate: t(-72) }],
      registry: [{ clanTag: "#PPP1", active: true, sourceLabel: "leader", firstSeenAt: t(-500) }],
    });
    await fetchOnce(db, 0, { obsOverrides: { rosterCompletenessStatus: "INCOMPLETE" } });
    expect(db.rows[0]).toMatchObject({
      clanInCatalog: true,
      clanCatalogEstimatedWeight: 9_000_000,
      clanCatalogWeightSubmitDate: t(-72),
      opponentInCatalog: false,
      opponentRegistryStatus: "ACTIVE",
      opponentRegistrySource: "leader",
      exactWarBindingStatus: "UNAVAILABLE",
      captureSchemaVersion: "matchup-sighting-v1",
    });
    const before = { ...db.rows[0] };
    // Later catalog and registry changes arrive; an extension must leave first-sighting facts alone.
    db.tx.fwaClanCatalog.findMany.mockResolvedValue([{ clanTag: "#CLAN1", estimatedWeight: 1, weightSubmitDate: t(100) }]);
    await fetchOnce(db, 10, { previous: 0 });
    expect(db.tx.fwaMatchupSighting.update).toHaveBeenLastCalledWith({
      where: { id: before.id },
      data: { lastSeenAt: t(10), fetchCount: { increment: 1 }, maxGapSeconds: 10 * 3600 },
    });
    for (const key of ["clanCatalogEstimatedWeight", "clanCatalogWeightSubmitDate", "opponentRegistryStatus", "opponentInCatalog", "observationId", "firstSeenAt", "previousFetchAt"]) {
      expect(db.rows[0][key]).toEqual((before as any)[key]);
    }
  });

  it("a replayed clock before a seal writes nothing", async () => {
    const db = fakeDb();
    await fetchOnce(db, 1);
    expect(await fetchOnce(db, 3, { opponents: [], previous: 1 })).toEqual({ status: "SEALED", sealReason: "NO_OPPONENT" });
    const snapshot = JSON.stringify(db.rows);
    expect(await fetchOnce(db, 2, { previous: 1 })).toEqual({ status: "NOOP", reason: "NOT_NEWER" });
    expect(await fetchOnce(db, 3, { previous: 1 })).toEqual({ status: "NOOP", reason: "NOT_NEWER" });
    expect(db.rows).toHaveLength(1);
    expect(JSON.stringify(db.rows)).toBe(snapshot);
  });

  it("serializes per clan with an advisory lock", async () => {
    const db = fakeDb();
    await fetchOnce(db, 0);
    expect(db.tx.$executeRaw).toHaveBeenCalledTimes(1);
  });
});

describe("sighting decisions", () => {
  const latest = (over: Row = {}) => ({
    id: "s1",
    opponentTag: "#PPP1",
    observationId: "obs1",
    lastSeenAt: t(0),
    maxGapSeconds: 0,
    sealedAt: null,
    ...over,
  });
  const usable = (over: Row = {}) => ({ kind: "USABLE" as const, opponentTag: "#PPP1", observationId: "obs1", ...over });

  it("starts after a sealed run even when opponent and roster are identical", () => {
    expect(
      decideSightingAction({ latest: latest({ sealedAt: t(1), lastSeenAt: t(0) }), candidate: usable(), now: t(2), previousFetchAt: t(1) }),
    ).toEqual({ action: "INSERT", sealPrevious: null });
  });

  it("rejects a stale clock against the seal as well as lastSeenAt", () => {
    // Seen at hour 1, then sealed by a fetch at hour 3. A replay at hour 2 happened before the known seal.
    const sealed = latest({ lastSeenAt: t(1), sealedAt: t(3), sealReason: "NO_OPPONENT" });
    for (const replay of [2, 3]) {
      expect(
        decideSightingAction({ latest: sealed, candidate: usable(), now: t(replay), previousFetchAt: t(1) }),
      ).toEqual({ action: "NOOP", reason: "NOT_NEWER" });
    }
    expect(
      decideSightingAction({ latest: sealed, candidate: usable(), now: t(4), previousFetchAt: t(3) }),
    ).toEqual({ action: "INSERT", sealPrevious: null });
  });

  it("derives candidates conservatively", () => {
    const base = { clanTag: "#CLAN1", evidence: { observedOpponentTags: ["#PPP1"], structuralStatus: "VERIFIED" } as any, observation: observation() };
    expect(deriveSightingCandidate(base)).toEqual({ kind: "USABLE", opponentTag: "#PPP1", observationId: "obs1" });
    expect(deriveSightingCandidate({ ...base, evidence: { ...base.evidence, observedOpponentTags: ["#CLAN1"] } })).toMatchObject({ reason: "OPPONENT_CONFLICT" });
    expect(deriveSightingCandidate({ ...base, observation: observation("o", { memberRowCount: 0 }) })).toMatchObject({ reason: "NO_OPPONENT" });
    expect(deriveSightingCandidate({ ...base, evidence: { ...base.evidence, structuralStatus: "CONFLICTING" } })).toMatchObject({ reason: "UNSOUND_ROSTER" });
  });
});
