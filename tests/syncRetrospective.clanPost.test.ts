import { ChannelType } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { formatSyncCompositionRows, serializeSyncCompositionCapture } from "../src/helper/syncCompositionCapture";
import { formatWarTargetTimingRows, type WarTargetTimingInput } from "../src/helper/warTargetTiming";
import { BotLogChannelService } from "../src/services/BotLogChannelService";
import { SyncRetrospectiveClanPostService } from "../src/services/SyncRetrospectiveClanPostService";
import { SyncRetrospectiveService } from "../src/services/SyncRetrospectiveService";

const GUILD = "111";
const syncTime = new Date("2026-12-15T11:00:00.000Z");
const warStart = new Date("2026-12-16T12:00:00.000Z");
const warEnd = new Date("2026-12-17T12:00:00.000Z");
const enabledAt = new Date("2026-12-01T00:00:00.000Z");
const now = new Date("2026-12-17T13:00:00.000Z");
const ALPHA = "#2QG2C08UU";
const BRAVO = "#2QG2C08UY";

function history(warId: number, clanTag: string, extra: Record<string, unknown> = {}) {
  return {
    warId, syncNumber: 42, matchType: "BL", clanStars: 90, expectedOutcome: null, actualOutcome: "WIN",
    prepStartTime: null, clanName: clanTag, clanTag, opponentTag: "#2PQ", warStartTime: warStart, warEndTime: warEnd,
    ...extra,
  };
}

/** Points rows carry the current-war counter, which is deliberately not the history id here. */
function point(clanTag: string, warId: number, extra: Record<string, unknown> = {}) {
  return { guildId: GUILD, clanTag, warId: String(warId), warStartTime: warStart, opponentTag: "#2PQ", syncNum: 42, ...extra };
}

function matches(row: any, where: any): boolean {
  return Object.entries(where ?? {}).every(([key, expected]: [string, any]) => {
    if (key === "OR") return expected.some((clause: any) => matches(row, clause));
    if (key === "payload") {
      return expected.path
        ? row.payload?.[expected.path[0]] === expected.equals
        : JSON.stringify(row.payload) === JSON.stringify(expected.equals);
    }
    if (key === "warHistory" || key === "guildId_warId") return true;
    if (expected instanceof Date) return row[key]?.getTime() === expected.getTime();
    if (expected?.in) return expected.in.includes(row[key]);
    if (expected?.lt || expected?.lte || expected?.gte || expected?.gt) {
      const actual = row[key] instanceof Date ? row[key].getTime() : row[key];
      if (expected.lt && !(actual < (expected.lt instanceof Date ? expected.lt.getTime() : expected.lt))) return false;
      if (expected.gt && !(actual > (expected.gt instanceof Date ? expected.gt.getTime() : expected.gt))) return false;
      if (expected.lte && !(actual <= (expected.lte instanceof Date ? expected.lte.getTime() : expected.lte))) return false;
      if (expected.gte && !(actual >= (expected.gte instanceof Date ? expected.gte.getTime() : expected.gte))) return false;
      return true;
    }
    return row[key] === expected;
  });
}

function model(rows: any[]) {
  return {
    findMany: vi.fn(async (args: any) => {
      const found = rows.filter((row) => matches(row, args?.where));
      if (args?.orderBy?.[0]?.warStartTime === "desc") found.sort((a, b) => b.warStartTime.getTime() - a.warStartTime.getTime());
      return found.slice(0, args?.take ?? found.length);
    }),
    findUnique: vi.fn(async ({ where }: any) => rows.find((row) => matches(row, where)) ?? null),
  };
}

function makeWorld() {
  const data = {
    histories: [history(501, ALPHA), history(502, BRAVO)],
    // Alpha's points id is Bravo's history id and the reverse.
    points: [point(ALPHA, 502), point(BRAVO, 501)],
    participation: [501, 502].map((warId) => ({
      guildId: GUILD, warId: String(warId), clanTag: warId === 501 ? ALPHA : BRAVO,
      playerTag: "#PY", playerName: warId === 501 ? "Alpha Member @everyone" : "Bravo Member",
      attacksUsed: 1, attacksMissed: 1, starsEarned: 3,
    })),
    evaluations: [] as any[],
    violations: [] as any[],
    events: [] as any[],
    tracked: [
      { tag: ALPHA, leaderChannelId: "901", logChannelId: "800", notifyChannelId: "801" },
      { tag: BRAVO, leaderChannelId: "902", logChannelId: "800", notifyChannelId: "801" },
    ] as any[],
    scoped: [] as any[],
    snapshots: [] as any[],
    lookups: [] as any[],
    baseSwapTracked: [] as any[],
    playerLinks: [{ playerTag: "#PY", discordUserId: "123456789012345678" }],
  };
  const syncEvent = {
    ...model(data.events),
    findFirst: vi.fn(async ({ where }: any) => data.events.find((row) => matches(row, where)) ?? null),
    create: vi.fn(async ({ data: row }: any) => {
      const identity = { guildId: row.guildId, syncTime: row.syncTime, clanTag: row.clanTag, eventType: row.eventType };
      if (data.events.some((existing) => matches(existing, identity))) throw Object.assign(new Error("unique"), { code: "P2002" });
      const created = { ...row, createdAt: new Date(now) };
      data.events.push(created);
      return created;
    }),
    updateMany: vi.fn(async ({ where, data: patch }: any) => {
      const found = data.events.filter((row) => matches(row, where));
      found.forEach((row) => Object.assign(row, patch));
      return { count: found.length };
    }),
    deleteMany: vi.fn(async ({ where }: any) => {
      const found = data.events.filter((row) => matches(row, where));
      found.forEach((row) => data.events.splice(data.events.indexOf(row), 1));
      return { count: found.length };
    }),
  };
  const db = {
    syncCycle: {
      ...model([{ guildId: GUILD, syncNumber: 42, syncTime }]),
      findUnique: vi.fn(async () => ({ syncTime })),
    },
    clanPointsSync: model(data.points),
    clanWarHistory: model(data.histories),
    syncClanReadinessSnapshot: {
      ...model(data.snapshots),
      findUnique: vi.fn(async ({ where }: any) =>
        data.snapshots.find((row) => matches(row, where.guildId_syncTime_clanTag)) ?? null),
    },
    clanWarParticipation: model(data.participation),
    warPlanComplianceEvaluation: {
      ...model(data.evaluations),
      findUnique: vi.fn(async ({ where }: any) =>
        data.evaluations.find((row) => row.warId === where.guildId_warId.warId) ?? null),
    },
    warPlanViolation: model(data.violations),
    playerLink: { findMany: vi.fn(async ({ where }: any) => data.playerLinks.filter((row) => where.playerTag.in.includes(row.playerTag))) },
    warLookup: {
      findUnique: vi.fn(async ({ where }: any) => data.lookups.find((row) => row.warId === where.warId) ?? null),
    },
    trackedMessage: model(data.baseSwapTracked),
    trackedClan: {
      findUnique: vi.fn(async ({ where }: any) => data.tracked.find((row) => row.tag === where.tag) ?? null),
    },
    trackedClanGuildConfig: {
      findUnique: vi.fn(async ({ where }: any) =>
        data.scoped.find((row) => matches(row, where.guildId_clanTag)) ?? null),
    },
    syncEvent,
  };

  const channels = new Map<string, any>();
  const addChannel = (id: string, guildId = GUILD) => {
    const channel = {
      id, guildId, type: ChannelType.GuildText,
      permissionsFor: () => ({ has: () => true }),
      send: vi.fn(async (_message: any) => ({ id: `message-${id}` })),
    };
    channels.set(id, channel);
    return channel;
  };
  const alpha = addChannel("901");
  const bravo = addChannel("902");
  const shared = addChannel("800");
  const notify = addChannel("801");
  const client = {
    user: { id: "bot" },
    guilds: { fetch: vi.fn(async () => ({ members: { me: {} }, channels: { fetch: async (id: string) => channels.get(id) ?? null } })) },
  };
  const routing = { mode: "CLAN_LEAD", enabledAt };
  const botLogs = {
    getRoutingConfigForType: vi.fn(async () => ({ routingMode: routing.mode }) as any),
    getSyncRetrospectiveEnabledAt: vi.fn(async () => routing.enabledAt),
  };
  /** A new instance stands for a process restart over the same persisted rows. */
  const service = () => new SyncRetrospectiveClanPostService(
    client as any, botLogs, new SyncRetrospectiveService(db as any), db);
  return { data, db, service, routing, addChannel, alpha, bravo, shared, notify };
}

function fieldText(channel: { send: { mock: { calls: any[][] } } }): string {
  return channel.send.mock.calls[0][0].embeds
    .flatMap((embed: any) => {
      const json = embed.toJSON();
      return [json.title, json.description, ...(json.fields ?? []).flatMap((field: any) => [field.name, field.value])];
    })
    .join("\n");
}

describe("per-clan sync retrospective delivery", () => {
  it("sends the current completed violation with its 30-day count exactly once", async () => {
    const world = makeWorld();
    const playerTag = "#PYLQ0289";
    world.data.participation.find((row) => row.warId === "501")!.playerTag = playerTag;
    world.data.playerLinks[0].playerTag = playerTag;
    world.data.histories[0].matchType = "FWA";
    world.data.evaluations.push({
      id: "evaluation-current", guildId: GUILD, warId: 501, status: "COMPLETED", matchType: "FWA",
      expectedOutcome: null, warHistory: { syncNumber: 42 },
      violations: [{ playerTag, playerNameSnapshot: "Alpha Member", actualBehavior: "#4 (2): rule breached | 82★ | 3h 12m" }],
    });
    world.data.violations.push({
      evaluationId: "evaluation-current", violationType: "strict_window", playerTag,
      playerNameSnapshot: "Alpha Member", reasonLabel: "strict window", expectedBehavior: "mirror",
      actualBehavior: "#4 (2): rule breached | 82★ | 3h 12m",
    });

    await expect(world.service().runCycle(now)).resolves.toMatchObject({ delivered: 2, failed: 0 });
    const text = fieldText(world.alpha);
    expect(text).toContain("Alpha Member `#PYLQ0289` · 1 violation/30d");
    expect(text.match(/1 violation\/30d/g)).toHaveLength(1);
    expect(text).toContain("#4 (2): rule breached | 82★ | 3h 12m");
  });

  it("posts each clan's own war to its own leader channel when war ids collide", async () => {
    const world = makeWorld();
    await expect(world.service().runCycle(now)).resolves.toMatchObject({ delivered: 2, failed: 0 });

    expect(fieldText(world.alpha)).toContain("Alpha Member");
    expect(fieldText(world.alpha)).toContain("<@123456789012345678>");
    expect(fieldText(world.alpha)).not.toContain("Bravo Member");
    expect(fieldText(world.bravo)).toContain("Bravo Member");
    expect(world.db.playerLink.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ playerTag: { in: ["#PY"] }, verificationStatus: { not: "REVOKED" } }),
    }));
    expect(world.alpha.send).toHaveBeenCalledWith(expect.objectContaining({ allowedMentions: { parse: [] } }));
    expect(world.alpha.send.mock.calls[0][0].content).toBe("Sync #42 · #2QG2C08UU");
    expect(world.shared.send).not.toHaveBeenCalled();
    expect(world.notify.send).not.toHaveBeenCalled();
  });

  it("sends one idempotent message with full attached text when all compact rows exceed the embed budget", async () => {
    const world = makeWorld();
    world.data.participation.splice(0, 1,
      ...Array.from({ length: 50 }, (_, index) => ({
        guildId: GUILD,
        warId: "501",
        clanTag: ALPHA,
        playerTag: `#P${String(index).padStart(8, "0")}`,
        playerName: `Player ${index} ${"Long evidence name ".repeat(9)}`,
        attacksUsed: 0,
        attacksMissed: index % 2 === 0 ? 2 : 1,
        starsEarned: 0,
      })),
    );

    await expect(world.service().runCycle(now)).resolves.toMatchObject({ delivered: 2, failed: 0 });
    expect(world.alpha.send).toHaveBeenCalledTimes(1);
    const payload = world.alpha.send.mock.calls[0]?.[0];
    expect(payload.allowedMentions).toEqual({ parse: [] });
    expect(payload.embeds).toHaveLength(1);
    expect(payload.files).toHaveLength(1);
    const attachment = payload.files[0].attachment.toString("utf8");
    for (let index = 0; index < 50; index += 1) {
      expect(attachment).toContain(`#P${String(index).padStart(8, "0")}`);
    }
    expect(attachment).toContain("2x missed att");
    expect(attachment).toContain("Violations");
    expect(attachment).toContain("1x missed att");
  });

  it("does not post a clan whose war match is missing or ambiguous", async () => {
    const world = makeWorld();
    world.data.histories.splice(0, 1);
    const later = new Date(warStart.getTime() + 60_000);
    world.data.points.push(point(BRAVO, 9, { warStartTime: later }));
    world.data.histories.push(history(503, BRAVO, { warStartTime: later }));
    await expect(world.service().runCycle(now)).resolves.toMatchObject({ candidates: 0, delivered: 0 });
  });

  it("requires the same opponent, war start and sync number", async () => {
    for (const mismatch of [{ opponentTag: "#2LL" }, { warStartTime: new Date(0) }, { syncNumber: 41 }]) {
      const world = makeWorld();
      Object.assign(world.data.histories[0], mismatch);
      await world.service().runCycle(now);
      expect(world.alpha.send).not.toHaveBeenCalled();
      expect(world.bravo.send).toHaveBeenCalledTimes(1);
    }
  });

  it("posts once across repeated cycles, restarts and overlapping runs", async () => {
    const world = makeWorld();
    await Promise.all([world.service().runCycle(now), world.service().runCycle(now)]);
    await world.service().runCycle(new Date(now.getTime() + 60 * 60_000));
    expect(world.alpha.send).toHaveBeenCalledTimes(1);
    expect(world.bravo.send).toHaveBeenCalledTimes(1);
  });

  it("never resends after an ambiguous send failure or a lost delivered write", async () => {
    const world = makeWorld();
    world.alpha.send.mockRejectedValueOnce(new Error("socket hang up"));
    await world.service().runCycle(now);
    await world.service().runCycle(new Date(now.getTime() + 60 * 60_000));
    expect(world.alpha.send).toHaveBeenCalledTimes(1);
    expect(world.data.events.find((row) => row.clanTag === ALPHA)?.payload.status).toBe("sending");

    const lost = makeWorld();
    const write = lost.db.syncEvent.updateMany.getMockImplementation()!;
    lost.db.syncEvent.updateMany.mockImplementation(async (args: any) => {
      if (args.data.payload.status === "delivered") throw new Error("database unavailable");
      return write(args);
    });
    await lost.service().runCycle(now);
    await lost.service().runCycle(new Date(now.getTime() + 60 * 60_000));
    expect(lost.alpha.send).toHaveBeenCalledTimes(1);
  });

  it("retries after a definite Discord rejection and after an abandoned pre-send claim", async () => {
    const rejected = makeWorld();
    rejected.alpha.send.mockRejectedValueOnce(Object.assign(new Error("Missing Access"), { status: 403 }));
    await rejected.service().runCycle(now);
    await rejected.service().runCycle(now);
    expect(rejected.alpha.send).toHaveBeenCalledTimes(2);

    const abandoned = makeWorld();
    abandoned.data.events.push({
      guildId: GUILD, syncTime, clanTag: ALPHA, eventType: "sync_retrospective:clan_post",
      createdAt: new Date(now.getTime() - 60 * 60_000), payload: { status: "claimed" },
    });
    await abandoned.service().runCycle(now);
    expect(abandoned.alpha.send).toHaveBeenCalledTimes(1);
  });

  it("stays silent when disabled, for wars ended before enablement, and in mirror mode", async () => {
    const disabled = makeWorld();
    disabled.routing.mode = "DISABLED";
    await disabled.service().runCycle(now);

    const backfill = makeWorld();
    backfill.routing.enabledAt = new Date(warEnd.getTime() + 1);
    await backfill.service().runCycle(now);

    const mirror = makeWorld();
    vi.stubEnv("POLLING_MODE", "mirror");
    try {
      await mirror.service().runCycle(now);
    } finally {
      vi.unstubAllEnvs();
    }
    for (const world of [disabled, backfill, mirror]) expect(world.alpha.send).not.toHaveBeenCalled();
  });

  it("uses no fallback for a missing, foreign or guild-overridden leader channel", async () => {
    const missing = makeWorld();
    missing.data.tracked[0].leaderChannelId = null;
    await expect(missing.service().runCycle(now)).resolves.toMatchObject({ delivered: 1, unroutable: 1 });
    expect(missing.shared.send).not.toHaveBeenCalled();
    expect(missing.notify.send).not.toHaveBeenCalled();

    const foreign = makeWorld();
    const elsewhere = foreign.addChannel("901", "999");
    await foreign.service().runCycle(now);
    expect(elsewhere.send).not.toHaveBeenCalled();

    const scoped = makeWorld();
    const local = scoped.addChannel("950");
    scoped.data.scoped.push({ guildId: GUILD, clanTag: ALPHA, leaderChannelId: "950" });
    await scoped.service().runCycle(now);
    expect(local.send).toHaveBeenCalledTimes(1);
    expect(scoped.alpha.send).not.toHaveBeenCalled();
  });

  it("waits for compliance, then reports missing evidence as unavailable rather than zero", async () => {
    const world = makeWorld();
    Object.assign(world.data.histories[0], { matchType: "FWA", expectedOutcome: "WIN" });
    world.data.evaluations.push({ id: "e1", guildId: GUILD, warId: 501, status: "PENDING", matchType: "FWA", expectedOutcome: "WIN" });
    await world.service().runCycle(now);
    expect(world.alpha.send).not.toHaveBeenCalled();

    await world.service().runCycle(new Date(warEnd.getTime() + 6 * 60 * 60_000));
    const text = fieldText(world.alpha);
    expect(text).toContain("Evaluation incomplete; violations are unknown.");
  });

  it("waits while the participation roster is incomplete", async () => {
    const world = makeWorld();
    world.data.participation.splice(0, 1);
    await expect(world.service().runCycle(now)).resolves.toMatchObject({ delivered: 1, waiting: 1 });
    expect(world.alpha.send).not.toHaveBeenCalled();
  });

  it("waits for the base-swap reaction window before posting, then retries once with persisted evidence", async () => {
    const world = makeWorld();
    const post = {
      id: "swap-a", guildId: GUILD, clanTag: ALPHA, featureType: "FWA_BASE_SWAP", status: "ACTIVE",
      messageId: "swap-a", referenceId: null, createdAt: new Date(warStart.getTime() - 60_000), expiresAt: new Date(now.getTime() + 60_000),
      metadata: {
        clanKind: "FWA", clanName: "Alpha", createdByUserId: "rep", createdAtIso: new Date(warStart.getTime() - 60_000).toISOString(),
        warId: "game-a", warStartTimeIso: warStart.toISOString(), opponentTag: "#2PQ",
        entries: [{ position: 1, playerTag: "#PY", playerName: "Alpha Member", discordUserId: "100", townhallLevel: 16, section: "war_bases", acknowledged: false }],
      },
    };
    world.data.baseSwapTracked.push(post);
    await expect(world.service().runCycle(now)).resolves.toMatchObject({ waiting: 1, delivered: 1 });
    expect(world.alpha.send).not.toHaveBeenCalled();
    expect(world.data.events.some((row) => row.clanTag === ALPHA)).toBe(false);

    post.status = "EXPIRED";
    post.expiresAt = new Date(now.getTime() - 1);
    const afterExpiry = new Date(now.getTime() + 1);
    await expect(world.service().runCycle(afterExpiry)).resolves.toMatchObject({ delivered: 1, failed: 0 });
    expect(fieldText(world.alpha)).toContain("<@100> — base-swap acknowledgment missing.");
    await world.service().runCycle(new Date(afterExpiry.getTime() + 60_000));
    expect(world.alpha.send).toHaveBeenCalledTimes(1);
  });
});

describe("war target timing", () => {
  const at = (minutes: number) => new Date(warStart.getTime() + minutes * 60_000).toISOString();
  const attack = (defenderPosition: number, stars: number, minutes: number | null) =>
    ({ defenderPosition, stars, attackSeenAt: minutes === null ? null : at(minutes), order: defenderPosition });
  /** Triples on the first `count` bases, all seen at `minutes`. */
  const triples = (count: number, minutes: number) =>
    Array.from({ length: count }, (_, index) => attack(index + 1, 3, minutes));
  function input(attacks: unknown[], extra: Partial<WarTargetTimingInput> = {}): WarTargetTimingInput {
    return {
      clanTag: ALPHA, matchType: "FWA", expectedOutcome: "LOSE", loseStyle: "TRIPLE_TOP_30", clanStars: 90,
      warStartTime: warStart, warEndTime: warEnd,
      lookupPayload: { warMeta: { clanTag: ALPHA, startTime: warStart.toISOString(), teamSize: 50 }, attacks },
      ...extra,
    };
  }

  it("counts only each base's best hit", () => {
    // Raw stars pass 90 at minute 20; best hits only reach 90 at minute 95.
    const rows = formatWarTargetTimingRows(input([...triples(29, 10), attack(1, 3, 20), attack(30, 2, 30), attack(30, 3, 95)]));
    expect(rows).toEqual(["Target: 90★ (top-30 loss)", "First seen at target 1h 35m into battle day."]);
  });

  it.each([
    ["an expected FWA win", { matchType: "FWA", expectedOutcome: "WIN" }],
    ["a BL war", { matchType: "BL", expectedOutcome: null }],
    ["a mismatched war", { matchType: "MM", expectedOutcome: null }],
  ])("reports the observed perfect time for %s without calling it a target", (_name, war) => {
    // All 150 is only held once base 50 falls at minute 95; the repeat hit adds nothing.
    const attacks = [...triples(49, 10), attack(1, 3, 20), attack(50, 2, 30), attack(50, 3, 95)];
    const rows = formatWarTargetTimingRows(input(attacks, { ...war, loseStyle: null, clanStars: 150 }));
    expect(rows).toEqual(["Perfect war · 150★ first seen 1h 35m into battle day."]);
  });

  it("keeps the perfect result when the timing evidence is insufficient", () => {
    const perfect = { expectedOutcome: "WIN", loseStyle: null, clanStars: 150 };
    const insufficient = [
      input(triples(49, 10), perfect),
      input(triples(50, 10).map((hit) => ({ ...hit, attackSeenAt: null })), perfect),
      input(triples(50, 25 * 60), perfect),
    ];
    for (const candidate of insufficient) {
      expect(formatWarTargetTimingRows(candidate)).toEqual(["Perfect war · time unavailable."]);
    }
  });

  it("claims no perfect war without a verified size or a maximum final score", () => {
    const win = { expectedOutcome: "WIN", loseStyle: null };
    const unsized = {
      warMeta: { clanTag: ALPHA, startTime: warStart.toISOString(), teamSize: null }, attacks: triples(50, 10),
    };
    for (const candidate of [
      input(triples(50, 10), { ...win, clanStars: 150, lookupPayload: unsized }),
      input(triples(50, 10), { ...win, clanStars: 150, lookupPayload: null }),
      input(triples(49, 10), { ...win, clanStars: 147 }),
    ]) {
      expect(formatWarTargetTimingRows(candidate)).toEqual(["No recorded star target for this war."]);
    }
  });

  it("shows the recorded loss target alongside a perfect finish", () => {
    expect(formatWarTargetTimingRows(input([...triples(30, 10), ...triples(50, 40).slice(30)], { clanStars: 150 })))
      .toEqual([
        "Perfect war · 150★ first seen 0h 40m into battle day.",
        "Target: 90★ (top-30 loss)",
        "First seen at target 0h 10m into battle day.",
      ]);
  });

  it("takes loss targets only from the recorded style", () => {
    const loss = (loseStyle: string | null) => formatWarTargetTimingRows(input([], { loseStyle, clanStars: 40 }))[0];
    expect(loss("TRIPLE_TOP_30")).toBe("Target: 90★ (top-30 loss)");
    expect(loss("TRADITIONAL")).toBe("Target: 100★ (traditional loss)");
    expect(loss(null)).toContain("no loss style was recorded");
  });

  it("says when timing is unavailable or the target was not reached", () => {
    const unavailable = [
      input(triples(30, 10).map((hit) => ({ ...hit, attackSeenAt: null }))),
      input(triples(29, 10)),
      input([], { lookupPayload: null }),
    ];
    for (const candidate of unavailable) {
      expect(formatWarTargetTimingRows(candidate)[1]).toContain("Timing unavailable");
    }
    expect(formatWarTargetTimingRows(input(triples(1, 10), { clanStars: 3 }))[1]).toBe("Not reached (finished at 3★).");
  });
});

describe("at-sync composition", () => {
  const clan = (weights: Array<number | null>) => ({
    base: { bucketCounts: { TH18: 1 }, resolvedTotalWeight: 150000, rosterCoverage: "complete" },
    members: weights.map((resolvedWeight) => ({ resolvedWeight, resolvedBucket: resolvedWeight ? "TH18" : null })),
  }) as any;
  const rows = (weights: Array<number | null>, deviationScore: number | null) => formatSyncCompositionRows({
    compositionCapture: serializeSyncCompositionCapture(clan(weights)),
    deviationScore,
    projectionComplete: deviationScore !== null,
  }).join("\n");

  it("labels full totals, subtotals and missing deviation", () => {
    expect(rows([150000], 4)).toContain("Total weight: 150,000\nWeight coverage: 1/1 members\nSimilar FWA lineups: n/a");
    const partial = rows([150000, null], null);
    expect(partial).toContain("Known weight subtotal: 150,000\nWeight coverage: 1/2 members");
    expect(partial).toContain("Similar FWA lineups: n/a");
    expect(partial).not.toContain("Total weight");
  });

  it("displays captured similarity including true zero, never legacy deviation", () => {
    const capture = (similarCount: number, referenceCount: number) =>
      serializeSyncCompositionCapture(clan([150000]), 9, {
        algorithmVersion: "similar-core-v1-provisional", similarCount, referenceCount,
      });
    const format = (compositionCapture: string | null) => formatSyncCompositionRows({
      compositionCapture, deviationScore: 9, projectionComplete: true,
    }).at(-1);

    expect(format(capture(0, 10))).toBe("Similar FWA lineups: 0% (0 of 10)");
    expect(format(capture(2, 10))).toBe("Similar FWA lineups: 20% (2 of 10)");
    expect(format(capture(11, 10))).toBe("Similar FWA lineups: n/a");
    expect(format(capture(1, 4))).toBe("Similar FWA lineups: n/a");
    expect(format(serializeSyncCompositionCapture(clan([150000]), 0))).toBe("Similar FWA lineups: n/a");
    expect(format("invalid")).toBe("Similar FWA lineups: n/a");
    expect(format(null)).toBe("Similar FWA lineups: n/a");
    const estimated = serializeSyncCompositionCapture(clan([150000]), 9, {
      algorithmVersion: "similar-core-v1-provisional", similarCount: 2, referenceCount: 10,
      estimated: true, missingWeightCount: 1,
      conditionalRange: { minSimilarCount: 1, maxSimilarCount: 4 },
      generationId: "generation-1", fenceToken: "fence-1", capturedAt: syncTime.toISOString(),
    });
    const estimateRows = formatSyncCompositionRows({ compositionCapture: estimated, deviationScore: 9, projectionComplete: true });
    expect(estimateRows).toContain("Similar FWA lineups: ~20% (2 of 10; range 1–4 of 10)");
    expect(estimateRows).toContain("~ is a conditional estimate from five nearby reference rosters; no weight is assigned to a player.");
    expect(format(JSON.stringify({ fwaLineupSimilarity: {
      algorithmVersion: "similar-core-v1-provisional", similarCount: 2, referenceCount: 10,
      estimated: true, missingWeightCount: 1, conditionalRange: { minSimilarCount: 1, maxSimilarCount: 4 },
    } }))).toBe("Similar FWA lineups: n/a");
    expect(format(JSON.stringify({ fwaLineupSimilarity: {
      algorithmVersion: "similar-core-v1-provisional", similarCount: 0, referenceCount: 10,
      estimated: true, missingWeightCount: 1, conditionalRange: { minSimilarCount: 1, maxSimilarCount: 4 },
      generationId: "generation-1", fenceToken: "fence-1", capturedAt: syncTime.toISOString(),
    } }))).toBe("Similar FWA lineups: n/a");
  });
});

describe("per-clan retrospective routing", () => {
  it("is off by default, limited to the leader channel, and has its own enable time", async () => {
    const store = new Map<string, string>();
    const channelService = new BotLogChannelService({
      get: async (key: string) => store.get(key) ?? null,
      set: async (key: string, value: string) => void store.set(key, value),
      delete: async (key: string) => void store.delete(key),
    } as any);
    const type = "sync-retrospective-clan";

    await expect(channelService.getRoutingConfigForType(GUILD, type)).resolves.toMatchObject({ routingMode: "DISABLED" });
    await expect(channelService.setRoutingConfigForType({ guildId: GUILD, type, routingMode: "BOT_LOG" }))
      .rejects.toThrow("INVALID_ROUTED_BOT_LOG_ROUTING");
    await channelService.setRoutingConfigForType({ guildId: GUILD, type, routingMode: "CLAN_LEAD" });
    await expect(channelService.getSyncRetrospectiveEnabledAt(GUILD, type)).resolves.toBeInstanceOf(Date);
    await expect(channelService.getSyncRetrospectiveEnabledAt(GUILD)).resolves.toBeNull();
    await channelService.setRoutingConfigForType({ guildId: GUILD, type, routingMode: "DISABLED" });
    await expect(channelService.getSyncRetrospectiveEnabledAt(GUILD, type)).resolves.toBeNull();
  });
});
