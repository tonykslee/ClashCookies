import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, any>;
const db = vi.hoisted(() => ({
  trackedMessage: [] as Row[],
  clanWarHistory: [] as Row[],
  clanPointsSync: [] as Row[],
  clanWarParticipation: [] as Row[],
  currentWar: [] as Row[],
  roster: [] as Row[],
  warAttacks: [] as Row[],
}));

const eq = (value: unknown, cond: any): boolean => {
  if (cond === undefined) return true;
  if (cond && typeof cond === "object" && !(cond instanceof Date)) {
    if ("equals" in cond) return String(value ?? "").toLowerCase() === String(cond.equals).toLowerCase();
    if ("in" in cond) return cond.in.includes(value);
    if ("not" in cond) return value !== cond.not;
    if ("startsWith" in cond) return String(value ?? "").startsWith(cond.startsWith);
    if ("gte" in cond || "lt" in cond) {
      const t = (value as Date).getTime();
      return (!("gte" in cond) || t >= cond.gte.getTime()) && (!("lt" in cond) || t < cond.lt.getTime());
    }
  }
  if (cond instanceof Date) return value instanceof Date && value.getTime() === cond.getTime();
  return value === cond;
};
const matches = (row: Row, where: Row = {}): boolean =>
  Object.entries(where).every(([key, cond]) =>
    key === "OR" ? (cond as Row[]).some((sub) => matches(row, sub)) : eq(row[key], cond),
  );

vi.mock("../src/prisma", () => ({
  prisma: {
    trackedMessage: {
      findUnique: async ({ where }: any) => db.trackedMessage.find((r) => r.messageId === where.messageId) ?? null,
      findMany: async ({ where, orderBy, take }: any) => {
        let rows = db.trackedMessage.filter((r) => matches(r, where));
        if (orderBy) rows = [...rows].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
        return take ? rows.slice(0, take) : rows;
      },
      create: async ({ data }: any) => {
        const row = { id: `tm-${db.trackedMessage.length}`, createdAt: new Date(), updatedAt: new Date(), ...data };
        db.trackedMessage.push(row);
        return row;
      },
      updateMany: async ({ where, data }: any) => {
        const rows = db.trackedMessage.filter((r) => matches(r, where));
        rows.forEach((r) => Object.assign(r, data, { updatedAt: new Date() }));
        return { count: rows.length };
      },
    },
    clanWarHistory: { findMany: async ({ where }: any) => db.clanWarHistory.filter((r) => matches(r, where)).sort((a, b) => a.warStartTime - b.warStartTime) },
    clanPointsSync: { findMany: async ({ where }: any) => db.clanPointsSync.filter((r) => matches(r, where)) },
    clanWarParticipation: { findMany: async ({ where }: any) => db.clanWarParticipation.filter((r) => matches(r, where)) },
    currentWar: { findFirst: async ({ where }: any) => db.currentWar.find((r) => matches(r, where)) ?? null },
    fwaTrackedClanWarRosterCurrent: {
      findFirst: async ({ where }: any) => db.roster.find((r) => matches(r, where)) ?? null,
    },
    warAttacks: { findMany: async ({ where }: any) => db.warAttacks.filter((r) => matches(r, where)) },
  },
}));

// The canonical archive-completeness validator has its own suite; here it reports complete when participation exists.
vi.mock("../src/services/war-events/history", () => ({
  WarEventHistoryService: class {
    async isWarEndArchiveComplete(input: any) {
      return db.clanWarParticipation.some((r) => r.warId === String(input.warId) && r.guildId === input.guildId);
    }
  },
}));

import { trackedMessageService } from "../src/services/TrackedMessageService";
import {
  resolveFwaBasesCheckDecision,
  type FwaBasesCheckWar,
} from "../src/services/fwa/FwaBasesCarryoverService";

const HOUR = 3_600_000;
const T0 = new Date("2026-12-01T00:00:00Z");
const CLAN = "#2PYLQ";
const GUILD = "g1";
const ALPHABET = "PYLQGRJCUV0289";
const tag = (n: number) => `#${[3, 2, 1, 0].map((i) => ALPHABET[Math.floor(n / ALPHABET.length ** i) % ALPHABET.length]).join("")}`;
const opp = (n: number) => `#VVV${ALPHABET[n % ALPHABET.length]}`;
const start = (n: number) => new Date(T0.getTime() + n * 72 * HOUR);
const gameWarId = (n: number) => 7000 + n; // CurrentWar/WarAttacks id
const internalWarId = (n: number) => 50 + n; // ClanWarHistory/ClanWarParticipation id

function seedEndedWar(n: number, players: number[], matchType = "FWA") {
  db.clanWarHistory.push({
    warId: internalWarId(n),
    syncNumber: 100 + n,
    matchType,
    warStartTime: start(n),
    warEndTime: new Date(start(n).getTime() + 24 * HOUR),
    prepStartTime: new Date(start(n).getTime() - 24 * HOUR),
    clanTag: CLAN,
    opponentTag: opp(n),
  });
  db.clanPointsSync.push({ guildId: GUILD, clanTag: CLAN, warStartTime: start(n), opponentTag: opp(n), warId: String(gameWarId(n)), syncNum: 100 + n, needsValidation: false });
  for (const p of players) {
    db.clanWarParticipation.push({
      guildId: GUILD, warId: String(internalWarId(n)), clanTag: CLAN, playerTag: tag(p),
      playerName: `P${p}`, playerPosition: p + 1, warStartTime: start(n),
    });
  }
}

function seedCurrentWar(n: number, players: Array<{ n: number; name?: string }>) {
  const observedAt = new Date(start(n).getTime() - 12 * HOUR);
  db.currentWar.length = 0;
  db.currentWar.push({
    guildId: GUILD, clanTag: CLAN, warId: gameWarId(n), startTime: start(n),
    prepStartTime: new Date(start(n).getTime() - 24 * HOUR), state: "preparation",
    teamSize: players.length, syncNumber: 100 + n, syncNum: null, opponentTag: opp(n), updatedAt: observedAt,
  });
  db.clanPointsSync = db.clanPointsSync.filter((r) => r.warStartTime.getTime() !== start(n).getTime());
  db.clanPointsSync.push({ guildId: GUILD, clanTag: CLAN, warStartTime: start(n), opponentTag: opp(n), warId: String(gameWarId(n)), syncNum: 100 + n, needsValidation: false });
  db.roster.length = 0;
  db.roster.push({
    clanTag: CLAN, sourceWarId: gameWarId(n), sourceWarStartTime: start(n), sourceWarState: "preparation",
    opponentTag: opp(n), rosterSize: players.length, observedAt,
    members: players.map((p, i) => ({ playerTag: tag(p.n), playerName: p.name ?? `P${p.n}`, position: i + 1 })),
  });
}

const currentWarInput = (n: number): FwaBasesCheckWar => ({
  guildId: GUILD, clanTag: CLAN, warId: gameWarId(n), opponentTag: opp(n),
  prepStartTime: new Date(start(n).getTime() - 24 * HOUR), startTime: start(n), matchType: "FWA",
});

/** Real persistence adapter: what the command and reaction flows both call. */
async function confirm(n: number, actor: string, reviewed: number[] | null) {
  return trackedMessageService.setFwaMatchChecklistBasesCompletion({
    guildId: GUILD, channelId: "c1", createdByUserId: actor, clanTag: CLAN,
    warId: gameWarId(n), warStartTime: start(n), opponentTag: opp(n),
    checked: true, completionActorUserId: actor,
    reviewedRosterTags: reviewed ? reviewed.map(tag) : null,
  });
}
const uncheck = (n: number) =>
  trackedMessageService.setFwaMatchChecklistBasesCompletion({
    guildId: GUILD, channelId: "c1", createdByUserId: "u9", clanTag: CLAN,
    warId: gameWarId(n), warStartTime: start(n), opponentTag: opp(n), checked: false,
  });
const completionFor = (n: number) =>
  trackedMessageService.findLatestFwaMatchChecklistBasesCompletionForClan({
    guildId: GUILD, clanTag: CLAN, warId: gameWarId(n), warStartTime: start(n), opponentTag: opp(n),
  });
const decide = async (n: number) => resolveFwaBasesCheckDecision(currentWarInput(n), await completionFor(n));

beforeEach(() => {
  Object.values(db).forEach((table) => (table.length = 0));
  vi.spyOn(console, "debug").mockImplementation(() => undefined);
});

const roster = [0, 1, 2, 3];

describe("Bases carryover over real persistence adapters", () => {
  it("anchors on a human confirmation stored with its reviewed roster, then carries across differing internal/game war ids", async () => {
    seedCurrentWar(0, roster.map((n) => ({ n })));
    const first = await confirm(0, "leader-1", roster);
    expect(first).toMatchObject({ persisted: true, transition: "COMMITTED", committedByUserId: "leader-1" });
    seedEndedWar(0, roster);
    seedCurrentWar(1, roster.map((n) => ({ n })));
    const carried = await decide(1);
    expect(carried).toMatchObject({ status: "carried_forward", originWarId: internalWarId(0) });
    expect(await decide(1)).toEqual(carried); // Recovery is derived from persisted rows after restart.
    // Carryover never fabricates a completion row or attribution.
    expect(await completionFor(1)).toBeNull();
    expect(db.trackedMessage).toHaveLength(1);
  });

  it("reconciles late archive and roster evidence into carry-forward and incoming-player state", async () => {
    seedCurrentWar(0, roster.map((n) => ({ n })));
    await confirm(0, "leader-1", roster);
    seedCurrentWar(1, roster.map((n) => ({ n })));

    // The current war identity and match type stay fixed while the prior canonical archive is absent.
    expect(await decide(1)).toMatchObject({ status: "not_eligible" });

    seedEndedWar(0, roster);
    expect(await decide(1)).toMatchObject({ status: "carried_forward", originWarId: internalWarId(0) });

    const lateJoiner = 50;
    seedCurrentWar(1, [...roster, lateJoiner].map((n) => ({ n, name: `Name${n}` })));
    const changed = await decide(1);
    expect(changed).toMatchObject({ status: "delta_required", basis: "carried_baseline" });
    if (changed.status === "delta_required") {
      expect(changed.incoming).toEqual([
        { playerTag: tag(lateJoiner), playerName: `Name${lateJoiner}`, position: roster.length + 1 },
      ]);
    }
  });

  it("uses exact persisted CoC lineup rows for carry-forward and incoming deltas after the schedule window", async () => {
    seedCurrentWar(0, roster.map((n) => ({ n })));
    await confirm(0, "leader-1", roster);
    seedEndedWar(0, roster);
    seedCurrentWar(1, roster.map((n) => ({ n })));
    db.roster.length = 0;
    const observedAt = new Date();
    db.warAttacks = roster.map((n, index) => ({
      warId: gameWarId(1), clanTag: CLAN, opponentClanTag: opp(1), warStartTime: start(1),
      warState: "inWar", playerTag: tag(n), playerName: `P${n}`, playerPosition: index + 1,
      attackOrder: 0, updatedAt: observedAt,
    }));
    expect(await decide(1)).toMatchObject({ status: "carried_forward", originWarId: internalWarId(0) });

    const lateJoiner = 50;
    db.warAttacks.push({
      warId: gameWarId(1), clanTag: CLAN, opponentClanTag: opp(1), warStartTime: start(1),
      warState: "inWar", playerTag: tag(lateJoiner), playerName: "Late joiner", playerPosition: 5,
      attackOrder: 0, updatedAt: observedAt,
    });
    db.currentWar[0].teamSize = 5;
    const changed = await decide(1);
    expect(changed).toMatchObject({ status: "delta_required", basis: "carried_baseline" });
    if (changed.status === "delta_required") {
      expect(changed.incoming).toEqual([{ playerTag: tag(lateJoiner), playerName: "Late joiner", position: 5 }]);
    }
  });

  it("remains reliable across more than eight consecutive carried wars (restart-safe: derived from rows only)", async () => {
    seedCurrentWar(0, roster.map((n) => ({ n })));
    await confirm(0, "leader-1", roster);
    for (let n = 0; n < 11; n++) seedEndedWar(n, roster);
    seedCurrentWar(11, roster.map((n) => ({ n })));
    const first = await decide(11);
    const second = await decide(11); // "after refresh/restart": identical result, no hidden state
    expect(first).toMatchObject({ status: "carried_forward", carriedWarCount: 11 });
    expect(second).toEqual(first);
  });

  it("lists more than twelve incoming players with correct positions and names, then a reviewed confirmation clears them", async () => {
    seedCurrentWar(0, roster.map((n) => ({ n })));
    await confirm(0, "leader-1", roster);
    seedEndedWar(0, roster);
    const incoming = Array.from({ length: 15 }, (_, i) => 100 + i);
    seedCurrentWar(1, [...roster, ...incoming].map((n) => ({ n, name: `Name${n}` })));
    const d = await decide(1);
    expect(d.status).toBe("delta_required");
    if (d.status !== "delta_required") return;
    expect(d.incoming).toHaveLength(15);
    expect(d.incoming[0]).toMatchObject({ position: 5, playerName: "Name100", playerTag: tag(100) });
    // Delta confirmation (reviewed = current roster) establishes eligibility for the next war.
    await confirm(1, "leader-2", [...roster, ...incoming]);
    seedEndedWar(1, [...roster, ...incoming]);
    seedCurrentWar(2, [...roster, ...incoming].map((n) => ({ n })));
    expect(await decide(2)).toMatchObject({ status: "carried_forward", originWarId: internalWarId(1) });
  });

  it("roster change after confirmation requires review of the newcomers; later review extends coverage without changing the original actor", async () => {
    seedCurrentWar(0, roster.map((n) => ({ n })));
    await confirm(0, "leader-1", roster);
    seedCurrentWar(0, [...roster, 50].map((n) => ({ n, name: "Late" })));
    expect(await decide(0)).toMatchObject({ status: "delta_required", basis: "reviewed_confirmation" });
    const again = await confirm(0, "leader-2", [...roster, 50]);
    expect(again).toMatchObject({ persisted: true, transition: "ALREADY_COMPLETED", committedByUserId: "leader-1" });
    expect(await decide(0)).toMatchObject({ status: "confirmed" });
    const stored = (await completionFor(0))!.metadata;
    expect(stored.checkedByUserId).toBe("leader-1");
    expect(stored.reviewedRosterTags).toContain(tag(50));
    expect(stored.reviewedRosterUpdates).toEqual([
      expect.objectContaining({ userId: "leader-2", addedTags: [tag(50)] }),
    ]);
  });

  it("players who joined after the confirmation are not silently carried into the next war", async () => {
    seedCurrentWar(0, roster.map((n) => ({ n })));
    await confirm(0, "leader-1", roster);
    seedEndedWar(0, [...roster, 60]); // 60 joined after the review and finished the war unreviewed
    seedCurrentWar(1, [...roster, 60].map((n) => ({ n, name: "Joiner" })));
    expect(await decide(1)).toMatchObject({ status: "not_eligible", reason: "anchor_final_roster_not_reviewed" });
  });

  it("a reviewed-then-departed member who returns is a delta, not carried", async () => {
    seedCurrentWar(0, roster.map((n) => ({ n })));
    await confirm(0, "leader-1", roster);
    seedEndedWar(0, roster.slice(0, 3)); // player 3 left before the war ended
    seedCurrentWar(1, roster.map((n) => ({ n, name: `P${n}` })));
    const d = await decide(1);
    expect(d.status).toBe("delta_required");
    if (d.status === "delta_required") expect(d.incoming.map((p) => p.playerTag)).toEqual([tag(3)]);
  });

  it("a roster-bound confirmation with missing/contradictory current evidence is unverified; legacy stays own-war", async () => {
    seedCurrentWar(0, roster.map((n) => ({ n })));
    await confirm(0, "leader-1", roster);
    db.roster[0].opponentTag = opp(5); // contradictory opponent identity
    expect(await decide(0)).toMatchObject({ status: "not_eligible", reason: "roster_bound_evidence_unavailable" });
    db.roster.length = 0; // missing
    expect(await decide(0)).toMatchObject({ status: "not_eligible", reason: "roster_bound_evidence_unavailable" });
    // A legacy confirmation (no reviewed roster) for its own war is unchanged.
    await confirm(3, "leader-1", null);
    expect(await resolveFwaBasesCheckDecision(currentWarInput(3), await completionFor(3))).toMatchObject({ status: "confirmed" });
  });

  it("current-war identity requires the selected CurrentWar opponent and canonical same-war sync", async () => {
    seedCurrentWar(0, roster.map((n) => ({ n })));
    await confirm(0, "leader-1", roster);
    seedEndedWar(0, roster);
    seedCurrentWar(1, roster.map((n) => ({ n })));
    expect((await decide(1)).status).toBe("carried_forward");
    // A raw CurrentWar.syncNumber alone is not evidence: without a validated same-war sync row, continuity is unproven.
    db.clanPointsSync = db.clanPointsSync.filter((r) => r.warStartTime.getTime() !== start(1).getTime());
    db.currentWar[0].syncNumber = 101;
    expect(await decide(1)).toMatchObject({ status: "not_eligible", reason: "sync_continuity_unproven" });
    // A needs-validation row is not canonical either.
    seedCurrentWar(1, roster.map((n) => ({ n })));
    db.clanPointsSync.find((r) => r.warStartTime.getTime() === start(1).getTime())!.needsValidation = true;
    expect((await decide(1)).status).toBe("not_eligible");
    // The selected CurrentWar row must carry the exact opponent being decided.
    seedCurrentWar(1, roster.map((n) => ({ n })));
    db.currentWar[0].opponentTag = opp(9);
    expect((await decide(1)).status).toBe("not_eligible");
  });

  it("reviewed-roster extensions are compare-and-swap guarded and report honest results", async () => {
    seedCurrentWar(0, roster.map((n) => ({ n })));
    await confirm(0, "leader-1", roster);
    const row = db.trackedMessage[0];
    const original = db.trackedMessage[0].updatedAt;
    // Simulate a concurrent writer bumping the row version once between our read and our write.
    const realFind = row;
    let bumped = false;
    const prismaMod = await import("../src/prisma");
    const spy = vi.spyOn((prismaMod as any).prisma.trackedMessage, "updateMany").mockImplementation(async (args: any) => {
      if (!bumped && args?.data?.metadata?.reviewedRosterTags) {
        bumped = true;
        realFind.metadata = {
          ...realFind.metadata,
          reviewedRosterTags: [...realFind.metadata.reviewedRosterTags, tag(70)],
        };
        realFind.updatedAt = new Date(original.getTime() + 1000);
        return { count: 0 };
      }
      spy.mockRestore();
      return (prismaMod as any).prisma.trackedMessage.updateMany(args);
    });
    const res = await confirm(0, "leader-2", [...roster, 50]);
    expect(res).toMatchObject({ persisted: true, transition: "ALREADY_COMPLETED", committedByUserId: "leader-1" });
    const stored = (await completionFor(0))!.metadata;
    // Neither writer's reviewed tags are lost.
    expect(stored.reviewedRosterTags).toEqual(expect.arrayContaining([tag(50), tag(70)]));
  });

  it("an explicit uncheck of the current or an intervening war prevents carryover", async () => {
    seedCurrentWar(0, roster.map((n) => ({ n })));
    await confirm(0, "leader-1", roster);
    seedEndedWar(0, roster);
    seedEndedWar(1, roster);
    seedCurrentWar(2, roster.map((n) => ({ n })));
    expect((await decide(2)).status).toBe("carried_forward");
    await uncheck(1); // creates a cleared marker for the intervening war
    expect(await decide(2)).toMatchObject({ status: "not_eligible", reason: "explicit_uncheck_in_chain" });
    await uncheck(2);
    expect(await decide(2)).toMatchObject({ status: "not_eligible", reason: "explicit_uncheck" });
  });

  it("an expired base-swap post with unresolved issues is not proof of resolution", async () => {
    seedCurrentWar(0, roster.map((n) => ({ n })));
    await confirm(0, "leader-1", roster);
    seedEndedWar(0, roster);
    seedCurrentWar(1, roster.map((n) => ({ n })));
    const swap = (status: string, acknowledged: boolean, createdAt: Date) =>
      db.trackedMessage.push({
        id: `swap-${status}-${acknowledged}`, guildId: GUILD, channelId: "c1", messageId: `swap-${status}-${acknowledged}`,
        featureType: "FWA_BASE_SWAP", status, clanTag: CLAN, createdAt, updatedAt: createdAt,
        expiresAt: new Date(createdAt.getTime() + HOUR), // long expired
        metadata: {
          clanKind: "FWA", clanName: "A", createdByUserId: "u", createdAtIso: createdAt.toISOString(), swapReminder: false,
          entries: [{ position: 1, playerTag: tag(0), playerName: "P0", discordUserId: null, townhallLevel: 16, section: "base_errors", acknowledged }],
        },
      });
    swap("COMPLETED", true, new Date(start(0).getTime() - 20 * HOUR));
    expect((await decide(1)).status).toBe("carried_forward"); // resolved posts do not block
    swap("EXPIRED", false, new Date(start(0).getTime() + 2 * HOUR));
    expect(await decide(1)).toMatchObject({ status: "not_eligible", reason: "unresolved_base_issues" });
  });

  it("a legacy confirmation (no reviewed roster) cannot anchor carryover but still suppresses its own war", async () => {
    seedCurrentWar(0, roster.map((n) => ({ n })));
    await confirm(0, "leader-1", null);
    expect(await decide(0)).toMatchObject({ status: "confirmed" });
    seedEndedWar(0, roster);
    seedCurrentWar(1, roster.map((n) => ({ n })));
    expect(await decide(1)).toMatchObject({ status: "not_eligible", reason: "no_reviewed_confirmation" });
  });

  it("stale or incomplete current-roster evidence falls back to the full check", async () => {
    seedCurrentWar(0, roster.map((n) => ({ n })));
    await confirm(0, "leader-1", roster);
    seedEndedWar(0, roster);
    seedCurrentWar(1, roster.map((n) => ({ n })));
    db.roster[0].observedAt = new Date(start(1).getTime() - 10 * 24 * HOUR); // observed before this war's prep
    expect(await decide(1)).toMatchObject({ status: "not_eligible", reason: "current_roster_unavailable" });
    seedCurrentWar(1, roster.map((n) => ({ n })));
    db.roster[0].rosterSize = 9; // declared size contradicts member rows
    expect((await decide(1)).status).toBe("not_eligible");
    seedCurrentWar(1, roster.map((n) => ({ n })));
    db.roster[0].sourceWarStartTime = start(0); // stale snapshot of the previous war
    expect((await decide(1)).status).toBe("not_eligible");
  });
});
