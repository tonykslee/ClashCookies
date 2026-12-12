import { describe, expect, it, vi } from "vitest";

vi.mock("../src/prisma", () => ({ prisma: {} }));
vi.mock("../src/services/TrackedMessageService", () => ({ trackedMessageService: {} }));

import {
  resolveFwaBasesCarryoverDecision,
  formatFwaBasesCarryoverDeltaSuffix,
  type FwaBasesCarryoverDeps,
} from "../src/services/fwa/FwaBasesCarryoverService";

const HOUR = 3_600_000;
const T0 = new Date("2026-12-01T00:00:00Z");
const war = (n: number, matchType = "FWA") => {
  // each war: starts n*72h after T0, ends 24h later
  const start = new Date(T0.getTime() + n * 72 * HOUR);
  return {
    warId: 100 + n,
    matchType,
    warStartTime: start,
    warEndTime: new Date(start.getTime() + 24 * HOUR),
    prepStartTime: new Date(start.getTime() - 24 * HOUR),
    opponentTag: `#VVV${["0", "2", "8", "9"][n]}`,
  };
};
const m = (tag: string, position: number | null, name = `P${tag}`) => ({ playerTag: `#${tag}`, playerName: name, position });
const base = ["PPPP", "QQQQ", "RRRR"].map((t, i) => m(t, i + 1));

function makeDeps(o: {
  history: ReturnType<typeof war>[];
  rosters?: Record<number, ReturnType<typeof m>[] | null>;
  current?: ReturnType<typeof m>[] | null;
  confirmed?: number[];
  unchecked?: number[];
  issues?: boolean;
}): FwaBasesCarryoverDeps {
  return {
    loadHistory: async () => [...o.history].reverse(), // service contract: newest first
    loadPreviousRoster: async ({ war: w }) => (o.rosters ?? {})[w.warId] ?? null,
    loadCurrentRoster: async () => (o.current === undefined ? base : o.current),
    hasFreshConfirmation: async ({ warId }) => (o.confirmed ?? []).includes(warId),
    hasExplicitUncheck: async ({ warId }) => (o.unchecked ?? []).includes(warId),
    hasUnresolvedBaseIssues: async () => Boolean(o.issues),
  };
}
const current = (n: number, matchType = "FWA") => {
  const w = war(n);
  return {
    guildId: "g1",
    clanTag: "#2PYLQ",
    warId: w.warId,
    opponentTag: w.opponentTag,
    startTime: w.warStartTime,
    matchType,
  };
};

describe("resolveFwaBasesCarryoverDecision", () => {
  it("carries forward an identical roster after a confirmed war", async () => {
    const d = await resolveFwaBasesCarryoverDecision(
      current(1),
      makeDeps({ history: [war(0)], rosters: { 100: base }, confirmed: [100] }),
    );
    expect(d).toMatchObject({ status: "carried_forward", originWarId: 100 });
  });

  it("lists only incoming players with current position/name; departures and position changes are ignored", async () => {
    const cur = [m("RRRR", 1), m("JJJJ", 2, "Newbie"), m("PPPP", 3), m("UUUU", 4, "Zed")]; // QQQQ left, PPPP/RRRR moved
    const d = await resolveFwaBasesCarryoverDecision(
      current(1),
      makeDeps({ history: [war(0)], rosters: { 100: base }, confirmed: [100], current: cur }),
    );
    expect(d.status).toBe("delta_required");
    if (d.status !== "delta_required") return;
    expect(d.incoming).toEqual([
      { playerTag: "#JJJJ", position: 2, playerName: "Newbie" },
      { playerTag: "#UUUU", position: 4, playerName: "Zed" },
    ]);
    expect(formatFwaBasesCarryoverDeltaSuffix(d.incoming)).toBe("Check new: #2 Newbie, #4 Zed");
  });

  it("departures only still carries forward", async () => {
    const d = await resolveFwaBasesCarryoverDecision(
      current(1),
      makeDeps({ history: [war(0)], rosters: { 100: base }, confirmed: [100], current: [m("PPPP", 1)] }),
    );
    expect(d.status).toBe("carried_forward");
  });

  it("compares normalized tags, not names", async () => {
    const d = await resolveFwaBasesCarryoverDecision(
      current(1),
      makeDeps({
        history: [war(0)],
        rosters: { 100: base },
        confirmed: [100],
        current: [m("pppp", 1, "Renamed"), m("QQQQ", 2, "Other"), m("RRRR", 3)],
      }),
    );
    expect(d.status).toBe("carried_forward");
  });

  it("chains consecutive carried wars to the original confirmation", async () => {
    const d = await resolveFwaBasesCarryoverDecision(
      current(2),
      makeDeps({ history: [war(0), war(1)], rosters: { 100: base, 101: base }, confirmed: [100] }),
    );
    expect(d).toMatchObject({ status: "carried_forward", originWarId: 100, carriedWarCount: 2 });
  });

  it("a delta-confirmed intervening war becomes the new anchor", async () => {
    const r1 = [...base, m("JJJJ", 4)];
    const d = await resolveFwaBasesCarryoverDecision(
      current(2),
      makeDeps({ history: [war(0), war(1)], rosters: { 100: base, 101: r1 }, confirmed: [100, 101], current: r1 }),
    );
    expect(d).toMatchObject({ status: "carried_forward", originWarId: 101 });
  });

  it("does not skip an unconfirmed intervening FWA war that added players", async () => {
    const r1 = [...base, m("JJJJ", 4)];
    const d = await resolveFwaBasesCarryoverDecision(
      current(2),
      makeDeps({ history: [war(0), war(1)], rosters: { 100: base, 101: r1 }, confirmed: [100], current: r1 }),
    );
    expect(d.status).toBe("not_eligible");
  });

  it("blocks on explicit current uncheck, prior uncheck and unresolved base issues", async () => {
    const h = { history: [war(0)], rosters: { 100: base }, confirmed: [100] };
    expect((await resolveFwaBasesCarryoverDecision(current(1), makeDeps({ ...h, unchecked: [101] }))).status).toBe("not_eligible");
    expect((await resolveFwaBasesCarryoverDecision(current(1), makeDeps({ ...h, unchecked: [100] }))).status).toBe("not_eligible");
    expect((await resolveFwaBasesCarryoverDecision(current(1), makeDeps({ ...h, issues: true }))).status).toBe("not_eligible");
  });

  it("falls back on missing/incomplete evidence", async () => {
    const h = { history: [war(0)], confirmed: [100] };
    expect((await resolveFwaBasesCarryoverDecision(current(1), makeDeps({ ...h, rosters: { 100: null } }))).status).toBe("not_eligible");
    expect((await resolveFwaBasesCarryoverDecision(current(1), makeDeps({ ...h, rosters: { 100: base }, current: null }))).status).toBe("not_eligible");
    expect((await resolveFwaBasesCarryoverDecision(current(1), makeDeps({ history: [], current: base }))).status).toBe("not_eligible");
    expect((await resolveFwaBasesCarryoverDecision(current(1), makeDeps({ ...h, rosters: { 100: [m("PPPP", 1), m("PPPP", 2)] } }))).status).toBe("not_eligible");
    expect((await resolveFwaBasesCarryoverDecision(current(1), makeDeps({ history: [war(0)], rosters: { 100: base } }))).status).toBe("not_eligible"); // never confirmed
  });

  it("falls back for non-FWA current war or incomplete identity and when stale", async () => {
    const deps = makeDeps({ history: [war(0)], rosters: { 100: base }, confirmed: [100] });
    expect((await resolveFwaBasesCarryoverDecision(current(1, "BL"), deps)).status).toBe("not_eligible");
    expect((await resolveFwaBasesCarryoverDecision({ ...current(1), warId: null }, deps)).status).toBe("not_eligible");
    const far = { ...current(1), startTime: new Date(war(0).warEndTime.getTime() + 100 * HOUR) };
    expect((await resolveFwaBasesCarryoverDecision(far, deps)).status).toBe("not_eligible");
  });

  it("bridges a BL/MM war only with reliable roster evidence", async () => {
    const h = { history: [war(0), war(1, "MM")], confirmed: [100], current: base };
    const ok = await resolveFwaBasesCarryoverDecision(
      current(2),
      makeDeps({ ...h, rosters: { 100: base, 101: base } }),
    );
    expect(ok).toMatchObject({ status: "carried_forward", originWarId: 100 });
    const bad = await resolveFwaBasesCarryoverDecision(
      current(2),
      makeDeps({ ...h, rosters: { 100: base, 101: null } }),
    );
    expect(bad.status).toBe("not_eligible");
    const unknownType = await resolveFwaBasesCarryoverDecision(
      current(2),
      makeDeps({ history: [war(0), war(1, "")], confirmed: [100], rosters: { 100: base, 101: base } }),
    );
    expect(unknownType.status).toBe("not_eligible");
  });

  it("returns not_eligible instead of throwing when evidence reads fail", async () => {
    const deps = makeDeps({ history: [war(0)] });
    deps.loadHistory = async () => {
      throw new Error("db down");
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect((await resolveFwaBasesCarryoverDecision(current(1), deps)).status).toBe("not_eligible");
    warn.mockRestore();
  });
});
