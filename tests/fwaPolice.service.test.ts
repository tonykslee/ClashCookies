import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  trackedClan: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
  },
  trackedClanGuildConfig: { findUnique: vi.fn(), findMany: vi.fn(), upsert: vi.fn() },
  currentWar: {
    findFirst: vi.fn(),
  },
  clanWarPlan: {
    findFirst: vi.fn(),
  },
  fwaPoliceHandledViolation: {
    create: vi.fn(),
    update: vi.fn(),
  },
  warAttacks: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
  },
}));

const playerLinkServiceMock = vi.hoisted(() => ({
  listPlayerLinksForClanMembers: vi.fn(),
}));

const botLogServiceMock = vi.hoisted(() => ({
  getChannelId: vi.fn(),
  getRoutingConfigForType: vi.fn(),
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

vi.mock("../src/services/PlayerLinkService", async () => {
  const actual = await vi.importActual("../src/services/PlayerLinkService");
  return {
    ...actual,
    listPlayerLinksForClanMembers:
      playerLinkServiceMock.listPlayerLinksForClanMembers,
  };
});

vi.mock("../src/services/BotLogChannelService", () => ({
  BotLogChannelService: vi.fn().mockImplementation(() => ({
    getChannelId: botLogServiceMock.getChannelId,
    getRoutingConfigForType: botLogServiceMock.getRoutingConfigForType,
  })),
}));

import { FwaPoliceService } from "../src/services/FwaPoliceService";
import { classifyFwaPoliceViolation } from "../src/services/FwaPoliceTemplateCatalog";
import {
  TRADITIONAL_STRICT_MIRROR_CLEANUP_REASON,
  TRADITIONAL_UNCLEARED_MIRROR_AFTER_OPEN_REASON,
  WIN_UNCLEARED_MIRROR_AFTER_OPEN_REASON,
} from "../src/services/war-events/core";

function buildIssue(overrides?: Record<string, unknown>) {
  return {
    playerTag: "#P2YLC8R0",
    playerName: "Player One",
    playerPosition: 1,
    ruleType: "not_following_plan",
    expectedBehavior: "Mirror triple in strict window.",
    actualBehavior: "#14 (★ ★ ★) : tripled non-mirror in strict window",
    reasonLabel: "tripled non-mirror in strict window",
    attackDetails: [
      {
        defenderPosition: 14,
        stars: 3,
        attackOrder: 2,
        isBreach: true,
      },
    ],
    ...overrides,
  } as any;
}

  it("classifies strict own-mirror cleanup as its canonical police violation", () => {
  expect(
    classifyFwaPoliceViolation({
      issue: buildIssue({
        reasonLabel:
          TRADITIONAL_STRICT_MIRROR_CLEANUP_REASON,
        attackDetails: [
          {
            defenderPosition: 5,
            stars: 1,
            attackOrder: 2,
            isBreach: true,
          },
        ],
        playerPosition: 5,
        breachContext: {
          starsAtBreach: 2,
          timeRemaining: "22h 0m left",
        },
      }),
      context: {
        matchType: "FWA",
        expectedOutcome: "LOSE",
        loseStyle: "TRADITIONAL",
      },
    }),
  ).toBe("TRADITIONAL_INVALID_CLEANUP_TARGET");
});

it("classifies the open-phase WIN reason without strict breach context", () => {
  expect(
    classifyFwaPoliceViolation({
      issue: buildIssue({
        reasonLabel: WIN_UNCLEARED_MIRROR_AFTER_OPEN_REASON,
        breachContext: null,
      }),
      context: {
        matchType: "FWA",
        expectedOutcome: "WIN",
        loseStyle: "TRIPLE_TOP_30",
      },
    }),
  ).toBe("WIN_UNCLEARED_MIRROR");
});

describe("FwaPoliceService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("GUILD_ID", "guild-1");
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Alpha",
      loseStyle: "TRIPLE_TOP_30",
      fwaPoliceDmEnabled: false,
      fwaPoliceLogEnabled: false,
      logChannelId: "channel-1",
      notifyChannelId: "channel-2",
      mailChannelId: null,
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#2QG2C08UP",
        name: "Alpha",
        loseStyle: "TRIPLE_TOP_30",
        fwaPoliceDmEnabled: false,
        fwaPoliceLogEnabled: false,
        logChannelId: "channel-1",
      },
    ]);
    prismaMock.trackedClanGuildConfig.findUnique.mockResolvedValue(null);
    prismaMock.trackedClanGuildConfig.findMany.mockResolvedValue([]);
    prismaMock.trackedClanGuildConfig.upsert.mockImplementation(async (args: any) => ({
      clanTag: args.create?.clanTag ?? args.where.guildId_clanTag.clanTag,
      ...args.create,
      ...args.update,
    }));
    prismaMock.trackedClan.update.mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Alpha",
      fwaPoliceDmEnabled: true,
      fwaPoliceLogEnabled: false,
    });
    prismaMock.fwaPoliceHandledViolation.create.mockResolvedValue({
      id: "handled-1",
    });
    prismaMock.fwaPoliceHandledViolation.update.mockResolvedValue({});
    prismaMock.currentWar.findFirst.mockResolvedValue(null);
    prismaMock.clanWarPlan.findFirst.mockResolvedValue(null);
    playerLinkServiceMock.listPlayerLinksForClanMembers.mockResolvedValue([]);
    botLogServiceMock.getChannelId.mockResolvedValue(null);
    botLogServiceMock.getRoutingConfigForType.mockResolvedValue({
      routingMode: "DISABLED",
      channelId: null,
      legacy: false,
      configured: false,
    });
    prismaMock.warAttacks.findFirst.mockResolvedValue({
      attackSeenAt: new Date("2026-03-12T00:45:00.000Z"),
      warEndTime: new Date("2026-03-13T00:00:00.000Z"),
    });
    prismaMock.warAttacks.findMany.mockResolvedValue([
      {
        trueStars: 1,
      },
      {
        trueStars: 2,
      },
    ]);
  });

  afterEach(() => vi.unstubAllEnvs());

  it("preserves legacy settings on the owner's first police-only scoped write", async () => {
    prismaMock.trackedClan.findUnique.mockResolvedValue({
      clanBadge: "legacy-badge", shortName: "RD", mailChannelId: "legacy-mail", logChannelId: "legacy-log",
      leaderChannelId: "legacy-leader", chatChannelId: "legacy-chat", clanRoleId: "legacy-clan-role",
      leadRoleId: "legacy-lead-role", repRoleId: "legacy-rep-role", notifyChannelId: "legacy-notify",
      notifyRole: "legacy-notify-role", notifyEnabled: true, mailConfig: { lastWarId: "legacy-war" },
      fwaPoliceDmEnabled: false, fwaPoliceLogEnabled: false,
    } as any);
    const service = new FwaPoliceService();
    const saved = await service.setClanConfig({
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      enableDm: true,
      enableLog: false,
    });

    expect(saved).toEqual({
      clanTag: "#2QG2C08UP",
      clanName: "Alpha",
      enableDm: true,
      enableLog: false,
    });
    expect(prismaMock.trackedClanGuildConfig.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { guildId_clanTag: { guildId: "guild-1", clanTag: "#2QG2C08UP" } },
      create: expect.objectContaining({
        clanBadge: "legacy-badge", mailChannelId: "legacy-mail", logChannelId: "legacy-log",
        mailConfig: { lastWarId: "legacy-war" }, fwaPoliceDmEnabled: true, fwaPoliceLogEnabled: false,
      }),
      update: { fwaPoliceDmEnabled: true, fwaPoliceLogEnabled: false },
    }));
    expect(prismaMock.trackedClan.update).not.toHaveBeenCalled();
  });

  it("does not use the legacy guild's FWA police settings for another guild", async () => {
    const service = new FwaPoliceService();
    const result = await service.enforceWarViolations({
      client: {} as any,
      guildId: "guild-b",
      clanTag: "#2QG2C08UP",
      warId: 12345,
      warCompliance: { evaluate: vi.fn() } as any,
    });

    expect(result).toEqual({ evaluatedViolations: 0, created: 0, deduped: 0, dmSent: 0, logSent: 0 });
    expect(prismaMock.currentWar.findFirst).not.toHaveBeenCalled();
  });

  it("fails LOG sample send when clan log channel is not configured", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Alpha",
      loseStyle: "TRIPLE_TOP_30",
      fwaPoliceDmEnabled: true,
      fwaPoliceLogEnabled: true,
      logChannelId: null,
      notifyChannelId: null,
      mailChannelId: null,
    });
    const service = new FwaPoliceService();
    const result = await service.sendSampleMessage({
      client: {} as any,
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      violation: "EARLY_NON_MIRROR_TRIPLE",
      destination: "LOG",
      requestingUserId: "111111111111111111",
    });

    expect(result).toEqual({
      ok: false,
      error: "LOG_CHANNEL_NOT_CONFIGURED",
    });
  });

  it("uses /bot-logs fallback for LOG sample send when tracked log channel is missing", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Alpha",
      loseStyle: "TRIPLE_TOP_30",
      fwaPoliceDmEnabled: true,
      fwaPoliceLogEnabled: true,
      logChannelId: null,
      notifyChannelId: null,
      mailChannelId: null,
    });
    botLogServiceMock.getChannelId.mockResolvedValue("channel-bot-log");
    const logSend = vi.fn().mockResolvedValue({});
    const client = {
      channels: {
        fetch: vi.fn().mockResolvedValue({
          isTextBased: () => true,
          send: logSend,
        }),
      },
      users: {
        fetch: vi.fn(),
      },
    } as any;

    const service = new FwaPoliceService();
    const result = await service.sendSampleMessage({
      client,
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      violation: "EARLY_NON_MIRROR_TRIPLE",
      destination: "LOG",
      requestingUserId: "111111111111111111",
    });

    expect(botLogServiceMock.getChannelId).toHaveBeenCalledWith("guild-1");
    expect(client.channels.fetch).toHaveBeenCalledWith("channel-bot-log");
    expect(logSend).toHaveBeenCalledTimes(1);
    const sentPayload = logSend.mock.calls[0]?.[0];
    expect(String(sentPayload?.content ?? "")).toContain("<@111111111111111111>");
    expect(String(sentPayload?.content ?? "")).toContain(
      "made an early non-mirror triple before the FFA window",
    );
    expect(sentPayload?.allowedMentions).toEqual({
      users: ["111111111111111111"],
      parse: [],
    });
    const sampleEmbed = sentPayload?.embeds?.[0]?.toJSON?.() ?? null;
    expect(
      String(sampleEmbed?.description ?? "").startsWith(
        "## :rotating_light: Warplan violation :oncoming_police_car:",
      ),
    ).toBe(true);
    expect(String(sampleEmbed?.description ?? "")).not.toContain("**Violation**:");
    expect(String(sampleEmbed?.description ?? "")).not.toContain("**Violation Time**:");
    expect(String(sentPayload?.content ?? "")).toContain("**#15 - Tilonius**");
    expect(result).toEqual({
      ok: true,
      deliveredTo: "LOG",
      rendered: expect.any(String),
    });
  });

  it("does not fall back to notify/mail channels for police LOG sample send", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Alpha",
      loseStyle: "TRIPLE_TOP_30",
      fwaPoliceDmEnabled: true,
      fwaPoliceLogEnabled: true,
      logChannelId: null,
      notifyChannelId: "channel-notify",
      mailChannelId: "channel-mail",
    });
    botLogServiceMock.getChannelId.mockResolvedValue(null);
    const client = {
      channels: {
        fetch: vi.fn(),
      },
      users: {
        fetch: vi.fn(),
      },
    } as any;

    const service = new FwaPoliceService();
    const result = await service.sendSampleMessage({
      client,
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      violation: "EARLY_NON_MIRROR_TRIPLE",
      destination: "LOG",
      requestingUserId: "111111111111111111",
    });

    expect(result).toEqual({
      ok: false,
      error: "LOG_CHANNEL_NOT_CONFIGURED",
    });
    expect(client.channels.fetch).not.toHaveBeenCalled();
  });

  it("resolves clan status LOG destination with tracked-clan priority then /bot-logs fallback", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#2QG2C08UP",
        name: "Alpha",
        loseStyle: "TRIPLE_TOP_30",
        fwaPoliceDmEnabled: true,
        fwaPoliceLogEnabled: true,
        logChannelId: null,
      },
    ]);
    botLogServiceMock.getChannelId.mockResolvedValue("channel-bot-log");
    const client = {
      channels: {
        fetch: vi.fn().mockResolvedValue({
          isTextBased: () => true,
          send: vi.fn(),
        }),
      },
    } as any;
    const service = new FwaPoliceService();

    const result = await service.getStatusReport({
      client,
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.report.scope).toBe("clan");
      expect(result.report.clan?.effectiveLogChannelSource).toBe("bot_logs");
      expect(result.report.clan?.effectiveLogChannelId).toBe("channel-bot-log");
      expect(result.report.warnings).toEqual([]);
    }
  });

  it("surfaces unresolved-channel warning in clan status when no tracked log or /bot-logs fallback exists", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#2QG2C08UP",
        name: "Alpha",
        loseStyle: "TRIPLE_TOP_30",
        fwaPoliceDmEnabled: true,
        fwaPoliceLogEnabled: true,
        logChannelId: null,
      },
    ]);
    botLogServiceMock.getChannelId.mockResolvedValue(null);
    const client = {
      channels: {
        fetch: vi.fn(),
      },
    } as any;
    const service = new FwaPoliceService();

    const result = await service.getStatusReport({
      client,
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.report.clan?.effectiveLogChannelSource).toBe("none");
      expect(result.report.clan?.effectiveLogChannelId).toBeNull();
      expect(result.report.warnings.some((line) => line.includes("No effective log channel resolved"))).toBe(true);
    }
  });

  it("renders guild-scope tracked clan coverage lists with deterministic short-name ordering", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#1AAA",
        name: "Alpha",
        shortName: null,
        loseStyle: "TRIPLE_TOP_30",
        fwaPoliceDmEnabled: true,
        fwaPoliceLogEnabled: false,
        logChannelId: "channel-alpha",
      },
      {
        tag: "#2BBB",
        name: "Bravo",
        shortName: "RD",
        loseStyle: "TRIPLE_TOP_30",
        fwaPoliceDmEnabled: false,
        fwaPoliceLogEnabled: true,
        logChannelId: "channel-bravo",
      },
    ]);
    botLogServiceMock.getChannelId.mockResolvedValue(null);
    const client = {
      channels: {
        fetch: vi.fn().mockResolvedValue({
          isTextBased: () => true,
          send: vi.fn(),
        }),
      },
    } as any;
    const service = new FwaPoliceService();

    const result = await service.getStatusReport({
      client,
      guildId: "guild-1",
      clanTag: null,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.report.scope).toBe("guild");
      expect(result.report.enabledClanShortNamesLine).toBe("Alpha, RD");
      expect(result.report.dmEnabledClanShortNamesLine).toBe("Alpha");
      expect(result.report.logEnabledClanShortNamesLine).toBe("RD");
    }
  });

  it("falls back to normalized clan tag when a tracked clan has no short name or clan name", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#2QG2C08UP",
        name: null,
        shortName: null,
        loseStyle: "TRIPLE_TOP_30",
        fwaPoliceDmEnabled: true,
        fwaPoliceLogEnabled: false,
        logChannelId: null,
      },
    ]);
    botLogServiceMock.getChannelId.mockResolvedValue(null);
    const client = {
      channels: {
        fetch: vi.fn(),
      },
    } as any;
    const service = new FwaPoliceService();

    const result = await service.getStatusReport({
      client,
      guildId: "guild-1",
      clanTag: null,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.report.enabledClanShortNamesLine).toBe("#2QG2C08UP");
      expect(result.report.dmEnabledClanShortNamesLine).toBe("#2QG2C08UP");
      expect(result.report.logEnabledClanShortNamesLine).toBe("none");
    }
  });

  it("renders none for guild-scope coverage lists when no clans are enabled", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#2QG2C08UP",
        name: "Alpha",
        shortName: "RD",
        loseStyle: "TRIPLE_TOP_30",
        fwaPoliceDmEnabled: false,
        fwaPoliceLogEnabled: false,
        logChannelId: null,
      },
    ]);
    botLogServiceMock.getChannelId.mockResolvedValue(null);
    const client = {
      channels: {
        fetch: vi.fn(),
      },
    } as any;
    const service = new FwaPoliceService();

    const result = await service.getStatusReport({
      client,
      guildId: "guild-1",
      clanTag: null,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.report.enabledClanShortNamesLine).toBe("none");
      expect(result.report.dmEnabledClanShortNamesLine).toBe("none");
      expect(result.report.logEnabledClanShortNamesLine).toBe("none");
    }
  });

  it("logs warning when live current-war compliance evaluation returns non-ok status", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Alpha",
      loseStyle: "TRIPLE_TOP_30",
      fwaPoliceDmEnabled: true,
      fwaPoliceLogEnabled: false,
      logChannelId: "channel-1",
      notifyChannelId: null,
      mailChannelId: null,
    });
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const evaluateComplianceForCommand = vi.fn().mockResolvedValue({
      status: "no_active_war",
      scope: "current",
      source: "war_attacks",
      warResolutionSource: "current_war",
      report: null,
      participantsCount: 0,
      attacksCount: 0,
    });

    const service = new FwaPoliceService();
    const result = await service.enforceWarViolations({
      client: {} as any,
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      warId: 12345,
      warCompliance: { evaluateComplianceForCommand } as any,
    });

    expect(evaluateComplianceForCommand).toHaveBeenCalledWith({
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      scope: "current",
      warId: 12345,
    });
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[fwa-police] compliance_eval_non_ok guild=guild-1 clan=#2QG2C08UP warId=12345 path=live_current_war status=no_active_war",
      ),
    );
    expect(result).toEqual({
      evaluatedViolations: 0,
      created: 0,
      deduped: 0,
      dmSent: 0,
      logSent: 0,
    });
    warnSpy.mockRestore();
  });

  it("uses canonical compliance evaluation and sends DM only when dm toggle is enabled", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Alpha",
      loseStyle: "TRIPLE_TOP_30",
      fwaPoliceDmEnabled: true,
      fwaPoliceLogEnabled: false,
      logChannelId: "channel-1",
      notifyChannelId: null,
      mailChannelId: null,
    });
    playerLinkServiceMock.listPlayerLinksForClanMembers.mockResolvedValue([
      {
        playerTag: "#P2YLC8R0",
        discordUserId: "222222222222222222",
      },
    ]);

    const dmSend = vi.fn().mockResolvedValue({});
    const client = {
      users: {
        fetch: vi.fn().mockResolvedValue({
          createDM: vi.fn().mockResolvedValue({
            send: dmSend,
          }),
        }),
      },
      channels: {
        fetch: vi.fn(),
      },
    } as any;
    const evaluateComplianceForCommand = vi.fn().mockResolvedValue({
      status: "ok",
      report: {
        warId: 12345,
        clanName: "Alpha",
        opponentName: "Bravo",
        matchType: "FWA",
        expectedOutcome: "WIN",
        loseStyle: "TRIPLE_TOP_30",
        notFollowingPlan: [buildIssue()],
      },
    });

    const service = new FwaPoliceService();
    const result = await service.enforceWarViolations({
      client,
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      warId: 12345,
      warCompliance: { evaluateComplianceForCommand } as any,
    });

    expect(evaluateComplianceForCommand).toHaveBeenCalledWith({
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      scope: "current",
      warId: 12345,
    });
    expect(dmSend).toHaveBeenCalledTimes(1);
    expect(client.channels.fetch).not.toHaveBeenCalled();
    expect(result).toEqual({
      evaluatedViolations: 1,
      created: 1,
      deduped: 0,
      dmSent: 1,
      logSent: 0,
    });
    expect(prismaMock.fwaPoliceHandledViolation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          dmSentAt: expect.any(Date),
        }),
      }),
    );
  });

  it("sends clan-channel log with ping when log toggle is enabled", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Alpha",
      loseStyle: "TRIPLE_TOP_30",
      fwaPoliceDmEnabled: false,
      fwaPoliceLogEnabled: true,
      logChannelId: "channel-1",
      notifyChannelId: null,
      mailChannelId: null,
    });
    playerLinkServiceMock.listPlayerLinksForClanMembers.mockResolvedValue([
      {
        playerTag: "#P2YLC8R0",
        discordUserId: "222222222222222222",
      },
    ]);

    const logSend = vi.fn().mockResolvedValue({});
    const client = {
      users: {
        fetch: vi.fn(),
      },
      channels: {
        fetch: vi.fn().mockResolvedValue({
          isTextBased: () => true,
          send: logSend,
        }),
      },
    } as any;
    const evaluateComplianceForCommand = vi.fn().mockResolvedValue({
      status: "ok",
      report: {
        warId: 12345,
        clanName: "Alpha",
        opponentName: "Bravo",
        matchType: "FWA",
        expectedOutcome: "WIN",
        loseStyle: "TRIPLE_TOP_30",
        notFollowingPlan: [buildIssue()],
      },
    });

    const service = new FwaPoliceService();
    const result = await service.enforceWarViolations({
      client,
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      warId: 12345,
      warCompliance: { evaluateComplianceForCommand } as any,
    });

    expect(logSend).toHaveBeenCalledTimes(1);
    const sentPayload = logSend.mock.calls[0]?.[0];
    const embedJson = sentPayload?.embeds?.[0]?.toJSON?.() ?? null;
    expect(embedJson?.title ?? null).toBeNull();
    expect(Number(embedJson?.color ?? 0)).toBe(0xed4245);
    expect(
      String(embedJson?.description ?? "").startsWith(
        "## :rotating_light: Warplan violation :oncoming_police_car:",
      ),
    ).toBe(true);
    expect(String(embedJson?.description ?? "")).toContain("**War**: Alpha FWA-WIN");
    expect(String(embedJson?.description ?? "")).not.toContain("**Violation**:");
    expect(String(embedJson?.description ?? "")).not.toContain("**Violation Time**:");
    expect(String(sentPayload?.content ?? "")).toContain(
      "<@222222222222222222>",
    );
    expect(String(sentPayload?.content ?? "")).toContain("**#1 - Player One**");
    expect(sentPayload?.allowedMentions).toEqual({
      users: ["222222222222222222"],
      parse: [],
    });
    expect(String(embedJson?.fields?.[0]?.name ?? "")).toBe(
      "**:yes: Expected**",
    );
    expect(String(embedJson?.fields?.[1]?.name ?? "")).toBe(
      "**:no: Actual**",
    );
    expect(botLogServiceMock.getChannelId).not.toHaveBeenCalled();
    expect(result.logSent).toBe(1);
    expect(result.dmSent).toBe(0);
  });

  it("skips generic FWA-WIN non-strict-window issues without emitting police messages", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Alpha",
      loseStyle: "TRIPLE_TOP_30",
      fwaPoliceDmEnabled: false,
      fwaPoliceLogEnabled: true,
      logChannelId: "channel-1",
      notifyChannelId: null,
      mailChannelId: null,
    });

    const logSend = vi.fn().mockResolvedValue({});
    const client = {
      users: {
        fetch: vi.fn(),
      },
      channels: {
        fetch: vi.fn().mockResolvedValue({
          isTextBased: () => true,
          send: logSend,
        }),
      },
    } as any;
    const evaluateComplianceForCommand = vi.fn().mockResolvedValue({
      status: "ok",
      report: {
        warId: 12345,
        clanName: "Alpha",
        opponentName: "Bravo",
        matchType: "FWA",
        expectedOutcome: "WIN",
        loseStyle: "TRIPLE_TOP_30",
        notFollowingPlan: [
          buildIssue({
            reasonLabel: "generic plan mismatch",
            actualBehavior: "#1 (2-star) : late mirror",
            attackDetails: [
              {
                defenderPosition: 1,
                stars: 2,
                attackOrder: 15,
                isBreach: true,
              },
            ],
            breachContext: null,
          }),
        ],
      },
    });

    const service = new FwaPoliceService();
    const result = await service.enforceWarViolations({
      client,
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      warId: 12345,
      warCompliance: { evaluateComplianceForCommand } as any,
    });

    expect(result).toEqual({
      evaluatedViolations: 0,
      created: 0,
      deduped: 0,
      dmSent: 0,
      logSent: 0,
    });
    expect(prismaMock.fwaPoliceHandledViolation.create).not.toHaveBeenCalled();
    expect(logSend).not.toHaveBeenCalled();
  });

  it("emits STRICT_WINDOW_MIRROR_MISS_WIN only when strict-window breach context exists", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Alpha",
      loseStyle: "TRIPLE_TOP_30",
      fwaPoliceDmEnabled: false,
      fwaPoliceLogEnabled: true,
      logChannelId: "channel-1",
      notifyChannelId: null,
      mailChannelId: null,
    });

    const logSend = vi.fn().mockResolvedValue({});
    const client = {
      users: {
        fetch: vi.fn(),
      },
      channels: {
        fetch: vi.fn().mockResolvedValue({
          isTextBased: () => true,
          send: logSend,
        }),
      },
    } as any;
    const evaluateComplianceForCommand = vi.fn().mockResolvedValue({
      status: "ok",
      report: {
        warId: 12345,
        clanName: "Alpha",
        opponentName: "Bravo",
        matchType: "FWA",
        expectedOutcome: "WIN",
        loseStyle: "TRIPLE_TOP_30",
        notFollowingPlan: [
          buildIssue({
            reasonLabel: "didn't triple mirror in strict window",
            actualBehavior: "#1 (2-star) : missed mirror",
            attackDetails: [
              {
                defenderPosition: 1,
                stars: 2,
                attackOrder: 4,
                isBreach: true,
              },
            ],
            breachContext: {
              starsAtBreach: 12,
              timeRemaining: "6h 0m left",
            },
          }),
        ],
      },
    });

    const service = new FwaPoliceService();
    const result = await service.enforceWarViolations({
      client,
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      warId: 12345,
      warCompliance: { evaluateComplianceForCommand } as any,
    });

    expect(logSend).toHaveBeenCalledTimes(1);
    const sentPayload = logSend.mock.calls[0]?.[0];
    expect(String(sentPayload?.content ?? "")).toContain(
      "missed a required mirror triple during the strict window",
    );
    expect(result).toEqual({
      evaluatedViolations: 1,
      created: 1,
      deduped: 0,
      dmSent: 0,
      logSent: 1,
    });
  });

  it("still emits EARLY_NON_MIRROR_2STAR in FWA-LOSS traditional", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Alpha",
      loseStyle: "TRADITIONAL",
      fwaPoliceDmEnabled: false,
      fwaPoliceLogEnabled: true,
      logChannelId: "channel-1",
      notifyChannelId: null,
      mailChannelId: null,
    });

    const logSend = vi.fn().mockResolvedValue({});
    const client = {
      users: {
        fetch: vi.fn(),
      },
      channels: {
        fetch: vi.fn().mockResolvedValue({
          isTextBased: () => true,
          send: logSend,
        }),
      },
    } as any;
    const evaluateComplianceForCommand = vi.fn().mockResolvedValue({
      status: "ok",
      report: {
        warId: 12345,
        clanName: "Alpha",
        opponentName: "Bravo",
        matchType: "FWA",
        expectedOutcome: "LOSE",
        loseStyle: "TRADITIONAL",
        notFollowingPlan: [
          buildIssue({
            reasonLabel: null,
            actualBehavior: "#14 (2-star) : non-mirror",
            attackDetails: [
              {
                defenderPosition: 14,
                stars: 2,
                attackOrder: 2,
                isBreach: true,
              },
            ],
          }),
        ],
      },
    });

    const service = new FwaPoliceService();
    const result = await service.enforceWarViolations({
      client,
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      warId: 12345,
      warCompliance: { evaluateComplianceForCommand } as any,
    });

    expect(logSend).toHaveBeenCalledTimes(1);
    const sentPayload = logSend.mock.calls[0]?.[0];
    expect(String(sentPayload?.content ?? "")).toContain(
      "took an early non-mirror 2-star in traditional loss",
    );
    expect(result.logSent).toBe(1);
  });

  it("emits TRADITIONAL_INVALID_STAR_COUNT in FWA-LOSS traditional", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Alpha",
      loseStyle: "TRADITIONAL",
      fwaPoliceDmEnabled: false,
      fwaPoliceLogEnabled: true,
      logChannelId: "channel-1",
      notifyChannelId: null,
      mailChannelId: null,
    });

    const logSend = vi.fn().mockResolvedValue({});
    const client = {
      users: {
        fetch: vi.fn(),
      },
      channels: {
        fetch: vi.fn().mockResolvedValue({
          isTextBased: () => true,
          send: logSend,
        }),
      },
    } as any;
    const evaluateComplianceForCommand = vi.fn().mockResolvedValue({
      status: "ok",
      report: {
        warId: 12346,
        clanName: "Alpha",
        opponentName: "Bravo",
        matchType: "FWA",
        expectedOutcome: "LOSE",
        loseStyle: "TRADITIONAL",
        notFollowingPlan: [
          buildIssue({
            reasonLabel: "invalid star count in traditional loss",
            actualBehavior: "#14 (1-star) : invalid star count in traditional loss",
            attackDetails: [
              {
                defenderPosition: 14,
                stars: 1,
                attackOrder: 2,
                isBreach: true,
              },
            ],
            breachContext: {
              starsAtBreach: 41,
              timeRemaining: "9h 0m left",
            },
          }),
        ],
      },
    });

    const service = new FwaPoliceService();
    const result = await service.enforceWarViolations({
      client,
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      warId: 12346,
      warCompliance: { evaluateComplianceForCommand } as any,
    });

    expect(logSend).toHaveBeenCalledTimes(1);
    const sentPayload = logSend.mock.calls[0]?.[0];
    expect(String(sentPayload?.content ?? "")).toContain(
      "used an invalid star count in traditional loss",
    );
    expect(result.logSent).toBe(1);
  });

  it("keeps FWA-LOSS traditional ANY_3STAR enforceable even without strict-window breach context", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Alpha",
      loseStyle: "TRADITIONAL",
      fwaPoliceDmEnabled: false,
      fwaPoliceLogEnabled: true,
      logChannelId: "channel-1",
      notifyChannelId: null,
      mailChannelId: null,
    });

    const logSend = vi.fn().mockResolvedValue({});
    const client = {
      users: {
        fetch: vi.fn(),
      },
      channels: {
        fetch: vi.fn().mockResolvedValue({
          isTextBased: () => true,
          send: logSend,
        }),
      },
    } as any;
    const evaluateComplianceForCommand = vi.fn().mockResolvedValue({
      status: "ok",
      report: {
        warId: 12345,
        clanName: "Alpha",
        opponentName: "Bravo",
        matchType: "FWA",
        expectedOutcome: "LOSE",
        loseStyle: "TRADITIONAL",
        notFollowingPlan: [
          buildIssue({
            reasonLabel: null,
            actualBehavior: "#1 (3-star) : mirrored triple",
            attackDetails: [
              {
                defenderPosition: 1,
                stars: 3,
                attackOrder: 18,
                isBreach: true,
              },
            ],
            breachContext: null,
          }),
        ],
      },
    });

    const service = new FwaPoliceService();
    const result = await service.enforceWarViolations({
      client,
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      warId: 12345,
      warCompliance: { evaluateComplianceForCommand } as any,
    });

    expect(logSend).toHaveBeenCalledTimes(1);
    const sentPayload = logSend.mock.calls[0]?.[0];
    expect(String(sentPayload?.content ?? "")).toContain(
      "recorded a 3-star in a traditional FWA-loss plan",
    );
    expect(result.logSent).toBe(1);
  });

  it("enforces canonical strict-window mirror miss in traditional loss without inventing breach context and dedupes the next pass", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Alpha",
      loseStyle: "TRADITIONAL",
      fwaPoliceDmEnabled: true,
      fwaPoliceLogEnabled: true,
      logChannelId: "channel-1",
      notifyChannelId: null,
      mailChannelId: null,
    });
    prismaMock.fwaPoliceHandledViolation.create
      .mockResolvedValueOnce({ id: "handled-1" })
      .mockRejectedValueOnce({ code: "P2002" });
    playerLinkServiceMock.listPlayerLinksForClanMembers.mockResolvedValue([
      {
        playerTag: "#P2YLC8R0",
        discordUserId: "222222222222222222",
      },
    ]);

    const dmSend = vi.fn().mockResolvedValue({});
    const logSend = vi.fn().mockResolvedValue({});
    const client = {
      users: {
        fetch: vi.fn().mockResolvedValue({
          createDM: vi.fn().mockResolvedValue({ send: dmSend }),
        }),
      },
      channels: {
        fetch: vi.fn().mockResolvedValue({
          isTextBased: () => true,
          send: logSend,
        }),
      },
    } as any;
    const evaluateComplianceForCommand = vi.fn().mockResolvedValue({
      status: "ok",
      report: {
        warId: 12347,
        clanName: "Alpha",
        opponentName: "Bravo",
        matchType: "FWA",
        expectedOutcome: "LOSE",
        loseStyle: "TRADITIONAL",
        notFollowingPlan: [
          buildIssue({
            playerPosition: 5,
            reasonLabel: "strict-window mirror miss in traditional loss",
            expectedBehavior: "Mirror 2-star in traditional loss strict window.",
            actualBehavior: "#5 (2-star) : mirror 2-star missed in traditional loss",
            attackDetails: [
              {
                defenderPosition: 5,
                stars: 2,
                isBreach: false,
              },
            ],
            breachContext: null,
          }),
        ],
      },
    });

    const service = new FwaPoliceService();
    const firstResult = await service.enforceWarViolations({
      client,
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      warId: 12347,
      warCompliance: { evaluateComplianceForCommand } as any,
    });
    const secondResult = await service.enforceWarViolations({
      client,
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      warId: 12347,
      warCompliance: { evaluateComplianceForCommand } as any,
    });

    expect(firstResult).toEqual({
      evaluatedViolations: 1,
      created: 1,
      deduped: 0,
      dmSent: 1,
      logSent: 1,
    });
    expect(secondResult).toEqual({
      evaluatedViolations: 1,
      created: 0,
      deduped: 1,
      dmSent: 0,
      logSent: 0,
    });
    expect(String(logSend.mock.calls[0]?.[0]?.content ?? "")).toContain(
      "missed the strict-window mirror requirement in a loss-traditional flow",
    );
    expect(prismaMock.warAttacks.findMany).not.toHaveBeenCalled();
    expect(prismaMock.warAttacks.findFirst).toHaveBeenCalledTimes(1);
    expect(evaluateComplianceForCommand).toHaveBeenCalledTimes(2);
  });

  it("delivers and dedupes the open-phase WIN reason through the existing DM/log path", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Alpha",
      loseStyle: "TRIPLE_TOP_30",
      fwaPoliceDmEnabled: true,
      fwaPoliceLogEnabled: true,
      logChannelId: "channel-1",
      notifyChannelId: null,
      mailChannelId: null,
    });
    prismaMock.fwaPoliceHandledViolation.create
      .mockResolvedValueOnce({ id: "handled-1" })
      .mockRejectedValueOnce({ code: "P2002" });
    playerLinkServiceMock.listPlayerLinksForClanMembers.mockResolvedValue([
      {
        playerTag: "#P2YLC8R0",
        discordUserId: "222222222222222222",
      },
    ]);

    const dmSend = vi.fn().mockResolvedValue({});
    const logSend = vi.fn().mockResolvedValue({});
    const client = {
      users: {
        fetch: vi.fn().mockResolvedValue({
          createDM: vi.fn().mockResolvedValue({ send: dmSend }),
        }),
      },
      channels: {
        fetch: vi.fn().mockResolvedValue({
          isTextBased: () => true,
          send: logSend,
        }),
      },
    } as any;
    const evaluateComplianceForCommand = vi.fn().mockResolvedValue({
      status: "ok",
      report: {
        warId: 12349,
        clanName: "Alpha",
        opponentName: "Bravo",
        matchType: "FWA",
        expectedOutcome: "WIN",
        loseStyle: "TRIPLE_TOP_30",
        notFollowingPlan: [
          buildIssue({
            reasonLabel: WIN_UNCLEARED_MIRROR_AFTER_OPEN_REASON,
            breachContext: null,
          }),
        ],
      },
    });

    const service = new FwaPoliceService();
    const firstResult = await service.enforceWarViolations({
      client,
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      warId: 12349,
      warCompliance: { evaluateComplianceForCommand } as any,
    });
    const secondResult = await service.enforceWarViolations({
      client,
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      warId: 12349,
      warCompliance: { evaluateComplianceForCommand } as any,
    });

    expect(firstResult).toEqual({
      evaluatedViolations: 1,
      created: 1,
      deduped: 0,
      dmSent: 1,
      logSent: 1,
    });
    expect(secondResult).toEqual({
      evaluatedViolations: 1,
      created: 0,
      deduped: 1,
      dmSent: 0,
      logSent: 0,
    });
    expect(String(dmSend.mock.calls[0]?.[0]?.content ?? "")).toContain(
      "finished their attacks without clearing the required mirror after the open window",
    );
    expect(String(logSend.mock.calls[0]?.[0]?.content ?? "")).toContain(
      "finished their attacks without clearing the required mirror after the open window",
    );
  });

  it.each([
    {
      name: "strict own-mirror cleanup target",
      reasonLabel: TRADITIONAL_STRICT_MIRROR_CLEANUP_REASON,
      actualBehavior: "#5 (1-star) : strict cleanup used on own mirror",
      attackDetails: [
        {
          defenderPosition: 5,
          stars: 1,
          attackOrder: 2,
          isBreach: true,
        },
      ],
      expectedTemplate:
        "used their strict-window cleanup attack on their own mirror instead of a non-mirror base",
    },
    {
      name: "uncleared mirror after open",
      reasonLabel: TRADITIONAL_UNCLEARED_MIRROR_AFTER_OPEN_REASON,
      actualBehavior: "#22 (2-star) : required mirror uncleared after open",
      attackDetails: [
        {
          defenderPosition: 22,
          stars: 2,
          attackOrder: 18,
          isBreach: true,
        },
      ],
      expectedTemplate:
        "finished their attacks without clearing the required 2-star mirror after the open window",
    },
  ])(
    "delivers and dedupes the canonical $name police violation through the shared live path",
    async ({ reasonLabel, actualBehavior, attackDetails, expectedTemplate }) => {
      prismaMock.trackedClan.findFirst.mockResolvedValue({
        tag: "#2QG2C08UP",
        name: "Alpha",
        loseStyle: "TRADITIONAL",
        fwaPoliceDmEnabled: true,
        fwaPoliceLogEnabled: true,
        logChannelId: "channel-1",
        notifyChannelId: null,
        mailChannelId: null,
      });
      prismaMock.fwaPoliceHandledViolation.create
        .mockResolvedValueOnce({ id: "handled-1" })
        .mockRejectedValueOnce({ code: "P2002" });
      playerLinkServiceMock.listPlayerLinksForClanMembers.mockResolvedValue([
        {
          playerTag: "#P2YLC8R0",
          discordUserId: "222222222222222222",
        },
      ]);

      const dmSend = vi.fn().mockResolvedValue({});
      const logSend = vi.fn().mockResolvedValue({});
      const client = {
        users: {
          fetch: vi.fn().mockResolvedValue({
            createDM: vi.fn().mockResolvedValue({ send: dmSend }),
          }),
        },
        channels: {
          fetch: vi.fn().mockResolvedValue({
            isTextBased: () => true,
            send: logSend,
          }),
        },
      } as any;
      const evaluateComplianceForCommand = vi.fn().mockResolvedValue({
        status: "ok",
        report: {
          warId: 12348,
          clanName: "Alpha",
          opponentName: "Bravo",
          matchType: "FWA",
          expectedOutcome: "LOSE",
          loseStyle: "TRADITIONAL",
          notFollowingPlan: [
            buildIssue({
              playerPosition: 5,
              reasonLabel,
              actualBehavior,
              attackDetails,
              breachContext: null,
            }),
          ],
        },
      });

      const service = new FwaPoliceService();
      const firstResult = await service.enforceWarViolations({
        client,
        guildId: "guild-1",
        clanTag: "#2QG2C08UP",
        warId: 12348,
        warCompliance: { evaluateComplianceForCommand } as any,
      });
      const secondResult = await service.enforceWarViolations({
        client,
        guildId: "guild-1",
        clanTag: "#2QG2C08UP",
        warId: 12348,
        warCompliance: { evaluateComplianceForCommand } as any,
      });

      expect(firstResult).toEqual({
        evaluatedViolations: 1,
        created: 1,
        deduped: 0,
        dmSent: 1,
        logSent: 1,
      });
      expect(secondResult).toEqual({
        evaluatedViolations: 1,
        created: 0,
        deduped: 1,
        dmSent: 0,
        logSent: 0,
      });
      expect(String(dmSend.mock.calls[0]?.[0]?.content ?? "")).toContain(
        expectedTemplate,
      );
      expect(String(logSend.mock.calls[0]?.[0]?.content ?? "")).toContain(
        expectedTemplate,
      );
    },
  );

  it("skips FWA-LOSS traditional non-triple generic non-strict-window issues", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Alpha",
      loseStyle: "TRADITIONAL",
      fwaPoliceDmEnabled: false,
      fwaPoliceLogEnabled: true,
      logChannelId: "channel-1",
      notifyChannelId: null,
      mailChannelId: null,
    });

    const logSend = vi.fn().mockResolvedValue({});
    const client = {
      users: {
        fetch: vi.fn(),
      },
      channels: {
        fetch: vi.fn().mockResolvedValue({
          isTextBased: () => true,
          send: logSend,
        }),
      },
    } as any;
    const evaluateComplianceForCommand = vi.fn().mockResolvedValue({
      status: "ok",
      report: {
        warId: 12345,
        clanName: "Alpha",
        opponentName: "Bravo",
        matchType: "FWA",
        expectedOutcome: "LOSE",
        loseStyle: "TRADITIONAL",
        notFollowingPlan: [
          buildIssue({
            reasonLabel: "generic loss mismatch",
            actualBehavior: "#1 (2-star) : late mirror",
            attackDetails: [
              {
                defenderPosition: 1,
                stars: 2,
                attackOrder: 18,
                isBreach: true,
              },
            ],
            breachContext: null,
          }),
        ],
      },
    });

    const service = new FwaPoliceService();
    const result = await service.enforceWarViolations({
      client,
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      warId: 12345,
      warCompliance: { evaluateComplianceForCommand } as any,
    });

    expect(result).toEqual({
      evaluatedViolations: 0,
      created: 0,
      deduped: 0,
      dmSent: 0,
      logSent: 0,
    });
    expect(prismaMock.fwaPoliceHandledViolation.create).not.toHaveBeenCalled();
    expect(logSend).not.toHaveBeenCalled();
  });

  it("renders unknown stars-before-hit when breach chronology is unavailable", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Alpha",
      loseStyle: "TRIPLE_TOP_30",
      fwaPoliceDmEnabled: false,
      fwaPoliceLogEnabled: true,
      logChannelId: "channel-1",
      notifyChannelId: null,
      mailChannelId: null,
    });
    playerLinkServiceMock.listPlayerLinksForClanMembers.mockResolvedValue([
      {
        playerTag: "#P2YLC8R0",
        discordUserId: "222222222222222222",
      },
    ]);

    const logSend = vi.fn().mockResolvedValue({});
    const client = {
      users: {
        fetch: vi.fn(),
      },
      channels: {
        fetch: vi.fn().mockResolvedValue({
          isTextBased: () => true,
          send: logSend,
        }),
      },
    } as any;
    const evaluateComplianceForCommand = vi.fn().mockResolvedValue({
      status: "ok",
      report: {
        warId: 12345,
        clanName: "Alpha",
        opponentName: "Bravo",
        matchType: "FWA",
        expectedOutcome: "WIN",
        loseStyle: "TRIPLE_TOP_30",
        notFollowingPlan: [
          buildIssue({
            attackDetails: [
              {
                defenderPosition: 14,
                stars: 3,
                attackOrder: null,
                isBreach: true,
              },
            ],
            breachContext: null,
          }),
        ],
      },
    });

    const service = new FwaPoliceService();
    const result = await service.enforceWarViolations({
      client,
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      warId: 12345,
      warCompliance: { evaluateComplianceForCommand } as any,
    });

    expect(logSend).toHaveBeenCalledTimes(1);
    const sentPayload = logSend.mock.calls[0]?.[0];
    const embedJson = sentPayload?.embeds?.[0]?.toJSON?.() ?? null;
    expect(String(embedJson?.description ?? "")).not.toContain("**Violation Time**:");
    expect(result.logSent).toBe(1);
  });

  it("keeps offender fallback format unchanged when position is unavailable", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Alpha",
      loseStyle: "TRIPLE_TOP_30",
      fwaPoliceDmEnabled: false,
      fwaPoliceLogEnabled: true,
      logChannelId: "channel-1",
      notifyChannelId: null,
      mailChannelId: null,
    });
    playerLinkServiceMock.listPlayerLinksForClanMembers.mockResolvedValue([
      {
        playerTag: "#P2YLC8R0",
        discordUserId: "222222222222222222",
      },
    ]);

    const logSend = vi.fn().mockResolvedValue({});
    const client = {
      users: {
        fetch: vi.fn(),
      },
      channels: {
        fetch: vi.fn().mockResolvedValue({
          isTextBased: () => true,
          send: logSend,
        }),
      },
    } as any;
    const evaluateComplianceForCommand = vi.fn().mockResolvedValue({
      status: "ok",
      report: {
        warId: 12345,
        clanName: "Alpha",
        opponentName: "Bravo",
        matchType: "FWA",
        expectedOutcome: "WIN",
        loseStyle: "TRIPLE_TOP_30",
        notFollowingPlan: [
          buildIssue({
            playerPosition: null,
          }),
        ],
      },
    });

    const service = new FwaPoliceService();
    const result = await service.enforceWarViolations({
      client,
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      warId: 12345,
      warCompliance: { evaluateComplianceForCommand } as any,
    });

    expect(logSend).toHaveBeenCalledTimes(1);
    const sentPayload = logSend.mock.calls[0]?.[0];
    expect(String(sentPayload?.content ?? "")).toContain("#P2YLC8R0 - Player One");
    expect(String(sentPayload?.content ?? "")).not.toContain("**#P2YLC8R0 - Player One**");
    expect(result.logSent).toBe(1);
  });

  it("falls back to /bot-logs for live police log delivery when tracked log channel is missing", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Alpha",
      loseStyle: "TRIPLE_TOP_30",
      fwaPoliceDmEnabled: false,
      fwaPoliceLogEnabled: true,
      logChannelId: null,
      notifyChannelId: "channel-notify",
      mailChannelId: "channel-mail",
    });
    botLogServiceMock.getChannelId.mockResolvedValue("channel-bot-log");
    playerLinkServiceMock.listPlayerLinksForClanMembers.mockResolvedValue([
      {
        playerTag: "#P2YLC8R0",
        discordUserId: "222222222222222222",
      },
    ]);

    const logSend = vi.fn().mockResolvedValue({});
    const client = {
      users: {
        fetch: vi.fn(),
      },
      channels: {
        fetch: vi.fn().mockResolvedValue({
          isTextBased: () => true,
          send: logSend,
        }),
      },
    } as any;
    const evaluateComplianceForCommand = vi.fn().mockResolvedValue({
      status: "ok",
      report: {
        warId: 12345,
        clanName: "Alpha",
        opponentName: "Bravo",
        matchType: "FWA",
        expectedOutcome: "WIN",
        loseStyle: "TRIPLE_TOP_30",
        warEndTime: new Date("2026-03-13T00:00:00.000Z"),
        notFollowingPlan: [buildIssue()],
      },
    });

    const service = new FwaPoliceService();
    const result = await service.enforceWarViolations({
      client,
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      warId: 12345,
      warCompliance: { evaluateComplianceForCommand } as any,
    });

    expect(botLogServiceMock.getChannelId).toHaveBeenCalledWith("guild-1");
    expect(client.channels.fetch).toHaveBeenCalledWith("channel-bot-log");
    expect(logSend).toHaveBeenCalledTimes(1);
    expect(result.logSent).toBe(1);
  });

  it("does not send DM or log when canonical compliance returns no remaining violations", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Alpha",
      loseStyle: "TRIPLE_TOP_30",
      fwaPoliceDmEnabled: true,
      fwaPoliceLogEnabled: true,
      logChannelId: "channel-1",
      notifyChannelId: null,
      mailChannelId: null,
    });

    const dmSend = vi.fn().mockResolvedValue({});
    const logSend = vi.fn().mockResolvedValue({});
    const client = {
      users: {
        fetch: vi.fn().mockResolvedValue({
          createDM: vi.fn().mockResolvedValue({ send: dmSend }),
        }),
      },
      channels: {
        fetch: vi.fn().mockResolvedValue({
          isTextBased: () => true,
          send: logSend,
        }),
      },
    } as any;
    const evaluateComplianceForCommand = vi.fn().mockResolvedValue({
      status: "ok",
      report: {
        warId: 12345,
        clanName: "Alpha",
        opponentName: "Bravo",
        matchType: "FWA",
        expectedOutcome: "WIN",
        loseStyle: "TRIPLE_TOP_30",
        notFollowingPlan: [],
      },
    });

    const service = new FwaPoliceService();
    const result = await service.enforceWarViolations({
      client,
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      warId: 12345,
      warCompliance: { evaluateComplianceForCommand } as any,
    });

    expect(result).toEqual({
      evaluatedViolations: 0,
      created: 0,
      deduped: 0,
      dmSent: 0,
      logSent: 0,
    });
    expect(dmSend).not.toHaveBeenCalled();
    expect(logSend).not.toHaveBeenCalled();
  });

  it("does not resend duplicate handled violations across reevaluations", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Alpha",
      loseStyle: "TRIPLE_TOP_30",
      fwaPoliceDmEnabled: true,
      fwaPoliceLogEnabled: true,
      logChannelId: "channel-1",
      notifyChannelId: null,
      mailChannelId: null,
    });
    prismaMock.fwaPoliceHandledViolation.create.mockRejectedValue({
      code: "P2002",
    });
    playerLinkServiceMock.listPlayerLinksForClanMembers.mockResolvedValue([
      {
        playerTag: "#P2YLC8R0",
        discordUserId: "222222222222222222",
      },
    ]);

    const dmSend = vi.fn().mockResolvedValue({});
    const logSend = vi.fn().mockResolvedValue({});
    const client = {
      users: {
        fetch: vi.fn().mockResolvedValue({
          createDM: vi.fn().mockResolvedValue({ send: dmSend }),
        }),
      },
      channels: {
        fetch: vi.fn().mockResolvedValue({
          isTextBased: () => true,
          send: logSend,
        }),
      },
    } as any;
    const evaluateComplianceForCommand = vi.fn().mockResolvedValue({
      status: "ok",
      report: {
        warId: 12345,
        clanName: "Alpha",
        opponentName: "Bravo",
        matchType: "FWA",
        expectedOutcome: "WIN",
        loseStyle: "TRIPLE_TOP_30",
        notFollowingPlan: [buildIssue()],
      },
    });

    const service = new FwaPoliceService();
    const result = await service.enforceWarViolations({
      client,
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      warId: 12345,
      warCompliance: { evaluateComplianceForCommand } as any,
    });

    expect(result).toEqual({
      evaluatedViolations: 1,
      created: 0,
      deduped: 1,
      dmSent: 0,
      logSent: 0,
    });
    expect(dmSend).not.toHaveBeenCalled();
    expect(logSend).not.toHaveBeenCalled();
  });

  it("keeps log delivery working when DM delivery fails", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#2QG2C08UP",
      name: "Alpha",
      loseStyle: "TRIPLE_TOP_30",
      fwaPoliceDmEnabled: true,
      fwaPoliceLogEnabled: true,
      logChannelId: "channel-1",
      notifyChannelId: null,
      mailChannelId: null,
    });
    playerLinkServiceMock.listPlayerLinksForClanMembers.mockResolvedValue([
      {
        playerTag: "#P2YLC8R0",
        discordUserId: "222222222222222222",
      },
    ]);

    const logSend = vi.fn().mockResolvedValue({});
    const client = {
      users: {
        fetch: vi.fn().mockResolvedValue({
          createDM: vi.fn().mockResolvedValue({
            send: vi.fn().mockRejectedValue(new Error("dm failed")),
          }),
        }),
      },
      channels: {
        fetch: vi.fn().mockResolvedValue({
          isTextBased: () => true,
          send: logSend,
        }),
      },
    } as any;
    const evaluateComplianceForCommand = vi.fn().mockResolvedValue({
      status: "ok",
      report: {
        warId: 12345,
        clanName: "Alpha",
        opponentName: "Bravo",
        matchType: "FWA",
        expectedOutcome: "WIN",
        loseStyle: "TRIPLE_TOP_30",
        notFollowingPlan: [buildIssue()],
      },
    });

    const service = new FwaPoliceService();
    const result = await service.enforceWarViolations({
      client,
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      warId: 12345,
      warCompliance: { evaluateComplianceForCommand } as any,
    });

    expect(result.dmSent).toBe(0);
    expect(result.logSent).toBe(1);
    expect(logSend).toHaveBeenCalledTimes(1);
  });

  describe("configurable fwa-police-mirror routing", () => {
    const LEADER = "333333333333333333";
    function setup(opts: {
      log?: boolean;
      leader?: string | null;
      clanLog?: string | null;
      mode?: "CLAN_LOG" | "CLAN_LEAD" | "BOT_LOG" | "CUSTOM" | "DISABLED" | null;
      custom?: string | null;
      logChannelId?: string | null;
      dm?: boolean;
      channels: Record<string, unknown>;
      claimed?: boolean;
    }) {
      prismaMock.trackedClan.findFirst.mockResolvedValue({
        tag: "#2QG2C08UP",
        name: "Alpha",
        loseStyle: "TRIPLE_TOP_30",
        fwaPoliceDmEnabled: opts.dm ?? false,
        fwaPoliceLogEnabled: opts.log ?? true,
        logChannelId: opts.logChannelId === undefined ? "channel-1" : opts.logChannelId,
        leaderChannelId: opts.leader === undefined ? LEADER : opts.leader,
      });
      const mode = opts.mode === undefined ? "CLAN_LEAD" : opts.mode;
      botLogServiceMock.getRoutingConfigForType.mockResolvedValue(
        mode
          ? { routingMode: mode, channelId: mode === "CUSTOM" ? (opts.custom ?? null) : null, legacy: false, configured: true }
          : { routingMode: "DISABLED", channelId: null, legacy: false, configured: false },
      );
      if (opts.claimed === false) {
        prismaMock.fwaPoliceHandledViolation.create.mockRejectedValue({ code: "P2002" });
      }
      playerLinkServiceMock.listPlayerLinksForClanMembers.mockResolvedValue([
        { playerTag: "#P2YLC8R0", discordUserId: "222222222222222222" },
      ]);
      const dmSend = vi.fn().mockResolvedValue({});
      const client = {
        users: {
          fetch: vi.fn().mockResolvedValue({
            createDM: vi.fn().mockResolvedValue({ send: dmSend }),
          }),
        },
        channels: {
          fetch: vi.fn(async (id: string) => {
            const v = opts.channels[id];
            if (v instanceof Error) throw v;
            return v ?? null;
          }),
        },
      } as any;
      const warCompliance = {
        evaluateComplianceForCommand: vi.fn().mockResolvedValue({
          status: "ok",
          report: {
            warId: 12345,
            clanName: "Alpha",
            opponentName: "Bravo",
            matchType: "FWA",
            expectedOutcome: "WIN",
            loseStyle: "TRIPLE_TOP_30",
            notFollowingPlan: [buildIssue()],
          },
        }),
      } as any;
      const run = () =>
        new FwaPoliceService().enforceWarViolations({
          client,
          guildId: "guild-1",
          clanTag: "#2QG2C08UP",
          warId: 12345,
          warCompliance,
        });
      return { client, dmSend, run };
    }
    const chan = (send: unknown, guildId = "guild-1") => ({
      isTextBased: () => true,
      guildId,
      send,
    });

    it("mirrors once to a distinct leader channel with identical content and no extra ping", async () => {
      const logSend = vi.fn().mockResolvedValue({});
      const leaderSend = vi.fn().mockResolvedValue({});
      const { run } = setup({
        channels: { "channel-1": chan(logSend), [LEADER]: chan(leaderSend) },
      });
      const result = await run();
      expect(result.logSent).toBe(1);
      expect(logSend).toHaveBeenCalledTimes(1);
      expect(leaderSend).toHaveBeenCalledTimes(1);
      const primary = logSend.mock.calls[0][0];
      const mirror = leaderSend.mock.calls[0][0];
      expect(mirror.content).toBe(primary.content);
      expect(mirror.content).toContain("<@222222222222222222>");
      expect(mirror.embeds[0].toJSON()).toEqual(primary.embeds[0].toJSON());
      expect(mirror.allowedMentions).toEqual({ users: [], parse: [] });
      expect(primary.allowedMentions).toEqual({ users: ["222222222222222222"], parse: [] });
    });

    it("sends exactly one post when leader channel equals the primary log channel", async () => {
      const logSend = vi.fn().mockResolvedValue({});
      const { run, client } = setup({
        leader: "channel-1",
        channels: { "channel-1": chan(logSend) },
      });
      await run();
      expect(logSend).toHaveBeenCalledTimes(1);
      expect(logSend.mock.calls[0][0].allowedMentions.users).toEqual(["222222222222222222"]);
      expect(client.channels.fetch).toHaveBeenCalledTimes(1);
    });

    it("sends exactly one post when leader equals the /bot-logs fallback destination", async () => {
      botLogServiceMock.getChannelId.mockResolvedValue(LEADER);
      const send = vi.fn().mockResolvedValue({});
      const { run } = setup({ logChannelId: null, channels: { [LEADER]: chan(send) } });
      await run();
      expect(send).toHaveBeenCalledTimes(1);
    });

    it("does not re-send primary or mirror for an already-handled violation", async () => {
      const logSend = vi.fn().mockResolvedValue({});
      const leaderSend = vi.fn().mockResolvedValue({});
      const { run } = setup({
        claimed: false,
        channels: { "channel-1": chan(logSend), [LEADER]: chan(leaderSend) },
      });
      const result = await run();
      expect(result.deduped).toBe(1);
      expect(logSend).not.toHaveBeenCalled();
      expect(leaderSend).not.toHaveBeenCalled();
    });

    it("does not mirror when log enforcement is disabled", async () => {
      const leaderSend = vi.fn().mockResolvedValue({});
      const { run, client } = setup({
        log: false,
        dm: true,
        channels: { [LEADER]: chan(leaderSend) },
      });
      const result = await run();
      expect(result.dmSent).toBe(1);
      expect(leaderSend).not.toHaveBeenCalled();
      expect(client.channels.fetch).not.toHaveBeenCalled();
    });

    it("does not mirror when no leader channel is configured", async () => {
      const logSend = vi.fn().mockResolvedValue({});
      const { run, client } = setup({
        leader: null,
        channels: { "channel-1": chan(logSend) },
      });
      await run();
      expect(logSend).toHaveBeenCalledTimes(1);
      expect(client.channels.fetch).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["missing", undefined],
      ["fetch error", new Error("Missing Access")],
      ["wrong guild", chan(vi.fn().mockResolvedValue({}), "guild-2")],
      ["non-text", { isTextBased: () => false, guildId: "guild-1", send: vi.fn() }],
      ["non-sendable", { isTextBased: () => true, guildId: "guild-1" }],
    ])("keeps DM/log delivery working with %s leader destination", async (_n, leader) => {
      const logSend = vi.fn().mockResolvedValue({});
      const { run, dmSend } = setup({
        dm: true,
        channels: { "channel-1": chan(logSend), [LEADER]: leader },
      });
      const wrongGuildSend = (leader as any)?.send;
      const result = await run();
      expect(result.dmSent).toBe(1);
      expect(result.logSent).toBe(1);
      expect(dmSend).toHaveBeenCalledTimes(1);
      expect(logSend).toHaveBeenCalledTimes(1);
      if (typeof wrongGuildSend === "function") {
        expect(wrongGuildSend).not.toHaveBeenCalled();
      }
    });

    it("isolates a mirror send failure from DM/log delivery and fetches leader once per invocation", async () => {
      const logSend = vi.fn().mockResolvedValue({});
      const leaderSend = vi.fn().mockRejectedValue(new Error("Missing Permissions"));
      const { run, dmSend, client } = setup({
        dm: true,
        channels: { "channel-1": chan(logSend), [LEADER]: chan(leaderSend) },
      });
      const result = await run();
      expect(result).toMatchObject({ created: 1, dmSent: 1, logSent: 1 });
      expect(dmSend).toHaveBeenCalledTimes(1);
      expect(leaderSend).toHaveBeenCalledTimes(1);
      expect(
        client.channels.fetch.mock.calls.filter((c: string[]) => c[0] === LEADER),
      ).toHaveLength(1);
      expect(prismaMock.fwaPoliceHandledViolation.update).toHaveBeenCalled();
    });

    it("defaults to no mirror when fwa-police-mirror routing is unconfigured or disabled", async () => {
      for (const mode of [null, "DISABLED"] as const) {
        const logSend = vi.fn().mockResolvedValue({});
        const leaderSend = vi.fn().mockResolvedValue({});
        const { run, client } = setup({
          mode,
          channels: { "channel-1": chan(logSend), [LEADER]: chan(leaderSend) },
        });
        const result = await run();
        expect(result.logSent).toBe(1);
        expect(logSend).toHaveBeenCalledTimes(1);
        expect(leaderSend).not.toHaveBeenCalled();
        expect(client.channels.fetch).toHaveBeenCalledTimes(1);
        vi.clearAllMocks();
        prismaMock.fwaPoliceHandledViolation.create.mockResolvedValue({ id: "handled-1" });
        prismaMock.fwaPoliceHandledViolation.update.mockResolvedValue({});
      }
    });

    it("routes CLAN_LOG to the clan log channel, which equals the primary and is suppressed", async () => {
      const logSend = vi.fn().mockResolvedValue({});
      const { run } = setup({ mode: "CLAN_LOG", channels: { "channel-1": chan(logSend), [LEADER]: chan(vi.fn()) } });
      await run();
      expect(logSend).toHaveBeenCalledTimes(1);
    });

    it("sends one post for CLAN_LOG without a tracked log channel (primary bot-logs fallback, no extra fallback)", async () => {
      // With no tracked log channel CLAN_LOG has no destination and never falls back to bot-logs.
      botLogServiceMock.getChannelId.mockResolvedValue("444444444444444444");
      const botSend = vi.fn().mockResolvedValue({});
      const { run, client } = setup({
        mode: "CLAN_LOG",
        logChannelId: null,
        channels: { "444444444444444444": chan(botSend), [LEADER]: chan(vi.fn()) },
      });
      await run();
      expect(botSend).toHaveBeenCalledTimes(1);
      expect(client.channels.fetch).toHaveBeenCalledTimes(1);
    });

    it("routes BOT_LOG to the generic bot-log channel as a distinct mirror", async () => {
      botLogServiceMock.getChannelId.mockResolvedValue("444444444444444444");
      const logSend = vi.fn().mockResolvedValue({});
      const botSend = vi.fn().mockResolvedValue({});
      const { run } = setup({
        mode: "BOT_LOG",
        channels: { "channel-1": chan(logSend), "444444444444444444": chan(botSend), [LEADER]: chan(vi.fn()) },
      });
      await run();
      expect(logSend).toHaveBeenCalledTimes(1);
      expect(botSend).toHaveBeenCalledTimes(1);
    });

    it("routes CUSTOM to the configured channel and ignores the clan leader channel", async () => {
      const logSend = vi.fn().mockResolvedValue({});
      const customSend = vi.fn().mockResolvedValue({});
      const leaderSend = vi.fn().mockResolvedValue({});
      const { run } = setup({
        mode: "CUSTOM",
        custom: "555555555555555555",
        channels: { "channel-1": chan(logSend), "555555555555555555": chan(customSend), [LEADER]: chan(leaderSend) },
      });
      await run();
      expect(customSend).toHaveBeenCalledTimes(1);
      expect(leaderSend).not.toHaveBeenCalled();
    });

    it("does not fall back when the selected destination is unavailable", async () => {
      const logSend = vi.fn().mockResolvedValue({});
      const leaderSend = vi.fn().mockResolvedValue({});
      const botSend = vi.fn().mockResolvedValue({});
      botLogServiceMock.getChannelId.mockResolvedValue("444444444444444444");
      for (const [mode, extra] of [
        ["CLAN_LEAD", { leader: null }],
        ["CUSTOM", { custom: null }],
        ["CUSTOM", { custom: "555555555555555555" }],
      ] as const) {
        const { run } = setup({
          mode,
          ...extra,
          channels: { "channel-1": chan(logSend), [LEADER]: chan(leaderSend), "444444444444444444": chan(botSend) },
        });
        await run();
      }
      expect(leaderSend).not.toHaveBeenCalled();
      expect(botSend).not.toHaveBeenCalled();
      expect(logSend).toHaveBeenCalledTimes(3);
    });

    it("fails safe without throwing when routing lookup fails", async () => {
      const logSend = vi.fn().mockResolvedValue({});
      const leaderSend = vi.fn().mockResolvedValue({});
      const { run } = setup({ channels: { "channel-1": chan(logSend), [LEADER]: chan(leaderSend) } });
      botLogServiceMock.getRoutingConfigForType.mockRejectedValue(new Error("db down"));
      const result = await run();
      expect(result.logSent).toBe(1);
      expect(leaderSend).not.toHaveBeenCalled();
    });

    it("skips a mirror destination where the bot lacks send permission", async () => {
      const logSend = vi.fn().mockResolvedValue({});
      const leaderSend = vi.fn().mockResolvedValue({});
      const denied = {
        ...chan(leaderSend),
        isThread: () => false,
        permissionsFor: () => ({ has: () => false }),
      };
      const { run } = setup({ channels: { "channel-1": chan(logSend), [LEADER]: denied } });
      const result = await run();
      expect(result.logSent).toBe(1);
      expect(leaderSend).not.toHaveBeenCalled();
    });

    it("still mirrors when the primary log destination is unavailable", async () => {
      const leaderSend = vi.fn().mockResolvedValue({});
      const { run } = setup({ channels: { [LEADER]: chan(leaderSend) } });
      const result = await run();
      expect(result.logSent).toBe(0);
      expect(leaderSend).toHaveBeenCalledTimes(1);
    });
  });
});
