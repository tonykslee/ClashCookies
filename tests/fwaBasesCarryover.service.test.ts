import { describe, expect, it, vi } from "vitest";

vi.mock("../src/prisma", () => ({ prisma: {} }));
vi.mock("../src/services/TrackedMessageService", () => ({ trackedMessageService: {} }));

import {
  buildFwaBasesIncomingDetailLines,
  chunkFwaBasesIncomingLines,
  formatFwaBasesIncomingSuffix,
  matchesHistoricalCompletion,
  resolveFwaBasesCheckDecision,
  type FwaBasesCheckDeps,
} from "../src/services/fwa/FwaBasesCarryoverService";
import { computeFwaRosterDigest } from "../src/services/fwa/FwaBasesRosterEvidence";

const HOUR = 3_600_000;
const T0 = new Date("2026-12-01T00:00:00Z");
const CLAN = "#2PYLQ";
const ALPHABET = "PYLQGRJCUV0289";
const tag = (n: number) => `#${[3, 2, 1, 0].map((i) => ALPHABET[Math.floor(n / ALPHABET.length ** i) % ALPHABET.length]).join("")}`;
const m = (n: number, position: number | null = n + 1, name = `P${n}`) => ({ playerTag: tag(n), playerName: name, position });
const base = [0, 1, 2].map((n) => m(n));
const opp = (n: number) => `#VVV${ALPHABET[n % ALPHABET.length]}`;

/** Wars every 72h, 24h long; internal ClanWarHistory.warId deliberately differs from game war ids. */
const war = (n: number, matchType = "FWA") => {
  const start = new Date(T0.getTime() + n * 72 * HOUR);
  return {
    warId: 50 + n, // internal id
    syncNumber: 100 + n,
    matchType,
    warStartTime: start,
    warEndTime: new Date(start.getTime() + 24 * HOUR),
    prepStartTime: new Date(start.getTime() - 24 * HOUR),
    opponentTag: opp(n),
  };
};
const gameId = (n: number) => String(7000 + n);

const completionRow = (n: number, opts: { reviewed?: string[] | null; status?: string; checked?: boolean; gameWarId?: string } = {}) => ({
  messageId: `c${n}`,
  status: opts.status ?? "ACTIVE",
  metadata: {
    kind: "bases_completion" as const,
    createdByUserId: "u1",
    createdAtIso: "2026-12-01T00:00:00Z",
    clanTag: CLAN,
    clanName: null,
    checked: opts.checked ?? true,
    warId: opts.gameWarId ?? gameId(n),
    opponentTag: opp(n),
    warStartTimeIso: war(n).warStartTime.toISOString(),
    reviewedRosterTags: opts.reviewed === undefined ? base.map((p) => p.playerTag) : opts.reviewed,
  },
});

function makeDeps(o: {
  wars: number[]; // history war indexes ascending (anchor first)
  types?: Record<number, string>;
  rosters?: Record<number, ReturnType<typeof m>[] | null>;
  current?: ReturnType<typeof m>[] | null;
  currentSync?: number | null;
  rows?: ReturnType<typeof completionRow>[];
  issues?: boolean;
  currentThrows?: boolean;
}): FwaBasesCheckDeps {
  return {
    loadCurrentRoster: async () => {
      if (o.currentThrows) throw new Error("db down");
      const members = o.current === undefined ? base : o.current;
      return members ? { members, syncNumber: o.currentSync === undefined ? 100 + o.wars[o.wars.length - 1] + 1 : o.currentSync, digest: computeFwaRosterDigest(members.map((p) => p.playerTag)) } : null;
    },
    listCompletionRows: async () => o.rows ?? [completionRow(o.wars[0])],
    loadHistorySince: async ({ from }) =>
      o.wars.map((n) => ({ ...war(n, o.types?.[n] ?? "FWA") })).filter((w) => w.warStartTime >= from),
    loadGameWarIds: async () =>
      o.wars.map((n) => ({ startMs: war(n).warStartTime.getTime(), opponentTag: opp(n), warId: gameId(n) })),
    loadPreviousRoster: async ({ war: w }) => {
      const n = (w.warId as number) - 50;
      const roster = (o.rosters ?? {})[n];
      return roster === undefined ? base : roster;
    },
    hasUnresolvedBaseIssues: async () => Boolean(o.issues),
  };
}

const current = (n: number, matchType = "FWA") => ({
  guildId: "g1",
  clanTag: CLAN,
  warId: 7000 + n,
  opponentTag: opp(n),
  startTime: war(n).warStartTime,
  matchType,
});

describe("resolveFwaBasesCheckDecision", () => {
  it("carries forward an identical roster; names/positions never matter", async () => {
    const renamed = [m(0, 3, "Renamed"), m(1, 1), m(2, 2)];
    const d = await resolveFwaBasesCheckDecision(current(1), null, makeDeps({ wars: [0], current: renamed }));
    expect(d).toMatchObject({ status: "carried_forward", originWarId: 50 });
  });

  it("#2252: a confirmation recorded on an intervening BL/MM war never hides the FWA anchor", async () => {
    for (const type of ["BL", "MM"]) {
      const deps = makeDeps({ wars: [0, 1], types: { 1: type }, rows: [completionRow(1), completionRow(0)] });
      const d = await resolveFwaBasesCheckDecision(current(2), null, deps);
      expect(d).toMatchObject({ status: "carried_forward", originWarId: 50, carriedWarCount: 1 });
    }
    // Without an earlier FWA confirmation, a BL confirmation alone still cannot anchor carryover.
    const onlyBl = await resolveFwaBasesCheckDecision(
      current(1),
      null,
      makeDeps({ wars: [0], types: { 0: "BL" } }),
    );
    expect(onlyBl.status).toBe("not_eligible");
  });

  it("lists exactly the incoming players; departures and position-only changes are ignored", async () => {
    const cur = [m(2, 1), m(20, 2, "Newbie"), m(0, 3), m(21, 4, "Zed")];
    const d = await resolveFwaBasesCheckDecision(current(1), null, makeDeps({ wars: [0], current: cur }));
    expect(d.status).toBe("delta_required");
    if (d.status !== "delta_required") return;
    expect(d.incoming.map((p) => [p.position, p.playerName])).toEqual([[2, "Newbie"], [4, "Zed"]]);
    expect(formatFwaBasesIncomingSuffix(d.incoming)).toBe("Check new: #2 Newbie, #4 Zed");
    const departures = await resolveFwaBasesCheckDecision(current(1), null, makeDeps({ wars: [0], current: [m(0, 1)] }));
    expect(departures.status).toBe("carried_forward");
  });

  it("correlates historical completions by exact start/opponent despite different internal and game war ids", async () => {
    // Internal history id (50) differs from the game id stored in the completion (7000).
    const d = await resolveFwaBasesCheckDecision(current(1), null, makeDeps({ wars: [0] }));
    expect(d.status).toBe("carried_forward");
    // A completion whose persisted game id contradicts canonical correlation is rejected.
    const bad = await resolveFwaBasesCheckDecision(
      current(1),
      null,
      makeDeps({ wars: [0], rows: [completionRow(0, { gameWarId: "9999" })] }),
    );
    expect(bad.status).toBe("not_eligible");
    // A legacy alias without a persisted game id still matches by exact clan/start/opponent.
    expect(
      matchesHistoricalCompletion(
        { ...completionRow(0).metadata, warId: null },
        { clanTag: CLAN, startTime: war(0).warStartTime, opponentTag: opp(0), gameWarIds: [gameId(0)] },
      ),
    ).toBe(true);
    // Sync-only rows (no war identity) are never broadened into a match.
    expect(
      matchesHistoricalCompletion(
        { ...completionRow(0).metadata, warId: null, warStartTimeIso: null, opponentTag: null },
        { clanTag: CLAN, startTime: war(0).warStartTime, opponentTag: opp(0), gameWarIds: [] },
      ),
    ).toBe(false);
  });

  it("keeps a chain valid across more than eight consecutive carried wars", async () => {
    const wars = Array.from({ length: 12 }, (_, i) => i);
    const d = await resolveFwaBasesCheckDecision(current(12), null, makeDeps({ wars }));
    expect(d).toMatchObject({ status: "carried_forward", originWarId: 50, carriedWarCount: 12 });
  });

  it("breaks on non-consecutive sync numbers instead of using a wall-clock gap", async () => {
    expect((await resolveFwaBasesCheckDecision(current(1), null, makeDeps({ wars: [0], currentSync: 150 }))).status).toBe("not_eligible");
    expect((await resolveFwaBasesCheckDecision(current(1), null, makeDeps({ wars: [0], currentSync: null }))).status).toBe("not_eligible");
    // A long calendar gap with consecutive syncs is still contiguous.
    const longGap = { ...current(1), startTime: new Date(war(0).warEndTime.getTime() + 20 * 24 * HOUR) };
    expect((await resolveFwaBasesCheckDecision(longGap, null, makeDeps({ wars: [0] }))).status).toBe("carried_forward");
  });

  it("a final anchor roster containing unreviewed late joiners requires a full check", async () => {
    const reviewed = [...base, m(20)];
    const rows = [completionRow(1, { reviewed: reviewed.map((p) => p.playerTag) })];
    // War 1 final roster also contains m(21), who joined after the confirmation.
    const d = await resolveFwaBasesCheckDecision(
      current(2),
      null,
      makeDeps({ wars: [1], rows, rosters: { 1: [...reviewed, m(21, 5, "Late")] }, current: [...reviewed, m(21, 5, "Late")] }),
    );
    expect(d).toMatchObject({ status: "not_eligible", reason: "anchor_final_roster_not_reviewed" });
  });

  it("uses the anchor's canonical final roster as baseline: an absent-then-returning member is a delta", async () => {
    const reviewed = [...base, m(20)];
    const rows = [completionRow(1, { reviewed: reviewed.map((p) => p.playerTag) })];
    // m(20) was reviewed but left before war 1 ended; they return for war 2.
    const d = await resolveFwaBasesCheckDecision(
      current(2),
      null,
      makeDeps({ wars: [1], rows, rosters: { 1: base }, current: reviewed }),
    );
    expect(d.status).toBe("delta_required");
    if (d.status === "delta_required") expect(d.incoming.map((p) => p.playerTag)).toEqual([m(20).playerTag]);
  });

  it("requires the anchor's canonical final roster evidence", async () => {
    const reviewed = [...base];
    const rows = [completionRow(1, { reviewed: reviewed.map((p) => p.playerTag) })];
    const d = await resolveFwaBasesCheckDecision(
      current(2),
      null,
      makeDeps({ wars: [1], rows, rosters: { 1: null as any }, current: reviewed }),
    );
    expect(d).toMatchObject({ status: "not_eligible", reason: "anchor_final_roster_unavailable" });
  });

  it("a roster-bound completion is never confirmed without valid roster evidence", async () => {
    const reviewed = base.map((p) => p.playerTag);
    const completion = { metadata: { ...completionRow(1, { reviewed }).metadata } } as any;
    const missing = await resolveFwaBasesCheckDecision(current(1), completion, makeDeps({ wars: [], current: null as any }));
    expect(missing).toMatchObject({ status: "not_eligible", reason: "roster_bound_evidence_unavailable" });
    const failing = await resolveFwaBasesCheckDecision(current(1), completion, {
      ...makeDeps({ wars: [] }),
      loadCurrentRoster: async () => {
        throw new Error("db down");
      },
    });
    expect(failing.status).toBe("evidence_error");
    // Legacy own-war acknowledgements keep their meaning without any roster evidence.
    const legacy = { metadata: { ...completion.metadata, reviewedRosterTags: undefined } } as any;
    expect((await resolveFwaBasesCheckDecision(current(1), legacy, makeDeps({ wars: [], current: null as any }))).status).toBe("confirmed");
  });

  it("does not skip an unconfirmed intervening FWA war that added players", async () => {
    const r1 = [...base, m(20)];
    const d = await resolveFwaBasesCheckDecision(
      current(2),
      null,
      makeDeps({ wars: [0, 1], rosters: { 1: r1 }, current: r1 }),
    );
    expect(d).toMatchObject({ status: "not_eligible", reason: "unconfirmed_intervening_fwa_war" });
  });

  it("a legacy confirmation without a reviewed roster cannot anchor carryover", async () => {
    const d = await resolveFwaBasesCheckDecision(
      current(1),
      null,
      makeDeps({ wars: [0], rows: [completionRow(0, { reviewed: null })] }),
    );
    expect(d).toMatchObject({ status: "not_eligible", reason: "no_reviewed_confirmation" });
  });

  it("covers a current confirmation only for the roster it reviewed", async () => {
    const reviewedRow = completionRow(1);
    const covered = await resolveFwaBasesCheckDecision(current(1), reviewedRow, makeDeps({ wars: [0], current: base }));
    expect(covered.status).toBe("confirmed");
    const grown = [...base, m(30, 4, "AfterConfirm")];
    const d = await resolveFwaBasesCheckDecision(current(1), reviewedRow, makeDeps({ wars: [0], current: grown }));
    expect(d).toMatchObject({ status: "delta_required", basis: "reviewed_confirmation" });
    // Legacy confirmations (no reviewed roster) keep their prior meaning.
    const legacy = completionRow(1, { reviewed: null });
    expect((await resolveFwaBasesCheckDecision(current(1), legacy, makeDeps({ wars: [0], current: grown }))).status).toBe("confirmed");
  });

  it("blocks on explicit current/prior uncheck and on unresolved base issues", async () => {
    const unchecked = (n: number) => completionRow(n, { status: "REPLACED", checked: false, reviewed: null });
    const currentUnchecked = await resolveFwaBasesCheckDecision(
      current(1), null, makeDeps({ wars: [0], rows: [completionRow(0), unchecked(1)] }),
    );
    expect(currentUnchecked).toMatchObject({ status: "not_eligible", reason: "explicit_uncheck" });
    const midChain = await resolveFwaBasesCheckDecision(
      current(2), null, makeDeps({ wars: [0, 1], rows: [completionRow(0), unchecked(1)] }),
    );
    expect(midChain).toMatchObject({ status: "not_eligible", reason: "explicit_uncheck_in_chain" });
    const issues = await resolveFwaBasesCheckDecision(current(1), null, makeDeps({ wars: [0], issues: true }));
    expect(issues).toMatchObject({ status: "not_eligible", reason: "unresolved_base_issues" });
  });

  it("falls back on missing/incomplete evidence and unknown match types", async () => {
    const check = async (o: Parameters<typeof makeDeps>[0]) =>
      (await resolveFwaBasesCheckDecision(current(2), null, makeDeps(o))).status;
    expect(await check({ wars: [0, 1], rosters: { 1: null } })).toBe("not_eligible");
    expect(await check({ wars: [0, 1], current: null })).toBe("not_eligible");
    expect(await check({ wars: [0, 1], rosters: { 1: [m(0), m(0)] } })).toBe("not_eligible");
    expect(await check({ wars: [0, 1], types: { 1: "" } })).toBe("not_eligible");
    expect(await check({ wars: [0], rows: [] })).toBe("not_eligible");
  });

  it("bridges BL/MM wars only with reliable roster evidence", async () => {
    const ok = await resolveFwaBasesCheckDecision(current(2), null, makeDeps({ wars: [0, 1], types: { 1: "MM" } }));
    expect(ok).toMatchObject({ status: "carried_forward", originWarId: 50 });
    const bad = await resolveFwaBasesCheckDecision(
      current(2), null, makeDeps({ wars: [0, 1], types: { 1: "BL" }, rosters: { 1: null } }),
    );
    expect(bad.status).toBe("not_eligible");
  });

  it("reports evidence read failures distinctly (never as a silent full check)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const d = await resolveFwaBasesCheckDecision(current(1), null, makeDeps({ wars: [0], currentThrows: true }));
    expect(d).toEqual({ status: "evidence_error", reason: "evidence_read_failed" });
    warn.mockRestore();
  });

  it("non-FWA or incomplete current identity is not applicable", async () => {
    expect((await resolveFwaBasesCheckDecision(current(1, "BL"), null, makeDeps({ wars: [0] }))).status).toBe("not_eligible");
    expect((await resolveFwaBasesCheckDecision({ ...current(1), warId: null }, null, makeDeps({ wars: [0] }))).status).toBe("not_eligible");
    expect((await resolveFwaBasesCheckDecision(current(1, "BL"), completionRow(1), makeDeps({ wars: [0] }))).status).toBe("confirmed");
  });
});

describe("incoming-player presentation", () => {
  it("never drops a player: >12 incoming get a count row plus full untruncated detail lines", () => {
    const incoming = Array.from({ length: 30 }, (_, i) => ({ playerTag: tag(i), position: i + 1, playerName: `Player${i}` }));
    expect(formatFwaBasesIncomingSuffix(incoming)).toBe("Check 30 new players (see New players)");
    const lines = buildFwaBasesIncomingDetailLines(incoming);
    expect(lines).toHaveLength(30);
    const chunks = chunkFwaBasesIncomingLines([{ title: "Alpha", lines }]);
    expect(chunks.every((chunk) => chunk.length <= 2000)).toBe(true);
    for (const player of incoming) expect(chunks.join("\n")).toContain(`#${player.position} ${player.playerName} (${player.playerTag})`);
  });

  it("splits very large lists across several Discord-safe chunks without loss", () => {
    const lines = Array.from({ length: 400 }, (_, i) => `#${i + 1} ${"N".repeat(15)} (${tag(i)})`);
    const chunks = chunkFwaBasesIncomingLines([{ title: "Big", lines }, { title: "Second", lines: ["#1 X (#PPPP)"] }]);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= 2000)).toBe(true);
    expect(chunks.join("\n").match(/^- #/gm)).toHaveLength(401);
  });

  it("escapes markdown/mention characters in player names", () => {
    const [line] = buildFwaBasesIncomingDetailLines([{ playerTag: "#PPPP", position: 1, playerName: "@everyone *x*" }]);
    expect(line).toContain("\\@everyone \\*x\\*");
  });
});
