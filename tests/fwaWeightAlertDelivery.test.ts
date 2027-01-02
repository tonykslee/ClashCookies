import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dozzleLog } from "../src/helper/dozzleLogger";
import { resolveRepRoleNotificationTarget } from "../src/services/TrackedClanRepRoleSyncService";
import { FwaWeightAlertDeliveryService } from "../src/services/FwaWeightAlertDeliveryService";

const validationPrisma = vi.hoisted(() => ({
  trackedClan: { findMany: vi.fn() },
  trackedClanGuildConfig: { findMany: vi.fn() },
  autoRoleGuildConfig: { findMany: vi.fn() },
  autoRoleRule: { findMany: vi.fn() },
  autoRoleRoleExclusion: { findMany: vi.fn() },
  roster: { findMany: vi.fn() },
  clanNotifyConfig: { findMany: vi.fn() },
  ticketGuildConfig: { findMany: vi.fn() },
  ticketType: { findMany: vi.fn() },
  ticketCommand: { findMany: vi.fn() },
  scheduledSyncPost: { findMany: vi.fn() },
  $queryRaw: vi.fn(),
}));

vi.mock("../src/prisma", () => ({ prisma: validationPrisma }));

const GUILD_ID = "synthetic-primary-guild";
const OTHER_GUILD_ID = "synthetic-other-guild";
const VALID_CLAN_TAG = "#2QG2C08UP";

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.GUILD_ID;
});

function makeDb(input: {
  config?: Array<{ clanTag: string; thresholdDays: number; enabled?: boolean }>;
  catalog?: Array<{ clanTag: string; name: string | null; weightSubmitDate: Date | null }>;
  tracked?: Array<{
    tag: string;
    name: string | null;
    leaderChannelId: string | null;
    leadRoleId: string | null;
    repRoleId?: string | null;
  }>;
  scoped?: Array<{ clanTag: string; leaderChannelId: string | null; repRoleId: string | null }>;
  deliveries?: Array<{
    id: string;
    clanTag: string;
    weightSubmitDate: Date;
    status: "CLAIMED" | "SENT" | "FAILED";
    claimToken?: string | null;
    claimedAt?: Date | null;
    attemptCount?: number;
    discordMessageId?: string | null;
  }>;
}) {
  const rows: any[] = (input.deliveries ?? []).map((row) => ({
    claimToken: null,
    claimedAt: null,
    attemptCount: 0,
    discordMessageId: null,
    ...row,
  }));
  const db: any = {
    fwaWeightAlertConfig: {
      findMany: vi.fn(async () => (input.config ?? []).filter((config) => config.enabled !== false)),
    },
    fwaClanCatalog: {
      findMany: vi.fn(async () => input.catalog ?? []),
    },
    trackedClan: {
      findMany: vi.fn(async () => input.tracked ?? []),
    },
    trackedClanGuildConfig: {
      findMany: vi.fn(async () => input.scoped ?? []),
    },
    fwaWeightAlertDelivery: {
      findUnique: vi.fn(async ({ where }: any) =>
        rows.find(
          (row) =>
            row.clanTag === where.clanTag_weightSubmitDate.clanTag &&
            row.weightSubmitDate.getTime() ===
              where.clanTag_weightSubmitDate.weightSubmitDate.getTime(),
        ) ?? null,
      ),
      create: vi.fn(async ({ data }: any) => {
        const row = { id: `delivery-${rows.length + 1}`, ...data };
        rows.push(row);
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const matches = rows.filter((row) => {
          if (where.id && row.id !== where.id) return false;
          if (where.status && row.status !== where.status) return false;
          if (where.claimToken && row.claimToken !== where.claimToken) return false;
          if (!where.OR) return true;
          return where.OR.some((candidate: any) => {
            if (candidate.status !== row.status) return false;
            if (!("claimedAt" in candidate)) return true;
            if (candidate.claimedAt === null) return row.claimedAt === null;
            const cutoff = candidate.claimedAt?.lte;
            return cutoff instanceof Date && row.claimedAt instanceof Date
              ? row.claimedAt.getTime() <= cutoff.getTime()
              : false;
          });
        });
        for (const row of matches) {
          for (const [key, value] of Object.entries(data)) {
            row[key] =
              typeof value === "object" && value !== null && "increment" in value
                ? row[key] + Number((value as { increment: number }).increment)
                : value;
          }
        }
        return { count: matches.length };
      }),
    },
    $transaction: async (callback: (tx: any) => Promise<unknown>) => callback(db),
  };
  return { db, rows };
}

function makeClient(send: ReturnType<typeof vi.fn>, input: {
  channelGuildId?: string | null;
  roleId?: string;
  roleExists?: boolean;
  roleMentionable?: boolean;
} = {}) {
  const roleId = input.roleId ?? "rep-scoped";
  const channel = {
    guildId: input.channelGuildId === undefined ? GUILD_ID : input.channelGuildId,
    isTextBased: () => true,
    permissionsFor: () => ({ has: () => false }),
    send,
  };
  const guild = {
    id: GUILD_ID,
    channels: { cache: { values: () => [channel].values() } },
    roles: { cache: new Map(input.roleExists === false ? [] : [[roleId, {
      id: roleId,
      guild: { id: GUILD_ID, channels: { cache: { values: () => [channel].values() } } },
      managed: false,
      mentionable: input.roleMentionable ?? true,
      editable: true,
      permissions: { has: () => false },
    }]]) },
    members: { me: { permissions: { has: () => false } } },
  };
  return {
    channels: {
      fetch: vi.fn(async () => channel),
    },
    guilds: { cache: new Map([[GUILD_ID, guild]]) },
  } as any;
}

function seedActualValidator(input: {
  legacyRepRoleId?: string | null;
  scoped?: Array<{ clanTag: string; repRoleId: string | null; clanRoleId?: string | null; leadRoleId?: string | null; notifyRole?: string | null }>;
}) {
  validationPrisma.trackedClan.findMany.mockResolvedValue([{
    tag: VALID_CLAN_TAG,
    repRoleId: input.legacyRepRoleId ?? null,
    clanRoleId: null,
    leadRoleId: null,
    notifyRole: null,
  }]);
  validationPrisma.trackedClanGuildConfig.findMany.mockResolvedValue(input.scoped ?? []);
  for (const model of [
    validationPrisma.autoRoleGuildConfig,
    validationPrisma.autoRoleRule,
    validationPrisma.autoRoleRoleExclusion,
    validationPrisma.roster,
    validationPrisma.clanNotifyConfig,
    validationPrisma.ticketGuildConfig,
    validationPrisma.ticketType,
    validationPrisma.ticketCommand,
    validationPrisma.scheduledSyncPost,
  ]) model.findMany.mockResolvedValue([]);
  validationPrisma.$queryRaw.mockResolvedValue([]);
}

beforeEach(() => {
  process.env.GUILD_ID = GUILD_ID;
  seedActualValidator({});
});

describe("FwaWeightAlertDeliveryService", () => {
  const submittedAt = new Date("2026-01-01T00:00:00.000Z");
  const exactThreshold = new Date("2026-01-08T00:00:00.000Z");

  it("sends at the exact threshold and remains idempotent for the same date", async () => {
    const { db, rows } = makeDb({
      config: [{ clanTag: "#ABC123", thresholdDays: 7 }],
      catalog: [{ clanTag: "#ABC123", name: "Alpha", weightSubmitDate: submittedAt }],
      tracked: [{
        tag: "#ABC123",
        name: "Alpha",
        leaderChannelId: "channel-1",
        leadRoleId: "role-1",
      }],
    });
    const send = vi.fn(async () => ({ id: "message-1" }));
    const client = makeClient(send);
    const service = new FwaWeightAlertDeliveryService({
      db,
      randomUUID: () => "claim-1",
    } as any);
    const deliveryLog = vi.spyOn(dozzleLog, "info").mockImplementation(() => undefined);

    const first = await service.evaluateAndDeliver({ client, now: exactThreshold });
    const second = await service.evaluateAndDeliver({ client, now: exactThreshold });

    expect(first.counts.sentCount).toBe(1);
    expect(second.counts.alreadySentCount).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      content: expect.stringContaining("Alert threshold: **7 days**"),
      allowedMentions: { parse: [], roles: [] },
    });
    expect(rows[0].discordMessageId).toBe("message-1");
    expect(deliveryLog.mock.calls.some(([line]) =>
      String(line).includes("[fwa-weight-alert] delivery_sent clan=#ABC123 channel=channel-1 message_id=message-1"),
    )).toBe(true);
  });

  it("pings the validated clan rep role for each due weight alert, never the lead role", async () => {
    const { db } = makeDb({
      config: [
        { clanTag: "#ABC123", thresholdDays: 7 },
        { clanTag: "#XYZ789", thresholdDays: 7 },
      ],
      catalog: [
        { clanTag: "#ABC123", name: "Alpha", weightSubmitDate: submittedAt },
        { clanTag: "#XYZ789", name: "Beta", weightSubmitDate: submittedAt },
      ],
      tracked: [
        { tag: "#ABC123", name: "Alpha", leaderChannelId: "channel-a", leadRoleId: "lead-a", repRoleId: "rep-a" },
        { tag: "#XYZ789", name: "Beta", leaderChannelId: "channel-b", leadRoleId: "lead-b", repRoleId: "rep-b" },
      ],
    });
    const sent: unknown[] = [];
    const resolveRepRole = vi.fn(async (_client: unknown, input: { clanTag: string; repRoleId: string | null; guildId: string; channel: unknown }) =>
      input.repRoleId ? { ok: true as const, roleId: input.repRoleId } : { ok: false as const, reason: "rep_role_not_configured" });
    const client = {
      channels: {
        fetch: vi.fn(async (id: string) => ({
          guildId: GUILD_ID,
          isTextBased: () => true,
          send: vi.fn(async (payload: unknown) => {
            sent.push({ channelId: id, payload });
            return { id: `message-${id}` };
          }),
        })),
      },
      guilds: { cache: new Map() },
    } as any;
    const service = new FwaWeightAlertDeliveryService({
      db,
      randomUUID: (() => { let count = 0; return () => `claim-${++count}`; })(),
      resolveRepRole,
    } as any);

    const result = await service.evaluateAndDeliver({ client, now: exactThreshold });
    const repeated = await service.evaluateAndDeliver({ client, now: exactThreshold });

    expect(result.counts.sentCount).toBe(2);
    expect(repeated.counts.alreadySentCount).toBe(2);
    expect(sent).toEqual([
      { channelId: "channel-a", payload: { content: expect.stringContaining("<@&rep-a>"), allowedMentions: { parse: [], roles: ["rep-a"] } } },
      { channelId: "channel-b", payload: { content: expect.stringContaining("<@&rep-b>"), allowedMentions: { parse: [], roles: ["rep-b"] } } },
    ]);
    expect(JSON.stringify(sent)).not.toContain("lead-");
    expect(resolveRepRole).toHaveBeenNthCalledWith(1, client, expect.objectContaining({ clanTag: "#ABC123", repRoleId: "rep-a", guildId: GUILD_ID }));
    expect(resolveRepRole).toHaveBeenNthCalledWith(2, client, expect.objectContaining({ clanTag: "#XYZ789", repRoleId: "rep-b", guildId: GUILD_ID }));
    expect(db.trackedClan.findMany).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({ repRoleId: true }) }));
  });

  it("uses a scoped channel and rep role with the real validator, and stays idempotent", async () => {
    const scoped = { clanTag: VALID_CLAN_TAG, leaderChannelId: "scoped-channel", repRoleId: "rep-scoped" };
    seedActualValidator({ legacyRepRoleId: "rep-legacy", scoped: [scoped] });
    const { db } = makeDb({
      config: [{ clanTag: VALID_CLAN_TAG, thresholdDays: 7 }],
      catalog: [{ clanTag: VALID_CLAN_TAG, name: "Alpha", weightSubmitDate: submittedAt }],
      tracked: [{ tag: VALID_CLAN_TAG, name: "Alpha", leaderChannelId: "legacy-channel", leadRoleId: "lead-role", repRoleId: "rep-legacy" }],
      scoped: [scoped],
    });
    const send = vi.fn(async () => ({ id: "scoped-alert" }));
    const client = makeClient(send);
    const service = new FwaWeightAlertDeliveryService({ db, resolveRepRole: resolveRepRoleNotificationTarget } as any);
    const channel = await client.channels.fetch("scoped-channel");
    const validatedTarget = await resolveRepRoleNotificationTarget(client, {
      clanTag: VALID_CLAN_TAG, repRoleId: "rep-scoped", guildId: GUILD_ID, channel,
    });
    expect(validatedTarget).toEqual({ ok: true, roleId: "rep-scoped" });

    const first = await service.evaluateAndDeliver({ client, now: exactThreshold });
    const repeated = await service.evaluateAndDeliver({ client, now: exactThreshold });

    expect(client.channels.fetch).toHaveBeenCalledWith("scoped-channel");
    expect(client.channels.fetch).not.toHaveBeenCalledWith("legacy-channel");
    expect(first.counts.sentCount).toBe(1);
    expect(repeated.counts.alreadySentCount).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining("<@&rep-scoped>"),
      allowedMentions: { parse: [], roles: ["rep-scoped"] },
    }));
  });

  it("does not resurrect a legacy rep role after scoped role clearing", async () => {
    const scoped = { clanTag: VALID_CLAN_TAG, leaderChannelId: "scoped-channel", repRoleId: null };
    seedActualValidator({ legacyRepRoleId: "rep-legacy", scoped: [scoped] });
    const { db } = makeDb({
      config: [{ clanTag: VALID_CLAN_TAG, thresholdDays: 7 }],
      catalog: [{ clanTag: VALID_CLAN_TAG, name: "Alpha", weightSubmitDate: submittedAt }],
      tracked: [{ tag: VALID_CLAN_TAG, name: "Alpha", leaderChannelId: "legacy-channel", leadRoleId: "lead-role", repRoleId: "rep-legacy" }],
      scoped: [scoped],
    });
    const send = vi.fn(async () => ({ id: "unpinged-alert" }));
    const client = makeClient(send);
    const result = await new FwaWeightAlertDeliveryService({ db, resolveRepRole: resolveRepRoleNotificationTarget } as any)
      .evaluateAndDeliver({ client, now: exactThreshold });

    expect(result.counts.sentCount).toBe(1);
    expect(client.channels.fetch).toHaveBeenCalledWith("scoped-channel");
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.not.stringContaining("<@&"),
      allowedMentions: { parse: [], roles: [] },
    }));
  });

  it.each([
    ["wrong guild", OTHER_GUILD_ID],
    ["unknown guild", null],
  ])("does not deliver when the destination guild is %s", async (_label, channelGuildId) => {
    const scoped = { clanTag: VALID_CLAN_TAG, leaderChannelId: "scoped-channel", repRoleId: "rep-scoped" };
    seedActualValidator({ scoped: [scoped] });
    const { db, rows } = makeDb({
      config: [{ clanTag: VALID_CLAN_TAG, thresholdDays: 7 }],
      catalog: [{ clanTag: VALID_CLAN_TAG, name: "Alpha", weightSubmitDate: submittedAt }],
      tracked: [{ tag: VALID_CLAN_TAG, name: "Alpha", leaderChannelId: "legacy-channel", leadRoleId: null, repRoleId: null }],
      scoped: [scoped],
    });
    const send = vi.fn(async () => ({ id: "must-not-send" }));
    const client = makeClient(send, { channelGuildId });
    const result = await new FwaWeightAlertDeliveryService({ db, resolveRepRole: resolveRepRoleNotificationTarget } as any)
      .evaluateAndDeliver({ client, now: exactThreshold });

    expect(result.counts.failedCount).toBe(1);
    expect(send).not.toHaveBeenCalled();
    expect(rows[0].status).toBe("FAILED");
  });

  it("sends in the configured guild without a ping when the current rep role is missing", async () => {
    const scoped = { clanTag: VALID_CLAN_TAG, leaderChannelId: "scoped-channel", repRoleId: "rep-scoped" };
    seedActualValidator({ scoped: [scoped] });
    const { db } = makeDb({
      config: [{ clanTag: VALID_CLAN_TAG, thresholdDays: 7 }],
      catalog: [{ clanTag: VALID_CLAN_TAG, name: "Alpha", weightSubmitDate: submittedAt }],
      tracked: [{ tag: VALID_CLAN_TAG, name: "Alpha", leaderChannelId: "legacy-channel", leadRoleId: null, repRoleId: null }],
      scoped: [scoped],
    });
    const send = vi.fn(async () => ({ id: "unpinged-alert" }));
    const client = makeClient(send, { roleExists: false });
    const result = await new FwaWeightAlertDeliveryService({ db, resolveRepRole: resolveRepRoleNotificationTarget } as any)
      .evaluateAndDeliver({ client, now: exactThreshold });

    expect(result.counts.sentCount).toBe(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.not.stringContaining("<@&"),
      allowedMentions: { parse: [], roles: [] },
    }));
  });

  it("fails closed when no configured primary guild exists", async () => {
    delete process.env.GUILD_ID;
    const { db } = makeDb({
      config: [{ clanTag: "#ABC123", thresholdDays: 7 }],
      catalog: [{ clanTag: "#ABC123", name: "Alpha", weightSubmitDate: submittedAt }],
      tracked: [{ tag: "#ABC123", name: "Alpha", leaderChannelId: "legacy-channel", leadRoleId: null, repRoleId: "rep-legacy" }],
    });
    const send = vi.fn(async () => ({ id: "must-not-send" }));
    const result = await new FwaWeightAlertDeliveryService({ db, resolveRepRole: resolveRepRoleNotificationTarget } as any)
      .evaluateAndDeliver({ client: makeClient(send), now: exactThreshold });

    expect(result.counts.missingRoutingCount).toBe(1);
    expect(send).not.toHaveBeenCalled();
  });

  it("sends due alerts without any role mention when validation is missing, invalid, or throws", async () => {
    for (const repRoleId of [null, "invalid-rep-role", "throw-validation"] as const) {
      const { db } = makeDb({
        config: [{ clanTag: "#ABC123", thresholdDays: 7 }],
        catalog: [{ clanTag: "#ABC123", name: "Alpha", weightSubmitDate: submittedAt }],
        tracked: [{ tag: "#ABC123", name: "Alpha", leaderChannelId: "channel-1", leadRoleId: "lead-1", repRoleId }],
      });
      const send = vi.fn(async () => ({ id: "message-1" }));
      const service = new FwaWeightAlertDeliveryService({
        db,
        resolveRepRole: async () => {
          if (repRoleId === "throw-validation") throw new Error("validation failed unexpectedly");
          return { ok: false as const, reason: repRoleId ? "role_not_found" : "rep_role_not_configured" };
        },
      } as any);

      const result = await service.evaluateAndDeliver({ client: makeClient(send), now: exactThreshold });

      expect(result.counts.sentCount).toBe(1);
      expect(send).toHaveBeenCalledWith({
        content: expect.not.stringMatching(/<@&/),
        allowedMentions: { parse: [], roles: [] },
      });
    }
  });

  it("records a failed send and retries the same episode", async () => {
    const { db } = makeDb({
      config: [{ clanTag: "#ABC123", thresholdDays: 7 }],
      catalog: [{ clanTag: "#ABC123", name: "Alpha", weightSubmitDate: submittedAt }],
      tracked: [{
        tag: "#ABC123",
        name: "Alpha",
        leaderChannelId: "channel-1",
        leadRoleId: "role-1",
      }],
    });
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error("Discord unavailable"))
      .mockResolvedValueOnce({ id: "message-2" });
    const service = new FwaWeightAlertDeliveryService({
      db,
      randomUUID: (() => {
        let count = 0;
        return () => `claim-${++count}`;
      })(),
    } as any);

    const first = await service.evaluateAndDeliver({ client: makeClient(send), now: exactThreshold });
    const second = await service.evaluateAndDeliver({ client: makeClient(send), now: exactThreshold });

    expect(first.counts.failedCount).toBe(1);
    expect(second.counts.retryCount).toBe(1);
    expect(second.counts.sentCount).toBe(1);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("does not evaluate disabled or absent configuration", async () => {
    const { db, rows } = makeDb({
      config: [{ clanTag: "#ABC123", thresholdDays: 7, enabled: false }],
      catalog: [{ clanTag: "#ABC123", name: "Alpha", weightSubmitDate: submittedAt }],
      tracked: [{ tag: "#ABC123", name: "Alpha", leaderChannelId: "channel-1", leadRoleId: "role-1" }],
    });
    const send = vi.fn(async () => ({ id: "should-not-send" }));

    const result = await new FwaWeightAlertDeliveryService({ db } as any).evaluateAndDeliver({
      client: makeClient(send),
      now: exactThreshold,
    });

    expect(result.counts.evaluatedConfigCount).toBe(0);
    expect(send).not.toHaveBeenCalled();
    expect(rows).toHaveLength(0);
  });

  it("skips null, missing, and future submission dates without creating episodes", async () => {
    const { db, rows } = makeDb({
      config: [
        { clanTag: "#ABC123", thresholdDays: 7 },
        { clanTag: "#DEF456", thresholdDays: 7 },
        { clanTag: "#GHI789", thresholdDays: 7 },
      ],
      catalog: [
        { clanTag: "#ABC123", name: "Null", weightSubmitDate: null },
        { clanTag: "#GHI789", name: "Future", weightSubmitDate: new Date("2026-01-09T00:00:00.000Z") },
      ],
      tracked: [
        { tag: "#ABC123", name: "Null", leaderChannelId: "channel-1", leadRoleId: "role-1" },
        { tag: "#DEF456", name: "Missing", leaderChannelId: "channel-2", leadRoleId: "role-2" },
        { tag: "#GHI789", name: "Future", leaderChannelId: "channel-3", leadRoleId: "role-3" },
      ],
    });
    const send = vi.fn(async () => ({ id: "should-not-send" }));

    const result = await new FwaWeightAlertDeliveryService({ db } as any).evaluateAndDeliver({
      client: makeClient(send),
      now: exactThreshold,
    });

    expect(result.counts.missingDateCount).toBe(2);
    expect(result.counts.invalidDateCount).toBe(1);
    expect(send).not.toHaveBeenCalled();
    expect(rows).toHaveLength(0);
  });

  it("reports each missing routing component only for due alerts", async () => {
    const { db, rows } = makeDb({
      config: [
        { clanTag: "#ABC123", thresholdDays: 7 },
        { clanTag: "#DEF456", thresholdDays: 7 },
        { clanTag: "#GHI789", thresholdDays: 7 },
      ],
      catalog: [
        { clanTag: "#ABC123", name: "Channel Missing", weightSubmitDate: submittedAt },
        { clanTag: "#DEF456", name: "Role Missing", weightSubmitDate: submittedAt },
        { clanTag: "#GHI789", name: "Both Missing", weightSubmitDate: submittedAt },
      ],
      tracked: [
        { tag: "#ABC123", name: "Channel Missing", leaderChannelId: null, leadRoleId: "role-1" },
        { tag: "#DEF456", name: "Role Missing", leaderChannelId: "channel-2", leadRoleId: null },
        { tag: "#GHI789", name: "Both Missing", leaderChannelId: null, leadRoleId: null },
      ],
    });
    const send = vi.fn(async () => ({ id: "should-not-send" }));
    const routingLog = vi.spyOn(dozzleLog, "warn").mockImplementation(() => undefined);

    const result = await new FwaWeightAlertDeliveryService({ db } as any).evaluateAndDeliver({
      client: makeClient(send),
      now: exactThreshold,
    });

    expect(result.counts.missingRoutingCount).toBe(2);
    expect(send).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
    expect(routingLog.mock.calls.map(([line]) => line)).toEqual(expect.arrayContaining([
      "[fwa-weight-alert] routing_missing clan=#ABC123 missing=leader_channel",
      "[fwa-weight-alert] rep_role_ping_skipped clan=#DEF456 roleId=none reason=rep_role_not_configured",
      "[fwa-weight-alert] routing_missing clan=#GHI789 missing=leader_channel",
    ]));
  });

  it("does not duplicate a recent claimed episode", async () => {
    const { db, rows } = makeDb({
      config: [{ clanTag: "#ABC123", thresholdDays: 7 }],
      catalog: [{ clanTag: "#ABC123", name: "Alpha", weightSubmitDate: submittedAt }],
      tracked: [{ tag: "#ABC123", name: "Alpha", leaderChannelId: "channel-1", leadRoleId: "role-1" }],
      deliveries: [{
        id: "delivery-1",
        clanTag: "#ABC123",
        weightSubmitDate: submittedAt,
        status: "CLAIMED",
        claimToken: "existing-claim",
        claimedAt: new Date("2026-01-07T23:59:00.000Z"),
        attemptCount: 1,
      }],
    });
    const send = vi.fn(async () => ({ id: "should-not-send" }));

    const result = await new FwaWeightAlertDeliveryService({ db } as any).evaluateAndDeliver({
      client: makeClient(send),
      now: exactThreshold,
    });

    expect(result.counts.claimedRecentlyCount).toBe(1);
    expect(send).not.toHaveBeenCalled();
    expect(rows[0].status).toBe("CLAIMED");
  });

  it("reclaims stale claimed episodes and counts recovery as a retry", async () => {
    const { db, rows } = makeDb({
      config: [{ clanTag: "#ABC123", thresholdDays: 7 }],
      catalog: [{ clanTag: "#ABC123", name: "Alpha", weightSubmitDate: submittedAt }],
      tracked: [{ tag: "#ABC123", name: "Alpha", leaderChannelId: "channel-1", leadRoleId: "role-1" }],
      deliveries: [{
        id: "delivery-1",
        clanTag: "#ABC123",
        weightSubmitDate: submittedAt,
        status: "CLAIMED",
        claimToken: "stale-claim",
        claimedAt: new Date("2026-01-07T23:54:00.000Z"),
        attemptCount: 1,
      }],
    });
    const send = vi.fn(async () => ({ id: "message-reclaimed" }));

    const result = await new FwaWeightAlertDeliveryService({ db, randomUUID: () => "new-claim" } as any).evaluateAndDeliver({
      client: makeClient(send),
      now: exactThreshold,
    });

    expect(result.counts.retryCount).toBe(1);
    expect(result.counts.sentCount).toBe(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "SENT", attemptCount: 2, discordMessageId: "message-reclaimed" });
  });

  it("reclaims a claimed episode with no claim timestamp as a retry", async () => {
    const { db, rows } = makeDb({
      config: [{ clanTag: "#ABC123", thresholdDays: 7 }],
      catalog: [{ clanTag: "#ABC123", name: "Alpha", weightSubmitDate: submittedAt }],
      tracked: [{ tag: "#ABC123", name: "Alpha", leaderChannelId: "channel-1", leadRoleId: "role-1" }],
      deliveries: [{
        id: "delivery-null-claim",
        clanTag: "#ABC123",
        weightSubmitDate: submittedAt,
        status: "CLAIMED",
        claimToken: "claim-without-time",
        claimedAt: null,
        attemptCount: 2,
      }],
    });
    const send = vi.fn(async () => ({ id: "message-null-claim" }));

    const result = await new FwaWeightAlertDeliveryService({ db } as any).evaluateAndDeliver({
      client: makeClient(send),
      now: exactThreshold,
    });

    expect(result.counts.retryCount).toBe(1);
    expect(result.counts.sentCount).toBe(1);
    expect(rows[0]).toMatchObject({ status: "SENT", attemptCount: 3 });
  });

  it("keeps SENT terminal for one date and creates a new episode for a new date", async () => {
    const newSubmissionDate = new Date("2026-01-02T00:00:00.000Z");
    const { db, rows } = makeDb({
      config: [{ clanTag: "#ABC123", thresholdDays: 1 }],
      catalog: [{ clanTag: "#ABC123", name: "Alpha", weightSubmitDate: newSubmissionDate }],
      tracked: [{ tag: "#ABC123", name: "Alpha", leaderChannelId: "channel-1", leadRoleId: "role-1" }],
      deliveries: [{
        id: "delivery-old",
        clanTag: "#ABC123",
        weightSubmitDate: submittedAt,
        status: "SENT",
        claimToken: "old-claim",
        claimedAt: submittedAt,
        attemptCount: 1,
        discordMessageId: "old-message",
      }],
    });
    const send = vi.fn(async () => ({ id: "new-message" }));

    const result = await new FwaWeightAlertDeliveryService({ db } as any).evaluateAndDeliver({
      client: makeClient(send),
      now: exactThreshold,
    });

    expect(result.counts.sentCount).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(2);
    expect(rows[0].status).toBe("SENT");
    expect(rows[1]).toMatchObject({ status: "SENT", discordMessageId: "new-message" });

    const sameDateDb = makeDb({
      config: [{ clanTag: "#ABC123", thresholdDays: 1 }],
      catalog: [{ clanTag: "#ABC123", name: "Alpha", weightSubmitDate: submittedAt }],
      tracked: [{ tag: "#ABC123", name: "Alpha", leaderChannelId: "channel-1", leadRoleId: "role-1" }],
      deliveries: [{
        id: "delivery-sent",
        clanTag: "#ABC123",
        weightSubmitDate: submittedAt,
        status: "SENT",
        discordMessageId: "already-sent",
      }],
    });
    const sameDateSend = vi.fn(async () => ({ id: "should-not-send" }));
    const sameDateResult = await new FwaWeightAlertDeliveryService({ db: sameDateDb.db } as any).evaluateAndDeliver({
      client: makeClient(sameDateSend),
      now: exactThreshold,
    });
    expect(sameDateResult.counts.alreadySentCount).toBe(1);
    expect(sameDateSend).not.toHaveBeenCalled();
  });

  it("does not send when routing is incomplete or the episode is not due", async () => {
    const { db } = makeDb({
      config: [
        { clanTag: "#ABC123", thresholdDays: 7 },
        { clanTag: "#DEF456", thresholdDays: 7 },
      ],
      catalog: [
        { clanTag: "#ABC123", name: "Alpha", weightSubmitDate: submittedAt },
        { clanTag: "#DEF456", name: "Beta", weightSubmitDate: new Date("2026-01-07T00:00:00.000Z") },
      ],
      tracked: [
        { tag: "#ABC123", name: "Alpha", leaderChannelId: null, leadRoleId: "role-1" },
        { tag: "#DEF456", name: "Beta", leaderChannelId: "channel-2", leadRoleId: "role-2" },
      ],
    });
    const send = vi.fn(async () => ({ id: "message-3" }));
    const result = await new FwaWeightAlertDeliveryService({ db } as any).evaluateAndDeliver({
      client: makeClient(send),
      now: exactThreshold,
    });

    expect(result.counts.missingRoutingCount).toBe(1);
    expect(result.counts.notDueCount).toBe(1);
    expect(send).not.toHaveBeenCalled();
  });

  it("skips mirror evaluation without reading or sending", async () => {
    const { db } = makeDb({ config: [{ clanTag: "#ABC123", thresholdDays: 7 }] });
    const result = await new FwaWeightAlertDeliveryService({ db } as any).evaluateAndDeliver({
      client: makeClient(vi.fn()),
      pollingMode: "mirror",
      now: exactThreshold,
    });

    expect(result.skippedReason).toBe("mirror_or_staging");
    expect(db.fwaWeightAlertConfig.findMany).not.toHaveBeenCalled();
  });
});
