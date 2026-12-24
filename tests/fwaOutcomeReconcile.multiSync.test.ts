import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** In-memory TrackedMessage table so the real claim, refresh and finalize paths run across restarts. */
const store = vi.hoisted(() => {
  const rows: any[] = [];
  const same = (a: unknown, b: unknown) =>
    a instanceof Date && b instanceof Date
      ? a.getTime() === b.getTime()
      : JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const matches = (row: any, where: any = {}): boolean =>
    Object.entries(where).every(([key, value]: [string, any]) => {
      if (value === undefined) return true;
      if (key === "OR") return value.some((part: any) => matches(row, part));
      if (key === "AND") return [value].flat().every((part: any) => matches(row, part));
      if (key === "metadata") return same(row.metadata, value?.equals ?? value);
      if (value === null || value instanceof Date || typeof value !== "object") return same(row[key], value);
      if ("in" in value) return value.in.includes(row[key]);
      if ("not" in value) return !same(row[key], value.not);
      if ("gt" in value) return row[key] > value.gt;
      if ("lte" in value) return row[key] <= value.lte;
      return true;
    });
  const clone = (row: any) => (row ? { ...row, metadata: structuredClone(row.metadata) } : row);
  return {
    rows,
    trackedMessage: {
      findMany: async ({ where }: any = {}) => rows.filter((row) => matches(row, where)).map(clone),
      findFirst: async ({ where }: any = {}) => clone(rows.find((row) => matches(row, where))) ?? null,
      findUnique: async ({ where }: any) => clone(rows.find((row) => matches(row, where))) ?? null,
      upsert: async ({ where, create, update }: any) => {
        const row = rows.find((candidate) => matches(candidate, where));
        if (row) Object.assign(row, structuredClone(update));
        else rows.push({ id: `row-${rows.length}`, createdAt: new Date(), ...structuredClone(create) });
        return clone(row ?? rows.at(-1));
      },
      update: async ({ where, data }: any) => {
        const row = rows.find((candidate) => matches(candidate, where));
        Object.assign(row, structuredClone(data));
        return clone(row);
      },
      updateMany: async ({ where, data }: any) => {
        const found = rows.filter((row) => matches(row, where));
        found.forEach((row) => Object.assign(row, structuredClone(data)));
        return { count: found.length };
      },
    },
  };
});
const world = vi.hoisted(() => ({
  currentWar: null as any,
  liveWar: null as any,
  syncRows: [] as any[],
  otherClanWar: null as any,
  unreconciled: new Set<string>(),
}));

vi.mock("../src/prisma", () => ({
  prisma: {
    trackedMessage: store.trackedMessage,
    trackedClan: {
      findMany: async () => [
        { tag: "#PYPY", name: "Alpha", shortName: "A", clanBadge: null },
        ...(world.otherClanWar ? [{ tag: "#LYLY", name: "Beta", shortName: "B", clanBadge: null }] : []),
      ],
    },
    currentWar: {
      findMany: async () => [world.currentWar, world.otherClanWar].filter(Boolean),
      findUnique: async ({ where }: any = {}) =>
        where?.clanTag_guildId?.clanTag === "#LYLY" ? world.otherClanWar : world.currentWar,
      upsert: async () => world.currentWar,
      createMany: async () => ({ count: 0 }),
      updateMany: async () => ({ count: 0 }),
    },
    clanPointsSync: { findMany: async () => world.syncRows, findFirst: async () => null },
    syncCycle: { findMany: async () => [], findFirst: async () => null },
    scheduledSyncPost: { findMany: async () => [] },
  },
}));
vi.mock("../src/services/CoCService", () => ({
  CoCService: class {
    async getCurrentWar() {
      return world.liveWar;
    }
  },
}));
vi.mock("../src/services/WarMailLifecycleService", () => ({
  WarMailLifecycleService: class {
    async resolveStatusForCurrentWar() {
      return { status: "posted", mailStatusEmoji: "\u{1F4EC}", debug: null };
    }
  },
}));
vi.mock("../src/services/PollingModeService", () => ({
  isMirrorPollingMode: () => false,
  resolveRuntimeEnvironment: () => "test",
}));
vi.mock("../src/services/WarStartupReconciliationGate", () => ({
  warStartupReconciliationGate: {
    capture: () => ({
      isGuildWarReconciled: () => world.unreconciled.size === 0,
      isWarReconciled: (clanTag: string) => !world.unreconciled.has(clanTag.replace("#", "")),
    }),
  },
}));
vi.mock("../src/services/fwa/matchChecklistAutoPostService", () => ({
  fwaMatchChecklistAutoPostService: {
    postForSyncTrackedMessage: async () => ({ posted: 0, skipped: 1, failed: 0 }),
    postPreparationCountdownForSync: async () => ({ posted: 0, skipped: 1, failed: 0 }),
  },
}));

import { FwaMatchChecklistAutoPostSchedulerService } from "../src/services/fwa/matchChecklistAutoPostSchedulerService";
import { buildFwaMatchChecklistRenderStateForGuild } from "../src/services/FwaMatchChecklistStateService";
import { trackedMessageService } from "../src/services/TrackedMessageService";
import { publishFwaMatchChecklistMessageToChannel } from "../src/services/FwaMatchChecklistService";
import { CoCService } from "../src/services/CoCService";

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
/** 46h spacing: the previous war is still running when the next sync posts. */
const SYNC_SPACING = 46 * HOUR;
const base = Date.parse("2026-05-01T12:00:00.000Z");

const cocTime = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "");

const message = { id: "", react: vi.fn(), reactions: { cache: { values: () => [][Symbol.iterator]() } }, edit: vi.fn() };
const client = {
  channels: { fetch: async () => ({ messages: { fetch: async () => message } }) },
} as any;

type Evidence = {
  matchType: "FWA" | null;
  inferred: boolean;
  outcome: "WIN" | "LOSE" | null;
  points?: [number, number];
};

function war(index: number, evidence: Evidence) {
  const startTime = new Date(base + index * SYNC_SPACING + 23 * HOUR);
  const opponentTag = `#QQ${"PYLQG"[index]}`;
  const warId = 9000 + index;
  return {
    currentWar: {
      clanTag: "#PYPY",
      warId,
      state: "preparation",
      prepStartTime: new Date(startTime.getTime() - 23 * HOUR),
      startTime,
      endTime: new Date(startTime.getTime() + 24 * HOUR),
      opponentTag,
      opponentName: "Opponent",
      clanName: "Alpha",
      matchType: evidence.matchType,
      inferredMatchType: evidence.inferred,
      outcome: evidence.outcome,
      fwaPoints: evidence.points?.[0] ?? null,
      opponentFwaPoints: evidence.points?.[1] ?? null,
    },
    liveWar: {
      state: "preparation",
      warId,
      startTime: cocTime(startTime.getTime()),
      opponent: { tag: opponentTag, name: "Opponent" },
      clan: { name: "Alpha" },
    },
  };
}

function observe(index: number, evidence: Evidence) {
  Object.assign(world, war(index, evidence), { syncRows: [] });
}

const confirmed: Evidence = { matchType: "FWA", inferred: false, outcome: "WIN" };
const unresolved: Evidence = { matchType: null, inferred: true, outcome: null };
const noOutcome: Evidence = { matchType: "FWA", inferred: false, outcome: null };
const inferred: Evidence = { matchType: "FWA", inferred: true, outcome: "LOSE", points: [8, 9] };

function publish(index: number) {
  const syncAt = base + index * SYNC_SPACING;
  const common = { guildId: "guild-1", status: "ACTIVE", expiresAt: new Date(syncAt + 48 * HOUR) };
  store.rows.push(
    {
      ...common,
      id: `root-${index}`,
      channelId: "sync-channel",
      messageId: `sync-${index}`,
      featureType: "SYNC_TIME_POST",
      referenceId: null,
      createdAt: new Date(syncAt - HOUR),
      metadata: {
        syncEpochSeconds: syncAt / 1000,
        syncTimeIso: new Date(syncAt).toISOString(),
        roleId: "role-1",
        clans: [{ code: "A", clanTag: "#PYPY", clanName: "Alpha", emojiInline: ":a:" }],
      },
    },
    {
      ...common,
      id: `mail-${index}`,
      channelId: "checklist-channel",
      messageId: `mail-${index}`,
      featureType: "FWA_MATCH_CHECKLIST",
      referenceId: `sync-${index}`,
      createdAt: new Date(syncAt + MINUTE),
      metadata: {
        kind: "mail_checklist",
        createdByUserId: "system",
        createdAtIso: new Date(syncAt + MINUTE).toISOString(),
        rows: [{ clanTag: "#PYPY", compactCopyLine: "A" }],
      },
    },
  );
  return syncAt;
}

const post = (index: number) => store.rows.find((row) => row.messageId === `mail-${index}`);
const row = (index: number) => post(index).metadata.rows[0];

/** A new service instance per cycle: nothing but the database carries state between steps. */
async function cycleAfterRestart(index: number, at: number) {
  vi.setSystemTime(at);
  message.id = `mail-${index}`;
  await new FwaMatchChecklistAutoPostSchedulerService(client).runCycle(at);
}

describe("checklist reconciliation across consecutive syncs", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    store.rows.length = 0;
    world.otherClanWar = null;
    world.unreconciled.clear();
  });
  afterEach(() => vi.useRealTimers());

  it("converges every sync despite stale, delayed, restarted and manual evidence", async () => {
    for (const index of [0, 1, 2]) {
      const syncAt = publish(index);

      // Stale previous-war data, fully confirmed, must not close the new sync's checklist.
      if (index > 0) {
        observe(index - 1, confirmed);
        await cycleAfterRestart(index, syncAt + 20 * MINUTE);
        expect(post(index).metadata.autoRefreshCompletedAtIso ?? null).toBeNull();
      }

      observe(index, unresolved);
      await cycleAfterRestart(index, syncAt + 40 * MINUTE);
      expect(row(index)).toMatchObject({ warId: String(9000 + index), matchType: "UNKNOWN" });

      // Match type settles first, outcome more than six hours after the sync.
      observe(index, noOutcome);
      await cycleAfterRestart(index, syncAt + 2 * HOUR);
      expect(row(index)).toMatchObject({ matchType: "FWA", outcome: "UNKNOWN" });

      observe(index, inferred);
      await cycleAfterRestart(index, syncAt + 8 * HOUR);
      expect(row(index)).toMatchObject({ outcome: "LOSE", matchStateInferred: true });
      expect(post(index).metadata.autoRefreshCompletedAtIso ?? null).toBeNull();

      // Later confirmation, applied through a manual refresh.
      observe(index, confirmed);
      vi.setSystemTime(syncAt + 9 * HOUR);
      message.id = `mail-${index}`;
      const state = await buildFwaMatchChecklistRenderStateForGuild({
        cocService: new CoCService(),
        guildId: "guild-1",
        client,
        viewType: "Mail",
        syncMessageId: `sync-${index}`,
      });
      await trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
        rows: state.rows,
        scopeKey: state.scopeKey,
      });
      expect(row(index)).toMatchObject({ outcome: "WIN", matchStateInferred: false });

      await cycleAfterRestart(index, syncAt + 10 * HOUR);
      expect(post(index).metadata.autoRefreshCompletedAtIso).toBeTruthy();
    }
    // Earlier syncs keep their confirmed rows.
    expect([0, 1, 2].map((index) => row(index).outcome)).toEqual(["WIN", "WIN", "WIN"]);
  });

  it("reopens a completed checklist whose rows are only inferred", async () => {
    const syncAt = publish(0);
    observe(0, inferred);
    post(0).metadata = {
      ...post(0).metadata,
      autoRefreshCompletedAtIso: new Date(syncAt + HOUR).toISOString(),
      rows: [{ clanTag: "#PYPY", compactCopyLine: "A", matchType: "FWA", outcome: "LOSE", matchStateInferred: true }],
    };
    observe(0, confirmed);
    await cycleAfterRestart(0, syncAt + 2 * HOUR);
    expect(row(0)).toMatchObject({ outcome: "WIN", matchStateInferred: false });
  });

  /** Publishes both posts the way the scheduler does, one and two minutes after the sync. */
  async function publishBoth(index: number) {
    const syncAt = publish(index);
    store.rows.splice(store.rows.findIndex((entry) => entry.messageId === `mail-${index}`), 1);
    for (const [viewType, id, offset] of [["Mail", "mail", 1], ["Bases", "bases", 2]] as const) {
      const nowMs = syncAt + offset * MINUTE;
      vi.setSystemTime(nowMs);
      const state = await buildFwaMatchChecklistRenderStateForGuild({
        cocService: new CoCService(),
        guildId: "guild-1",
        client,
        viewType,
        syncMessageId: `sync-${index}`,
        fallbackExpiresAt: new Date(syncAt + 48 * HOUR),
        nowMs,
      });
      await publishFwaMatchChecklistMessageToChannel({
        viewType,
        channel: { send: async () => ({ ...message, id: `${id}-${index}` }) },
        guildId: "guild-1",
        channelId: "checklist-channel",
        rows: state.rows,
        clanTag: null,
        scopeKey: state.scopeKey,
        checkedClanTags: state.checkedClanTags,
        createdByUserId: "system",
        referenceId: `sync-${index}`,
        expiresAt: state.expiresAt,
      });
    }
    return syncAt;
  }

  const published = (id: string) => store.rows.find((entry) => entry.messageId === id);

  it("claims both published posts while the previous war is still ending", async () => {
    // The previous war ends ten minutes after the sync: before the first 15-minute refresh.
    const previous = war(0, confirmed);
    const syncAt = base + SYNC_SPACING;
    previous.currentWar.state = "inWar";
    previous.currentWar.endTime = new Date(syncAt + 10 * MINUTE);
    previous.currentWar.startTime = new Date(syncAt - 24 * HOUR + 10 * MINUTE);
    previous.currentWar.prepStartTime = new Date(syncAt - 47 * HOUR + 10 * MINUTE);
    previous.liveWar.state = "inWar";
    previous.liveWar.startTime = cocTime(previous.currentWar.startTime.getTime());
    Object.assign(world, previous, { syncRows: [] });
    await publishBoth(1);

    observe(1, confirmed);
    await cycleAfterRestart(1, syncAt + 30 * MINUTE);
    expect(published("mail-1").metadata.autoRefreshLastAttemptAtIso).toBeTruthy();
    expect(published("bases-1").metadata.autoRefreshLastAttemptAtIso).toBeTruthy();
    expect(published("mail-1").metadata.rows[0]).toMatchObject({ warId: "9001", outcome: "WIN" });
  });

  it("claims both posts while another clan is not reconciled, holding only its row", async () => {
    observe(0, unresolved);
    world.otherClanWar = { ...war(0, unresolved).currentWar, clanTag: "#LYLY", clanName: "Beta" };
    const syncAt = await publishBoth(0);
    const heldRow = published("mail-0").metadata.rows.find((entry: any) => entry.clanTag === "#LYLY");
    expect(heldRow).toMatchObject({ warId: 9000, matchType: "UNKNOWN" });

    // Beta's live war can never be read after a restart, so the guild as a whole stays unreconciled.
    world.unreconciled.add("LYLY");
    observe(0, confirmed);
    world.otherClanWar = { ...world.otherClanWar, matchType: "FWA", inferredMatchType: false, outcome: "LOSE" };
    await cycleAfterRestart(0, syncAt + 30 * MINUTE);

    for (const id of ["mail-0", "bases-0"]) {
      expect(published(id).metadata.autoRefreshLastAttemptAtIso).toBeTruthy();
      expect(published(id).metadata.autoRefreshCompletedAtIso ?? null).toBeNull();
    }
    const rows = published("mail-0").metadata.rows;
    expect(rows.find((entry: any) => entry.clanTag === "#PYPY")).toMatchObject({ outcome: "WIN" });
    expect(rows.find((entry: any) => entry.clanTag === "#LYLY")).toMatchObject({ ...heldRow, warId: "9000" });
  });
});
