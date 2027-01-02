import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const txMock = vi.hoisted(() => ({
  $executeRaw: vi.fn(),
  todoPlayerSnapshot: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
  },
  cwlPlayerClanSeason: {
    upsert: vi.fn(),
  },
}));

const prismaMock = vi.hoisted(() => ({
  playerLink: {
    findMany: vi.fn(),
  },
  todoPlayerSnapshot: {
    aggregate: vi.fn(),
    findMany: vi.fn(),
    upsert: vi.fn(),
  },
  fwaPlayerCatalog: {
    findMany: vi.fn(),
  },
  playerCurrent: {
    findMany: vi.fn(),
  },
  fwaClanMemberCurrent: {
    findMany: vi.fn(),
  },
  fwaWarMemberCurrent: {
    findMany: vi.fn(),
  },
  fwaTrackedClanWarRosterCurrent: {
    findMany: vi.fn(),
  },
  fwaTrackedClanWarRosterMemberCurrent: {
    findMany: vi.fn(),
  },
  currentWar: {
    findMany: vi.fn(),
  },
  warAttacks: {
    findMany: vi.fn(),
    groupBy: vi.fn(),
  },
  trackedClan: {
    findMany: vi.fn(),
  },
  raidTrackedClan: {
    findMany: vi.fn(),
  },
  cwlTrackedClan: {
    findMany: vi.fn(),
  },
  cwlEventClan: {
    findMany: vi.fn(),
  },
  currentCwlRound: {
    findMany: vi.fn(),
  },
  cwlRoundMemberCurrent: {
    findMany: vi.fn(),
  },
  cwlRoundMemberHistory: {
    findMany: vi.fn(),
  },
  cwlPlayerClanSeason: {
    findMany: vi.fn(),
    upsert: vi.fn(),
  },
  cwlRotationPlan: {
    findMany: vi.fn(),
  },
  cwlRotationPlanDay: {
    findMany: vi.fn(),
  },
  todoUserUsage: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    upsert: vi.fn(),
  },
  botSetting: {
    findMany: vi.fn(),
  },
  $transaction: vi.fn(async (arg: any) => {
    if (typeof arg === "function") {
      return arg(txMock);
    }
    if (Array.isArray(arg)) return Promise.all(arg);
    return arg;
  }),
}));

/** The one clan format every todo page uses: linked name, then the tag in backticks. */
const clanHeader = (name: string, tag: string) =>
  `[${name}](https://link.clashofclans.com/en?action=OpenClanProfile&tag=${tag.slice(1)}) \`${tag}\``;

function buildMockCurrentCwlEventClanRows(tags: string[]) {
  const observedAt = new Date("2026-03-26T00:00:00.000Z");
  return tags.map((tag, index) => ({
    clanTag: tag,
    eventInstance: {
      id: `mock-cwl-event-${index + 1}`,
      season: "2026-03",
      anchorWarTag: `#MOCKWAR${index + 1}`,
      firstObservedAt: observedAt,
      lastObservedAt: observedAt,
    },
  }));
}

function mockCurrentCwlEventsForRequestedTags() {
  prismaMock.cwlEventClan.findMany.mockImplementation(async (args: any) =>
    buildMockCurrentCwlEventClanRows(args?.where?.clanTag?.in ?? []),
  );
}

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

import {
  buildTodoEmbeds,
  buildTodoRefreshButtonCustomId,
  buildTodoPageButtonCustomId,
  handleTodoPageButtonInteraction,
  handleTodoRefreshButtonInteraction,
  openSelfTodoFromAccounts,
  Todo,
} from "../src/commands/Todo";
import * as TodoServiceModule from "../src/services/TodoService";
import * as guildClanWarOverlay from "../src/services/GuildClanWarOverlay";
import {
  bumpTodoRenderCacheGenerationForUser,
  buildTodoPagesForUser,
  resetTodoRenderCacheForTest,
} from "../src/services/TodoService";
import {
  resetTodoSnapshotServiceForTest,
  todoSnapshotService,
} from "../src/services/TodoSnapshotService";
import {
  CwlTrackedStateRefreshPartialError,
  cwlStateService,
} from "../src/services/CwlStateService";
import { todoLastViewedTypeService } from "../src/services/TodoLastViewedTypeService";
import { cwlRotationService } from "../src/services/CwlRotationService";

type TodoType = "WAR" | "CWL" | "RAIDS" | "GAMES";
const TODO_DEFAULT_EMBED_COLOR = 0x5865f2;
const TODO_INCOMPLETE_EMBED_COLOR = 0xed4245;
const TODO_COMPLETE_EMBED_COLOR = 0x57f287;

function makeTodoInteraction(input: {
  type?: TodoType | null;
  visibility?: "private" | "public" | null;
  userId?: string;
  guildId?: string | null;
}) {
  return {
    user: { id: input.userId ?? "111111111111111111" },
    guildId: input.guildId ?? null,
    options: {
      getString: vi.fn((name: string) => {
        if (name === "type") return input.type ?? null;
        if (name === "visibility") return input.visibility ?? null;
        return null;
      }),
    },
    deferReply: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
    ephemeral: input.visibility !== "public",
  };
}

function makeTodoButtonInteraction(input: {
  customId: string;
  userId?: string;
  messageId?: string;
  guildId?: string | null;
}) {
  return {
    customId: input.customId,
    user: { id: input.userId ?? "111111111111111111" },
    guildId: input.guildId ?? "123456789012345678",
    message: { id: input.messageId ?? "999999999999999999" },
    update: vi.fn().mockResolvedValue(undefined),
    deleteReply: vi.fn().mockResolvedValue(undefined),
    deferUpdate: vi.fn().mockResolvedValue(undefined),
    deferReply: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue(undefined),
    deferred: false,
    replied: false,
  };
}

function makeSnapshotRow(input: {
  playerTag: string;
  playerName: string;
  clanTag?: string | null;
  clanName?: string | null;
  warClanTag?: string | null;
  warClanName?: string | null;
  warOwnerWarId?: number | null;
  warOwnerVerifiedAt?: Date | null;
  cwlClanTag?: string | null;
  cwlClanName?: string | null;
  warActive?: boolean;
  warAttacksUsed?: number;
  warAttacksMax?: number;
  warPhase?: string | null;
  warEndsAt?: Date | null;
  warPosition?: number | null;
  warSourceUpdatedAt?: Date | null;
  clanMembershipObservedAt?: Date | null;
  raidClanTag?: string | null;
  raidClanName?: string | null;
  cwlActive?: boolean;
  cwlAttacksUsed?: number;
  cwlAttacksMax?: number;
  cwlPhase?: string | null;
  cwlEndsAt?: Date | null;
  raidActive?: boolean;
  raidAttacksUsed?: number;
  raidAttacksMax?: number;
  raidEndsAt?: Date | null;
  raidSourceUpdatedAt?: Date | null;
  gamesActive?: boolean;
  gamesPoints?: number | null;
  gamesTarget?: number | null;
  gamesChampionTotal?: number | null;
  gamesSeasonBaseline?: number | null;
  gamesCycleKey?: string | null;
  gamesEndsAt?: Date | null;
  lastUpdatedAt?: Date;
  updatedAt?: Date;
}) {
  const now = new Date("2026-03-26T00:00:00.000Z");
  const hasOwn = <K extends string>(key: K) =>
    Object.prototype.hasOwnProperty.call(input, key);
  return {
    playerTag: input.playerTag,
    playerName: input.playerName,
    clanTag: input.clanTag ?? "#PQL0289",
    clanName: input.clanName ?? "Clan One",
    warClanTag: hasOwn("warClanTag")
      ? input.warClanTag ?? null
      : input.warActive ?? true
        ? input.clanTag ?? "#PQL0289"
        : null,
    warClanName: hasOwn("warClanName")
      ? input.warClanName ?? null
      : input.warActive ?? true
        ? input.clanName ?? "Clan One"
        : null,
    warOwnerWarId: hasOwn("warOwnerWarId") ? input.warOwnerWarId ?? null : null,
    warOwnerVerifiedAt: hasOwn("warOwnerVerifiedAt")
      ? input.warOwnerVerifiedAt ?? null
      : null,
    cwlClanTag: hasOwn("cwlClanTag")
      ? input.cwlClanTag ?? null
      : input.clanTag ?? "#PQL0289",
    cwlClanName: hasOwn("cwlClanName")
      ? input.cwlClanName ?? null
      : input.clanName ?? "Clan One",
    warActive: input.warActive ?? true,
    warAttacksUsed: input.warAttacksUsed ?? 0,
    warAttacksMax: input.warAttacksMax ?? 2,
    warPhase: input.warPhase ?? "battle day",
    warEndsAt: input.warEndsAt ?? new Date("2026-03-31T12:00:00.000Z"),
    warPosition: hasOwn("warPosition") ? input.warPosition ?? null : null,
    warSourceUpdatedAt: hasOwn("warSourceUpdatedAt")
      ? input.warSourceUpdatedAt ?? null
      : null,
    clanMembershipObservedAt: hasOwn("clanMembershipObservedAt")
      ? input.clanMembershipObservedAt ?? null
      : null,
    raidClanTag: hasOwn("raidClanTag")
      ? input.raidClanTag ?? null
      : input.raidActive ?? true
        ? input.clanTag ?? "#PQL0289"
        : null,
    raidClanName: hasOwn("raidClanName")
      ? input.raidClanName ?? null
      : input.raidActive ?? true
        ? input.clanName ?? "Clan One"
        : null,
    cwlActive: input.cwlActive ?? true,
    cwlAttacksUsed: input.cwlAttacksUsed ?? 0,
    cwlAttacksMax: input.cwlAttacksMax ?? 1,
    cwlPhase: hasOwn("cwlPhase") ? input.cwlPhase ?? null : "preparation",
    cwlEndsAt: hasOwn("cwlEndsAt")
      ? input.cwlEndsAt ?? null
      : new Date("2026-03-30T12:00:00.000Z"),
    raidActive: input.raidActive ?? true,
    raidAttacksUsed: input.raidAttacksUsed ?? 0,
    raidAttacksMax: input.raidAttacksMax ?? 6,
    raidEndsAt: input.raidEndsAt ?? new Date("2026-03-29T07:00:00.000Z"),
    raidSourceUpdatedAt: hasOwn("raidSourceUpdatedAt")
      ? input.raidSourceUpdatedAt ?? null
      : null,
    gamesActive: input.gamesActive ?? true,
    gamesPoints: input.gamesPoints === undefined ? 1200 : input.gamesPoints,
    gamesTarget: input.gamesTarget === undefined ? 4000 : input.gamesTarget,
    gamesChampionTotal:
      input.gamesChampionTotal === undefined ? 1200 : input.gamesChampionTotal,
    gamesSeasonBaseline:
      input.gamesSeasonBaseline === undefined ? 0 : input.gamesSeasonBaseline,
    gamesCycleKey: input.gamesCycleKey === undefined ? "cycle-2026-03" : input.gamesCycleKey,
    gamesEndsAt: input.gamesEndsAt ?? new Date("2026-03-28T08:00:00.000Z"),
    lastUpdatedAt: input.lastUpdatedAt ?? now,
    updatedAt: input.updatedAt ?? now,
  };
}

function makeCocServiceSpy() {
  return {
    getPlayerRaw: vi.fn(),
    getCurrentWar: vi.fn(),
    getClanWarLeagueGroup: vi.fn(),
    getClanWarLeagueWar: vi.fn(),
  };
}

function getReplyDescription(interaction: any): string {
  const payload = interaction.editReply.mock.calls[0]?.[0] as any;
  return String(payload?.embeds?.[0]?.toJSON?.().description ?? "");
}

function getReplyContent(interaction: any): string {
  const payload = interaction.editReply.mock.calls[0]?.[0] as any;
  return String(payload?.content ?? "");
}

function getReplyTitle(interaction: any): string {
  const payload = interaction.editReply.mock.calls[0]?.[0] as any;
  return String(payload?.embeds?.[0]?.toJSON?.().title ?? "");
}

function getReplyColor(interaction: any): number | null {
  const payload = interaction.editReply.mock.calls[0]?.[0] as any;
  const color = payload?.embeds?.[0]?.toJSON?.().color;
  return typeof color === "number" ? color : null;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let offset = 0;
  let count = 0;
  while (offset < haystack.length) {
    const index = haystack.indexOf(needle, offset);
    if (index < 0) break;
    count += 1;
    offset = index + needle.length;
  }
  return count;
}

function expectTodoLegendWithLastUpdated(
  description: string,
  label = "last updated",
): void {
  expect(description).toContain(`:hourglass: ${label} <t:`);
  expect(description).toMatch(
    new RegExp(`:hourglass: ${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} <t:\\d+:R>`),
  );
  expect(description).not.toContain(":hourglass: snapshot may be out of date");
}

function expectTodoLegendUnknown(
  description: string,
  label = "last updated",
): void {
  expect(description).toContain(`:hourglass: ${label} unknown`);
  expect(description).not.toContain(`:hourglass: ${label} <t:`);
  expect(description).not.toContain(":hourglass: snapshot may be out of date");
}

function expectTodoPagesLastUpdatedAt(
  pages: Record<TodoType, string>,
  timestamp: Date,
  warLabel = "last updated",
): void {
  const unix = Math.floor(timestamp.getTime() / 1000);
  const expected = `:hourglass: last updated <t:${unix}:R>`;
  expect(pages.WAR).toContain(`:hourglass: ${warLabel} <t:${unix}:R>`);
  expect(pages.CWL).toContain(expected);
  expect(pages.RAIDS).toContain(expected);
  expect(pages.GAMES).toContain(expected);
}

describe("/todo command", () => {
  it("builds full ordered continuation embeds for a long todo page", () => {
    const rows = Array.from({ length: 180 }, (_, index) => `${index + 1}. ${"Account status detail ".repeat(3)}#TAG${String(index).padStart(4, "0")}`);
    const pageText = rows.join("\n");
    const embeds = buildTodoEmbeds({
      selectedType: "WAR",
      linkedPlayerCount: rows.length,
      pageText,
      sidebarState: "incomplete",
    });
    expect(embeds).not.toBeNull();
    expect(embeds!.length).toBeGreaterThan(1);
    expect(embeds!.map((embed) => embed.data.description).join("\n")).toBe(pageText);
    expect(embeds![0]?.data.title).toBe("Todo - WAR");
    expect(embeds!.at(-1)?.data.footer?.text).toContain("Linked players: 180");
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    resetTodoRenderCacheForTest();
    resetTodoSnapshotServiceForTest();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-26T00:00:00.000Z"));

    prismaMock.playerLink.findMany.mockReset();
    prismaMock.todoPlayerSnapshot.aggregate.mockReset();
    prismaMock.todoPlayerSnapshot.findMany.mockReset();
    prismaMock.todoPlayerSnapshot.upsert.mockReset();
    txMock.$executeRaw.mockReset();
    txMock.todoPlayerSnapshot.findUnique.mockReset();
    txMock.todoPlayerSnapshot.upsert.mockReset();
    txMock.cwlPlayerClanSeason.upsert.mockReset();
    prismaMock.fwaPlayerCatalog.findMany.mockReset();
    prismaMock.fwaClanMemberCurrent.findMany.mockReset();
    prismaMock.fwaWarMemberCurrent.findMany.mockReset();
    prismaMock.currentWar.findMany.mockReset();
    prismaMock.warAttacks.findMany.mockReset();
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockReset();
    prismaMock.trackedClan.findMany.mockReset();
    prismaMock.raidTrackedClan.findMany.mockReset();
    prismaMock.cwlTrackedClan.findMany.mockReset();
    prismaMock.cwlEventClan.findMany.mockReset();
    prismaMock.currentCwlRound.findMany.mockReset();
    prismaMock.cwlRoundMemberCurrent.findMany.mockReset();
    prismaMock.cwlPlayerClanSeason.findMany.mockReset();
    prismaMock.cwlPlayerClanSeason.upsert.mockReset();
    prismaMock.cwlRotationPlan.findMany.mockReset();
    prismaMock.cwlRotationPlanDay.findMany.mockReset();
    prismaMock.todoUserUsage.findMany.mockReset();
    prismaMock.todoUserUsage.findUnique.mockReset();
    prismaMock.todoUserUsage.upsert.mockReset();
    prismaMock.currentCwlRound.findMany = vi.fn(async () => []);
    prismaMock.cwlRoundMemberCurrent.findMany = vi.fn(async () => []);
    prismaMock.cwlRotationPlan.findMany = vi.fn(async () => []);
    prismaMock.cwlRotationPlanDay.findMany = vi.fn(async () => []);
    vi.spyOn(cwlRotationService, "listActivePlanExports").mockResolvedValue([]);
    prismaMock.botSetting.findMany.mockReset();
    prismaMock.playerCurrent.findMany.mockResolvedValue([]);
    mockCurrentCwlEventsForRequestedTags();
    prismaMock.$transaction.mockClear();
    txMock.$executeRaw.mockResolvedValue(1);
    txMock.todoPlayerSnapshot.findUnique.mockResolvedValue(null);

    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 0 },
      _max: { updatedAt: null },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaWarMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    prismaMock.warAttacks.findMany.mockResolvedValue([]);
    prismaMock.warAttacks.groupBy.mockReset();
    prismaMock.warAttacks.groupBy.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        sourceWarId: 1001,
        sourceWarStartTime: new Date("2026-03-25T12:00:00.000Z"),
        sourceWarEndTime: new Date("2026-03-26T12:00:00.000Z"),
        sourceWarState: "inWar",
        sourceCurrentWarUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        sourceUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        observedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        clanTag: "#2QG2C08UP",
        sourceWarId: 1002,
        sourceWarStartTime: new Date("2026-03-25T12:00:00.000Z"),
        sourceWarEndTime: new Date("2026-03-26T12:00:00.000Z"),
        sourceWarState: "preparation",
        sourceCurrentWarUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        sourceUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        observedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        playerTag: "#PYLQ0289",
        position: 8,
        playerName: "Alpha",
        townHall: 15,
      },
      {
        clanTag: "#PQL0289",
        playerTag: "#QGRJ2222",
        position: 1,
        playerName: "Bravo",
        townHall: 14,
      },
      {
        clanTag: "#2QG2C08UP",
        playerTag: "#CUV9082",
        position: 9,
        playerName: "Charlie",
        townHall: 13,
      },
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([
      { clanTag: "#PQL0289" },
    ]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.currentCwlRound.findMany = vi.fn(async () => []);
    prismaMock.cwlRoundMemberCurrent.findMany = vi.fn(async () => []);
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([]);
    prismaMock.cwlPlayerClanSeason.upsert.mockResolvedValue(undefined);
    prismaMock.todoUserUsage.findMany.mockResolvedValue([]);
    prismaMock.todoUserUsage.findUnique.mockResolvedValue({
      discordUserId: "111111111111111111",
    });
    prismaMock.todoUserUsage.upsert.mockResolvedValue(undefined);
    prismaMock.botSetting.findMany.mockResolvedValue([]);
    vi.spyOn(todoSnapshotService, "refreshSnapshotsForPlayerTags").mockResolvedValue({
      playerCount: 0,
      updatedCount: 0,
    });
    vi.spyOn(todoLastViewedTypeService, "getLastViewedType").mockResolvedValue(null);
    vi.spyOn(todoLastViewedTypeService, "setLastViewedType").mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("returns a clear error when the invoking user has no linked tags", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([]);
    const refreshSpy = vi.spyOn(todoSnapshotService, "refreshSnapshotsForPlayerTags");
    const interaction = makeTodoInteraction({ type: "WAR" });

    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("no_linked_tags"),
    );
    expect(refreshSpy).not.toHaveBeenCalled();
  });

  it("defers publicly when /todo visibility:public is requested", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([]);
    const interaction = makeTodoInteraction({
      type: "WAR",
      visibility: "public",
    });

    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: false });
  });

  it("defers ephemerally when /todo visibility:private is requested", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([]);
    const interaction = makeTodoInteraction({
      type: "WAR",
      visibility: "private",
    });

    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
  });

  it("defaults /todo visibility to private when omitted", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([]);
    const interaction = makeTodoInteraction({ type: "WAR" });

    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
  });

  it("hydrates invoking-user snapshots on first /todo use and marks the user activated", async () => {
    const refreshSpy = vi
      .spyOn(todoSnapshotService, "refreshSnapshotsForPlayerTags")
      .mockResolvedValue({ playerCount: 2, updatedCount: 2 });
    prismaMock.todoUserUsage.findUnique.mockResolvedValue(null);
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 2 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
      }),
    ]);
    const interaction = makeTodoInteraction({ type: "WAR" });
    const cocService = makeCocServiceSpy();

    await Todo.run({} as any, interaction as any, cocService as any);

    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(refreshSpy).toHaveBeenCalledWith({
      playerTags: ["#PYLQ0289", "#QGRJ2222"],
      cocService: expect.anything(),
      includeNonTrackedCwlRefresh: true,
    });
    expect(prismaMock.todoUserUsage.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { discordUserId: interaction.user.id },
        create: expect.objectContaining({
          discordUserId: interaction.user.id,
        }),
        update: expect.objectContaining({
          lastUsedAt: expect.any(Date),
        }),
      }),
    );
    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    expect(payload?.content).toContain("First-time `/todo` use may take longer");
    expect(payload?.embeds?.length).toBe(1);
  });

  it("serves snapshot output without on-demand refresh once the user is activated", async () => {
    prismaMock.todoUserUsage.findUnique.mockResolvedValue({
      discordUserId: "111111111111111111",
    });
    const refreshSpy = vi.spyOn(todoSnapshotService, "refreshSnapshotsForPlayerTags");
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      (() => {
        const row = makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        }) as any;
        row.lastUpdatedAt = null;
        row.updatedAt = null;
        return row;
      })(),
    ]);
    const interaction = makeTodoInteraction({ type: "WAR" });

    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    expect(refreshSpy).not.toHaveBeenCalled();
    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    expect(payload?.content).toBeNull();
  });

  it("builds from snapshots, opens on requested page, and avoids live coc aggregation", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 2 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        cwlAttacksUsed: 1,
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        cwlAttacksUsed: 0,
      }),
    ]);
    prismaMock.currentCwlRound.findMany.mockResolvedValue([
      {
        season: "2026-03",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        roundDay: 1,
        roundState: "idle",
        startTime: null,
        endTime: null,
        sourceUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);

    const cocService = makeCocServiceSpy();
    const interaction = makeTodoInteraction({ type: "CWL" });
    await Todo.run({} as any, interaction as any, cocService as any);

    const description = getReplyDescription(interaction);
    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    expect(getReplyTitle(interaction)).toBe("Todo - CWL");
    expectTodoLegendWithLastUpdated(description);
    expect(description).toContain("CWL Status: Not in war yet");
    expect(description).toContain(
      "[Clan One](https://link.clashofclans.com/en?action=OpenClanProfile&tag=PQL0289) `#PQL0289` - prep ends <t:",
    );
    expect(description).toContain(":black_circle: Alpha - `0 / 0`");
    expect(payload.components[0].components.map((b: any) => b.toJSON().label)).toEqual([
      "WAR",
      "CWL",
      "RAIDS",
      "GAMES",
    ]);
    const refreshButton = payload.components[1].components[0].toJSON();
    expect(refreshButton.label).toBeUndefined();
    expect(refreshButton.emoji?.name).toBe("🔄");
    expect(cocService.getPlayerRaw).not.toHaveBeenCalled();
    expect(cocService.getCurrentWar).not.toHaveBeenCalled();
    expect(cocService.getClanWarLeagueGroup).not.toHaveBeenCalled();
    expect(cocService.getClanWarLeagueWar).not.toHaveBeenCalled();
  });

  it("uses the invoking guild's authoritative current-war row and keeps cache isolated across guild scopes", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: true,
        warPhase: "battle day",
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:", name: "Clan One" },
    ]);
    prismaMock.currentWar.findMany.mockImplementation(async (args: any) => {
      expect(args.where.clanTag.in).toEqual(["#PQL0289"]);
      const guildId = String(args.where.guildId ?? "");
      if (guildId === "guild-a") {
        return [
          {
            clanTag: "#PQL0289",
            clanName: "Clan One",
            warId: 1001,
            startTime: new Date("2026-03-25T12:00:00.000Z"),
            matchType: "BL",
            inferredMatchType: false,
            outcome: null,
            state: "inWar",
            updatedAt: new Date("2026-03-26T00:00:00.000Z"),
          },
        ];
      }
      if (guildId === "guild-b") {
        return [
          {
            clanTag: "#PQL0289",
            clanName: "Clan One",
            warId: 1002,
            startTime: new Date("2026-03-25T12:00:00.000Z"),
            matchType: "MM",
            inferredMatchType: true,
            outcome: null,
            state: "inWar",
            updatedAt: new Date("2026-03-26T00:10:00.000Z"),
          },
        ];
      }
      throw new Error(`Unexpected guild scope: ${guildId || "<dm>"}`);
    });
    prismaMock.warAttacks.findMany.mockResolvedValue([]);

    const firstInteraction = makeTodoInteraction({ type: "WAR", guildId: "guild-a" });
    await Todo.run({} as any, firstInteraction as any, makeCocServiceSpy() as any);
    const firstDescription = getReplyDescription(firstInteraction);
    expect(firstDescription).toContain(":black_circle:");
    expect(firstDescription).not.toContain(":white_circle:");

    const secondInteraction = makeTodoInteraction({ type: "WAR", guildId: "guild-b" });
    await Todo.run({} as any, secondInteraction as any, makeCocServiceSpy() as any);
    const secondDescription = getReplyDescription(secondInteraction);
    expect(secondDescription).toContain(":white_circle:");
    expect(secondDescription).not.toContain(":black_circle:");
    expect(prismaMock.currentWar.findMany).toHaveBeenCalledTimes(2);
    expect(prismaMock.currentWar.findMany.mock.calls[0]?.[0]?.where?.guildId).toBe("guild-a");
    expect(prismaMock.currentWar.findMany.mock.calls[1]?.[0]?.where?.guildId).toBe("guild-b");
  });

  it("renders DM fallback rows with confirmed header preference and newest live-war identity", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: true,
        warOwnerWarId: 1002,
        warAttacksUsed: 1,
        warAttacksMax: 2,
        warPhase: "battle day",
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:", name: "Clan One" },
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        playerTag: "#PYLQ0289",
        position: 3,
        playerName: "Alpha",
        townHall: 15,
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "BL",
        inferredMatchType: false,
        outcome: null,
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warId: 1002,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "MM",
        inferredMatchType: true,
        outcome: null,
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:10:00.000Z"),
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([
      {
        warId: 1001,
        clanTag: "#PQL0289",
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#PYLQ0289",
        playerPosition: 8,
        attacksUsed: 1,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: 9,
        stars: 1,
        attackSeenAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        warId: 1002,
        clanTag: "#PQL0289",
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#PYLQ0289",
        playerPosition: 3,
        attacksUsed: 1,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: 4,
        stars: 3,
        attackSeenAt: new Date("2026-03-26T00:10:00.000Z"),
      },
    ]);

    const dmInteraction = makeTodoInteraction({ type: "WAR" });
    await Todo.run({} as any, dmInteraction as any, makeCocServiceSpy() as any);

    const dmDescription = getReplyDescription(dmInteraction);
    expect(dmDescription).toContain(`**${clanHeader("Clan One", "#PQL0289")} :black_circle: - war ends <t:`);
    expect(dmDescription).toContain("- #3 Alpha - `1 / 2` | :dagger: #4");
    expect(dmDescription).not.toContain(":dagger: #9");
    expect(dmDescription).not.toContain(":white_circle:");
  });

  it("renders unresolved DM match state as :grey_question: instead of MM", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: true,
        warPhase: "battle day",
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:", name: "Clan One" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warId: 1003,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: null,
        inferredMatchType: true,
        outcome: null,
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:20:00.000Z"),
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        playerTag: "#PYLQ0289",
        position: 3,
        playerName: "Alpha",
        townHall: 15,
      },
    ]);

    const dmInteraction = makeTodoInteraction({ type: "WAR" });
    await Todo.run({} as any, dmInteraction as any, makeCocServiceSpy() as any);

    const dmDescription = getReplyDescription(dmInteraction);
    expect(dmDescription).toContain(":grey_question:");
    expect(dmDescription).not.toContain(":white_circle:");
  });

  it("shows unknown freshness when the displayed source timestamps are unavailable", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: null },
    });
    const unknownSnapshot = makeSnapshotRow({
      playerTag: "#PYLQ0289",
      playerName: "Alpha",
    }) as any;
    unknownSnapshot.lastUpdatedAt = new Date(0);
    unknownSnapshot.updatedAt = new Date("2026-03-26T00:00:00.000Z");
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([unknownSnapshot]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([]);
    prismaMock.botSetting.findMany.mockResolvedValue([]);
    prismaMock.currentCwlRound.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
    vi.spyOn(cwlRotationService, "listActivePlanExports").mockResolvedValue([]);
    vi.spyOn(todoSnapshotService, "refreshSnapshotsForPlayerTags").mockResolvedValue({
      playerCount: 1,
      updatedCount: 0,
    });

    const pages = await buildTodoPagesForUser({
      discordUserId: "111111111111111111",
      cocService: makeCocServiceSpy() as any,
    });

    expectTodoLegendUnknown(pages.pages.WAR, "war data updated");
    expectTodoLegendUnknown(pages.pages.CWL);
    expectTodoLegendUnknown(pages.pages.RAIDS);
    expectTodoLegendUnknown(pages.pages.GAMES);
  });

  it("shows the first-run notice and refreshes non-tracked CWL clans on initial CWL /todo renders", async () => {
    const refreshSpy = vi
      .spyOn(todoSnapshotService, "refreshSnapshotsForPlayerTags")
      .mockResolvedValue({ playerCount: 2, updatedCount: 2 });
    prismaMock.todoUserUsage.findUnique.mockResolvedValueOnce(null);
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 2 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        cwlClanTag: "#PQL0289",
        cwlClanName: "Tracked Clan",
        cwlAttacksUsed: 1,
        cwlAttacksMax: 1,
        cwlPhase: "battle day",
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        cwlClanTag: "#QGRJ",
        cwlClanName: "Nontracked Clan",
        cwlActive: false,
        cwlAttacksUsed: 0,
        cwlAttacksMax: 0,
        cwlPhase: "battle day",
        cwlEndsAt: new Date("2026-03-30T12:00:00.000Z"),
      }),
    ]);

    const interaction = makeTodoInteraction({ type: "CWL" });

    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    expect(refreshSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        playerTags: ["#PYLQ0289", "#QGRJ2222"],
        includeNonTrackedCwlRefresh: true,
      }),
    );
    expect(getReplyContent(interaction)).toContain(
      "The first /todo CWL run may take a bit longer while CWL state is refreshed.",
    );
    const description = getReplyDescription(interaction);
    expect(description).toContain("Tracked Clan");
    expect(description).not.toContain("Nontracked Clan");
    expect(description).not.toContain("#QGRJ");
    expect(description).not.toContain("Bravo - `0 / 0`");
  });

  it("forwards refreshTrackedCwlStateFirst through the bounded initial CWL /todo refresh", async () => {
    const trackedRefreshSpy = vi
      .spyOn(cwlStateService, "refreshTrackedCwlStateForPlayerTags")
      .mockResolvedValue({
        season: "2026-03",
        trackedClanCount: 0,
        refreshedClanCount: 0,
        currentRoundCount: 0,
        currentMemberCount: 0,
        historyRoundCount: 0,
        historyMemberCount: 0,
      });
    const refreshSpy = vi
      .spyOn(todoSnapshotService, "refreshSnapshotsForPlayerTags")
      .mockResolvedValue({ playerCount: 1, updatedCount: 1 });
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        cwlAttacksUsed: 0,
        cwlPhase: "preparation",
      }),
    ]);

    const interaction = makeTodoInteraction({ type: "CWL" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    expect(trackedRefreshSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        playerTags: ["#PYLQ0289"],
        cocService: expect.anything(),
      }),
    );
    expect(refreshSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        includeNonTrackedCwlRefresh: true,
      }),
    );
  });

  it("opens no-arg /todo on the remembered page when one exists", async () => {
    vi.spyOn(todoLastViewedTypeService, "getLastViewedType").mockResolvedValue("RAIDS");
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        raidAttacksUsed: 3,
      }),
    ]);
    const interaction = makeTodoInteraction({ type: null });

    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    expect(getReplyTitle(interaction)).toBe("Todo - RAIDS");
  });

  it("uses the same CWL prep rendering when no-arg /todo opens on the remembered CWL page", async () => {
    vi.spyOn(todoLastViewedTypeService, "getLastViewedType").mockResolvedValue("CWL");
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        cwlPhase: "preparation",
        cwlEndsAt: new Date("2026-03-30T12:00:00.000Z"),
      }),
    ]);
    prismaMock.currentCwlRound.findMany.mockResolvedValue([
      {
        season: "2026-03",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        roundDay: 1,
        roundState: "idle",
        startTime: null,
        endTime: null,
        sourceUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    const interaction = makeTodoInteraction({ type: null });

    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(getReplyTitle(interaction)).toBe("Todo - CWL");
    expectTodoLegendWithLastUpdated(description);
    expect(description).toContain("CWL Status: Not in war yet");
    expect(description).toContain(":black_circle: Alpha - `0 / 0`");
  });

  it("falls back to default WAR page for no-arg /todo when no remembered page exists", async () => {
    vi.spyOn(todoLastViewedTypeService, "getLastViewedType").mockResolvedValue(null);
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        warAttacksUsed: 1,
      }),
    ]);
    const interaction = makeTodoInteraction({ type: null });

    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    expect(getReplyTitle(interaction)).toBe("Todo - WAR");
  });

  it("honors explicit type over remembered page and updates remembered page", async () => {
    vi.spyOn(todoLastViewedTypeService, "getLastViewedType").mockResolvedValue("WAR");
    const setSpy = vi
      .spyOn(todoLastViewedTypeService, "setLastViewedType")
      .mockResolvedValue(undefined);
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        gamesPoints: 3500,
      }),
    ]);
    const interaction = makeTodoInteraction({ type: "GAMES" });

    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    expect(getReplyTitle(interaction)).toBe("Todo - GAMES");
    expect(setSpy).toHaveBeenCalledWith({
      discordUserId: "111111111111111111",
      type: "GAMES",
    });
  });

  it("falls back safely when remembered page value is invalid", async () => {
    vi
      .spyOn(todoLastViewedTypeService, "getLastViewedType")
      .mockResolvedValue("INVALID_PAGE" as unknown as TodoType);
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        warAttacksUsed: 1,
      }),
    ]);
    const interaction = makeTodoInteraction({ type: null });

    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    expect(getReplyTitle(interaction)).toBe("Todo - WAR");
  });

  it("renders WAR headers with match indicator, no badge or warning, and suppresses preparation attack detail", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
      { playerTag: "#CUV9082", createdAt: new Date("2026-03-03T00:00:00.000Z") },
      { playerTag: "#LQ9P8R2", createdAt: new Date("2026-03-04T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 4 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        warActive: true,
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warAttacksUsed: 0,
        warPhase: "battle day",
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warOwnerWarId: 1001,
        warAttacksUsed: 1,
        warPhase: "battle day",
      }),
      makeSnapshotRow({
        playerTag: "#CUV9082",
        playerName: "Charlie",
        clanTag: "#2QG2C08UP",
        clanName: "Clan Two",
        warAttacksUsed: 2,
        warPhase: "preparation",
        warEndsAt: new Date("2026-03-30T18:00:00.000Z"),
      }),
      makeSnapshotRow({
        playerTag: "#LQ9P8R2",
        playerName: "Delta",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: false,
        warAttacksUsed: 0,
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:" },
      { tag: "#2QG2C08UP", clanBadge: ":ak:" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: "WIN",
        state: "inWar",
        clanStars: 78,
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        clanTag: "#2QG2C08UP",
        warId: 1002,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "BL",
        outcome: null,
        state: "preparation",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([
      {
        warId: 1001,
        clanTag: "#PQL0289",
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#PYLQ0289",
        playerPosition: 8,
        attacksUsed: 0,
        attackOrder: 0,
        attackNumber: 0,
        defenderPosition: null,
        stars: 0,
        attackSeenAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        warId: 1001,
        clanTag: "#PQL0289",
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#QGRJ2222",
        playerPosition: 1,
        attacksUsed: 1,
        attackOrder: 0,
        attackNumber: 0,
        defenderPosition: null,
        stars: 0,
        attackSeenAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        warId: 1001,
        clanTag: "#PQL0289",
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#QGRJ2222",
        playerPosition: 1,
        attacksUsed: 1,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: 8,
        stars: 3,
        attackSeenAt: new Date("2026-03-26T00:05:00.000Z"),
      },
      {
        warId: 1002,
        clanTag: "#2QG2C08UP",
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#CUV9082",
        playerPosition: 9,
        attacksUsed: 2,
        attackOrder: 0,
        attackNumber: 0,
        defenderPosition: null,
        stars: 0,
        attackSeenAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        warId: 1002,
        clanTag: "#2QG2C08UP",
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#CUV9082",
        playerPosition: 9,
        attacksUsed: 2,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: 8,
        stars: 3,
        attackSeenAt: new Date("2026-03-26T00:10:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        playerTag: "#PYLQ0289",
        position: 8,
        playerName: "Alpha",
        townHall: 15,
      },
      {
        clanTag: "#PQL0289",
        playerTag: "#QGRJ2222",
        position: 1,
        playerName: "Bravo",
        townHall: 14,
      },
      {
        clanTag: "#2QG2C08UP",
        playerTag: "#CUV9082",
        position: 9,
        playerName: "Charlie",
        townHall: 13,
      },
    ]);
    prismaMock.fwaWarMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        playerTag: "#PYLQ0289",
        position: 8,
        attacks: 0,
        defender1Position: null,
        stars1: null,
        defender2Position: null,
        stars2: null,
        sourceSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        clanTag: "#PQL0289",
        playerTag: "#QGRJ2222",
        position: 1,
        attacks: 1,
        defender1Position: 3,
        stars1: 1,
        defender2Position: null,
        stars2: null,
        sourceSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        clanTag: "#2QG2C08UP",
        playerTag: "#CUV9082",
        position: 9,
        attacks: 2,
        defender1Position: 8,
        stars1: 3,
        defender2Position: 1,
        stars2: 1,
        sourceSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);

    const interaction = makeTodoInteraction({ type: "WAR" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(getReplyTitle(interaction)).toBe("Todo - WAR");
    expect(getReplyColor(interaction)).toBe(TODO_INCOMPLETE_EMBED_COLOR);
    expect(description).toContain("war status: 1 / 6 attacks completed");
    expect(description).not.toContain("Linked players:");
    expect(description).not.toMatch(/⚠️|:rd:|:ak:/);
    expect(description).toContain(`**${clanHeader("Clan One", "#PQL0289")} :green_circle: - war ends <t:`);
    expect(description).toContain(`**${clanHeader("Clan Two", "#2QG2C08UP")} :black_circle: - prep ends <t:`);
    expect(description).toContain("- #8 Alpha - `0 / 2`");
    expect(description).toContain("- #1 Bravo - `1 / 2` | :dagger: #8 ★ ★ ★");
    expect(description).toContain("- #9 Charlie - `0 / 2`");
    expect(description).not.toContain("- #9 Charlie - `2 / 2`");
    expect(description).not.toContain("**Not in active war**");
    expect(description).not.toContain("Delta #LQ9P8R2");
  });

  it.each([
    { label: "99 stars", matchType: "FWA", outcome: "WIN", state: "inWar", phase: "battle day", clanStars: 99 },
    { label: "100 stars", matchType: "FWA", outcome: "WIN", state: "inWar", phase: "battle day", clanStars: 100 },
    { label: "101 stars", matchType: "FWA", outcome: "WIN", state: "inWar", phase: "battle day", clanStars: 101 },
    { label: "FWA loss", matchType: "FWA", outcome: "LOSE", state: "inWar", phase: "battle day", clanStars: 78 },
    { label: "BL", matchType: "BL", outcome: "WIN", state: "inWar", phase: "battle day", clanStars: 78 },
    { label: "MM", matchType: "MM", outcome: "WIN", state: "inWar", phase: "battle day", clanStars: 78 },
    { label: "SKIP", matchType: "SKIP", outcome: "WIN", state: "inWar", phase: "battle day", clanStars: 78 },
    { label: "unresolved", matchType: null, outcome: "WIN", state: "inWar", phase: "battle day", clanStars: 78 },
    { label: "preparation", matchType: "FWA", outcome: "WIN", state: "preparation", phase: "preparation", clanStars: 78 },
    { label: "unknown stars", matchType: "FWA", outcome: "WIN", state: "inWar", phase: "battle day", clanStars: null },
  ])("adds no win-star warning or clan badge ($label)", async (scenario) => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 2 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: true,
        warPhase: scenario.phase,
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: true,
        warPhase: scenario.phase,
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:", name: "Clan One" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: scenario.matchType,
        outcome: scenario.outcome,
        state: scenario.state,
        clanStars: scenario.clanStars,
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);

    const pages = await buildTodoPagesForUser({
      discordUserId: "111111111111111111",
      nowMs: new Date("2026-03-26T00:00:00.000Z").getTime(),
    });
    const description = pages.pages.WAR;

    expect(description).toContain(clanHeader("Clan One", "#PQL0289"));
    expect(description).not.toMatch(/⚠️|:rd:|below 100/);
  });

  it("adds no warning legend for multiple FWA win clans below 100 stars", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#CUV9082", createdAt: new Date("2026-03-02T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 2 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: true,
        warPhase: "battle day",
      }),
      makeSnapshotRow({
        playerTag: "#CUV9082",
        playerName: "Charlie",
        clanTag: "#2QG2C08UP",
        clanName: "Clan Two",
        warActive: true,
        warPhase: "battle day",
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:", name: "Clan One" },
      { tag: "#2QG2C08UP", clanBadge: ":ak:", name: "Clan Two" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: "WIN",
        state: "inWar",
        clanStars: 78,
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        clanTag: "#2QG2C08UP",
        clanName: "Clan Two",
        warId: 1002,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: "WIN",
        state: "inWar",
        clanStars: 99,
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);

    const pages = await buildTodoPagesForUser({
      discordUserId: "111111111111111111",
      nowMs: new Date("2026-03-26T00:00:00.000Z").getTime(),
    });
    const description = pages.pages.WAR;

    expect(description).toContain(`**${clanHeader("Clan One", "#PQL0289")}`);
    expect(description).toContain(`**${clanHeader("Clan Two", "#2QG2C08UP")}`);
    expect(description).not.toMatch(/⚠️|:rd:|:ak:|below 100/);
  });

  describe("war data freshness and clan-wide standings", () => {
    const now = new Date("2026-03-26T00:00:00.000Z");
    const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
    const unix = (date: Date) => Math.floor(date.getTime() / 1000);
    const warStart = new Date("2026-03-25T12:00:00.000Z");
    const warEnd = new Date("2026-03-26T12:00:00.000Z");

    function arrange(input: {
      phase?: string;
      endsAt?: Date;
      snapshotWarSeenAt?: Date | null;
      pollSeenAt?: Date | null;
      clanStars?: number | null;
      opponentStars?: number | null;
      currentWarEndTime?: Date;
      matchType?: string;
    } = {}) {
      const preparation = (input.phase ?? "battle day") === "preparation";
      prismaMock.playerLink.findMany.mockResolvedValue([{ playerTag: "#PYLQ0289", createdAt: now }]);
      prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({ _count: { _all: 1 }, _max: { updatedAt: now } });
      prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
        makeSnapshotRow({
          playerTag: "#PYLQ0289",
          playerName: "Alpha",
          clanTag: "#PQL0289",
          clanName: "Clan One",
          warOwnerWarId: 1001,
          warPosition: 8,
          warAttacksUsed: 1,
          warPhase: input.phase ?? "battle day",
          warEndsAt: input.endsAt ?? (preparation ? warStart : warEnd),
          warSourceUpdatedAt: input.snapshotWarSeenAt ?? null,
          cwlActive: false,
          raidActive: false,
        }),
      ]);
      prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#PQL0289", clanBadge: ":rd:", name: "Clan One" }]);
      prismaMock.currentWar.findMany.mockResolvedValue([
        {
          clanTag: "#PQL0289",
          clanName: "Clan One",
          warId: 1001,
          startTime: warStart,
          endTime: input.currentWarEndTime ?? warEnd,
          matchType: input.matchType ?? "FWA",
          outcome: "WIN",
          state: preparation ? "preparation" : "inWar",
          clanStars: input.clanStars === undefined ? 78 : input.clanStars,
          opponentStars: input.opponentStars === undefined ? 44 : input.opponentStars,
          updatedAt: now,
        },
      ]);
      prismaMock.warAttacks.findMany.mockResolvedValue([
        {
          warId: 1001,
          clanTag: "#PQL0289",
          warStartTime: warStart,
          playerTag: "#PYLQ0289",
          playerPosition: 8,
          attacksUsed: 1,
          attackOrder: 1,
          attackNumber: 1,
          defenderPosition: 4,
          stars: 3,
          attackSeenAt: ago(20 * 60),
        },
      ]);
      prismaMock.warAttacks.groupBy.mockResolvedValue(
        input.pollSeenAt ? [{ clanTag: "#PQL0289", _max: { updatedAt: input.pollSeenAt } }] : [],
      );
    }

    async function warPage(): Promise<string> {
      const interaction = makeTodoInteraction({ type: "WAR" });
      await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);
      return getReplyDescription(interaction);
    }

    it("dates war data by the latest observation of the war, not by when an old attack was first seen", async () => {
      arrange({ pollSeenAt: ago(2), snapshotWarSeenAt: ago(20 * 60) });

      const description = await warPage();

      expect(description).toContain(`:hourglass: war data updated <t:${unix(ago(2))}:R>`);
      expect(description).not.toContain(`<t:${unix(ago(20 * 60))}:R>`);
      expect(prismaMock.warAttacks.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({ where: { OR: [{ clanTag: "#PQL0289", warId: 1001 }] } }),
      );
    });

    it("keeps a genuinely stale war observation stale and marks the unfinished row", async () => {
      arrange({ pollSeenAt: ago(5 * 60) });

      const description = await warPage();

      expect(description).toContain(`:hourglass: war data updated <t:${unix(ago(5 * 60))}:R>`);
      expect(description).toContain("`1 / 2` - :hourglass:");
    });

    it("says the update time is unknown when the war was never observed, whatever the attack dates say", async () => {
      arrange({ pollSeenAt: null, snapshotWarSeenAt: null });

      expectTodoLegendUnknown(await warPage(), "war data updated");
    });

    it("never borrows another war's observation or score", async () => {
      arrange({ currentWarEndTime: new Date("2026-03-24T12:00:00.000Z"), pollSeenAt: ago(1), snapshotWarSeenAt: ago(90) });
      prismaMock.currentWar.findMany.mockResolvedValue([
        {
          clanTag: "#PQL0289", warId: 999, startTime: new Date("2026-03-23T12:00:00.000Z"),
          endTime: new Date("2026-03-24T12:00:00.000Z"), matchType: "FWA", outcome: "WIN", state: "inWar",
          clanStars: 150, opponentStars: 144, updatedAt: now,
        },
      ]);

      const description = await warPage();

      expect(description).not.toContain("150★");
      expect(description).toContain(`:hourglass: war data updated <t:${unix(ago(90))}:R>`);
      expect(prismaMock.warAttacks.groupBy).not.toHaveBeenCalled();
    });

    it.each(["FWA", "BL", "MM"])("puts our clan-wide stars first on a %s war header, without badge or warning", async (matchType) => {
      arrange({ matchType, pollSeenAt: ago(1) });

      const description = await warPage();

      expect(description).toContain(`**\`78★\` vs \`44★\` | ${clanHeader("Clan One", "#PQL0289")}`);
      expect(description).toContain(` - war ends <t:${unix(warEnd)}:R>**`);
      expect(description).not.toContain(":rd:");
      expect(description).not.toContain("⚠️");
      expect(description).not.toContain("below 100");
    });

    it("says prep ends during preparation and shows an observed 0★", async () => {
      arrange({ phase: "preparation", clanStars: 0, opponentStars: 0, pollSeenAt: ago(1) });

      const description = await warPage();

      expect(description).toContain(`**\`0★\` vs \`0★\` | ${clanHeader("Clan One", "#PQL0289")}`);
      expect(description).toContain(` - prep ends <t:${unix(warStart)}:R>**`);
    });

    it.each([
      ["battle day", new Date("2026-03-27T00:00:00.000Z"), "war"],
      ["preparation", new Date("2026-03-26T06:00:00.000Z"), "prep"],
    ])("puts our clan-wide stars first on a CWL header in %s", async (phase, endsAt, word) => {
      arrangeCwl(phase, endsAt, 14, 9);

      const pages = await buildTodoPagesForUser({ discordUserId: "111111111111111111", nowMs: now.getTime() });

      expect(pages.pages.CWL).toContain(`\`14★\` vs \`9★\` | ${clanHeader("Clan One", "#PQL0289")} - ${word} ends <t:${unix(endsAt)}:R>`);
    });

    it("never puts another CWL round's score on the header", async () => {
      arrangeCwl("battle day", new Date("2026-03-27T00:00:00.000Z"), 14, 9);
      prismaMock.currentCwlRound.findMany.mockResolvedValue([
        {
          clanTag: "#PQL0289", clanName: "Clan One", roundDay: 2, roundState: "inWar", startTime: ago(2000),
          endTime: ago(600), clanStars: 14, opponentStars: 9, sourceUpdatedAt: now, updatedAt: now,
        },
      ]);

      const pages = await buildTodoPagesForUser({ discordUserId: "111111111111111111", nowMs: now.getTime() });

      expect(pages.pages.CWL).not.toContain("14★");
    });

    function arrangeCwl(phase: string, endsAt: Date, ours: number, theirs: number): void {
      arrange();
      prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
        makeSnapshotRow({
          playerTag: "#PYLQ0289", playerName: "Alpha", clanTag: "#PQL0289", clanName: "Clan One",
          warActive: false, raidActive: false, cwlPhase: phase, cwlEndsAt: endsAt,
        }),
      ]);
      prismaMock.currentCwlRound.findMany.mockResolvedValue([
        {
          clanTag: "#PQL0289", clanName: "Clan One", roundDay: 2,
          roundState: phase === "preparation" ? "preparation" : "inWar",
          startTime: phase === "preparation" ? endsAt : ago(60), endTime: phase === "preparation" ? null : endsAt,
          clanStars: ours, opponentStars: theirs, sourceUpdatedAt: now, updatedAt: now,
        },
      ]);
    }

    it("shows a server clan war's stored score", async () => {
      arrange({ pollSeenAt: ago(1) });
      vi.spyOn(guildClanWarOverlay, "overlayGuildClanWars").mockImplementation(async (rows) =>
        rows.map((row) => ({
          ...row, guildClanWar: true as const, warActive: true, warSourceUpdatedAt: ago(10), warClanStars: 22, warOpponentStars: 19,
        })));
      prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
        makeSnapshotRow({
          playerTag: "#PYLQ0289", playerName: "Alpha", warActive: true, warEndsAt: warEnd, raidActive: false, cwlActive: false,
        }),
      ]);

      const pages = await buildTodoPagesForUser({
        discordUserId: "111111111111111111", guildScopeId: "123456789012345678", nowMs: now.getTime(),
      });

      expect(pages.pages.WAR).toContain("`22★` vs `19★` | ");
      expect(pages.pages.WAR).toContain(`war data updated <t:${unix(ago(10))}:R>`);
      expect(prismaMock.warAttacks.groupBy).not.toHaveBeenCalled();
    });

    it("leaves the standings off instead of showing an unknown score as zero", async () => {
      arrange({ clanStars: 12, opponentStars: null, pollSeenAt: ago(1) });

      const description = await warPage();

      expect(description).not.toContain("★` vs");
      expect(description).toContain(`**${clanHeader("Clan One", "#PQL0289")}`);
    });
  });

  it("renders exact WAR attack details for retained-ended tracked-war contexts", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: true,
        warClanTag: "#PQL0289",
        warClanName: "Clan One",
        warOwnerWarId: 1001,
        warPosition: 8,
        warAttacksUsed: 1,
        warAttacksMax: 2,
        warPhase: "battle day",
        warEndsAt: new Date("2026-03-31T12:00:00.000Z"),
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:", name: "Clan One" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: "WIN",
        state: "finished",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([
      {
        warId: 1001,
        clanTag: "#PQL0289",
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#PYLQ0289",
        playerPosition: 8,
        attacksUsed: 1,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: 4,
        stars: 3,
        attackSeenAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        playerTag: "#PYLQ0289",
        position: 8,
        playerName: "Alpha",
        townHall: 15,
      },
    ]);

    const interaction = makeTodoInteraction({ type: "WAR" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("war status: 1 / 2 attacks completed");
    expect(description).toContain("- #8 Alpha - `1 / 2` | :dagger: #4");
    expect(description).not.toContain(":dagger: #9");
  });

  it("renders exact WAR attack details for active tracked-war contexts", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: true,
        warClanTag: "#PQL0289",
        warClanName: "Clan One",
        warOwnerWarId: 1001,
        warPosition: 8,
        warAttacksUsed: 1,
        warAttacksMax: 2,
        warPhase: "battle day",
        warEndsAt: new Date("2026-03-26T12:00:00.000Z"),
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:", name: "Clan One" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: null,
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        sourceWarId: 1001,
        sourceWarStartTime: new Date("2026-03-25T12:00:00.000Z"),
        sourceWarEndTime: new Date("2026-03-26T12:00:00.000Z"),
        sourceWarState: "inWar",
        sourceCurrentWarUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        sourceUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        observedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        playerTag: "#PYLQ0289",
        position: 8,
        playerName: "Alpha",
        townHall: 15,
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([
      {
        warId: 1001,
        clanTag: "#PQL0289",
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#PYLQ0289",
        playerPosition: 8,
        attacksUsed: 1,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: 4,
        stars: 3,
        attackSeenAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);

    const cocService = makeCocServiceSpy();
    const interaction = makeTodoInteraction({ type: "WAR" });

    await Todo.run({} as any, interaction as any, cocService as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("war status: 1 / 2 attacks completed");
    expect(description).toContain("- #8 Alpha - `1 / 2` | :dagger: #4");
    expect(description).not.toContain(":dagger: #9");
    expect(prismaMock.warAttacks.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.warAttacks.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          clanTag: "#PQL0289",
          warId: 1001,
          playerTag: { in: ["#PYLQ0289"] },
        },
      }),
    );
    expect(cocService.getCurrentWar).not.toHaveBeenCalled();
    expect(cocService.getPlayerRaw).not.toHaveBeenCalled();
  });

  it("shows the newer persisted WAR attack count when the snapshot counter lags behind exact attack rows", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: true,
        warClanTag: "#PQL0289",
        warClanName: "Clan One",
        warOwnerWarId: 1001,
        warPosition: 8,
        warAttacksUsed: 1,
        warAttacksMax: 2,
        warPhase: "battle day",
        warEndsAt: new Date("2026-03-26T12:00:00.000Z"),
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:", name: "Clan One" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: null,
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        sourceWarId: 1001,
        sourceWarStartTime: new Date("2026-03-25T12:00:00.000Z"),
        sourceWarEndTime: new Date("2026-03-26T12:00:00.000Z"),
        sourceWarState: "inWar",
        sourceCurrentWarUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        sourceUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        observedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        playerTag: "#PYLQ0289",
        position: 8,
        playerName: "Alpha",
        townHall: 15,
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([
      {
        warId: 1001,
        clanTag: "#PQL0289",
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#PYLQ0289",
        playerPosition: 8,
        attacksUsed: 1,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: 4,
        stars: 3,
        attackSeenAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        warId: 1001,
        clanTag: "#PQL0289",
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#PYLQ0289",
        playerPosition: 8,
        attacksUsed: 2,
        attackOrder: 2,
        attackNumber: 2,
        defenderPosition: 5,
        stars: 2,
        attackSeenAt: new Date("2026-03-26T00:20:00.000Z"),
      },
    ]);

    const cocService = makeCocServiceSpy();
    const interaction = makeTodoInteraction({ type: "WAR" });

    await Todo.run({} as any, interaction as any, cocService as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("war status: 2 / 2 attacks completed");
    expect(description).toContain("#8 Alpha - `2 / 2` | :dagger: #4 ★ ★ ★ | :dagger: #5");
    expect(description).not.toContain("`1 / 2`");
    expect(prismaMock.warAttacks.findMany).toHaveBeenCalledTimes(1);
    expect(cocService.getCurrentWar).not.toHaveBeenCalled();
    expect(cocService.getPlayerRaw).not.toHaveBeenCalled();
  });


  it("keeps the newer snapshot WAR attack count when exact attack rows are behind it", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: true,
        warClanTag: "#PQL0289",
        warClanName: "Clan One",
        warOwnerWarId: 1001,
        warPosition: 8,
        warAttacksUsed: 2,
        warAttacksMax: 2,
        warPhase: "battle day",
        warEndsAt: new Date("2026-03-26T12:00:00.000Z"),
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:", name: "Clan One" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: null,
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        sourceWarId: 1001,
        sourceWarStartTime: new Date("2026-03-25T12:00:00.000Z"),
        sourceWarEndTime: new Date("2026-03-26T12:00:00.000Z"),
        sourceWarState: "inWar",
        sourceCurrentWarUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        sourceUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        observedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        playerTag: "#PYLQ0289",
        position: 8,
        playerName: "Alpha",
        townHall: 15,
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([
      {
        warId: 1001,
        clanTag: "#PQL0289",
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#PYLQ0289",
        playerPosition: 8,
        attacksUsed: 1,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: 4,
        stars: 3,
        attackSeenAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);

    const cocService = makeCocServiceSpy();
    const interaction = makeTodoInteraction({ type: "WAR" });

    await Todo.run({} as any, interaction as any, cocService as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("#8 Alpha - `2 / 2`");
    expect(description).not.toContain("`1 / 2`");
    expect(prismaMock.warAttacks.findMany).toHaveBeenCalledTimes(1);
    expect(cocService.getCurrentWar).not.toHaveBeenCalled();
    expect(cocService.getPlayerRaw).not.toHaveBeenCalled();
  });


  it("keeps the snapshot WAR attack count when exact attack rows are missing", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: true,
        warClanTag: "#PQL0289",
        warClanName: "Clan One",
        warOwnerWarId: 1001,
        warPosition: 8,
        warAttacksUsed: 1,
        warAttacksMax: 2,
        warPhase: "battle day",
        warEndsAt: new Date("2026-03-26T12:00:00.000Z"),
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:", name: "Clan One" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: null,
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        sourceWarId: 1001,
        sourceWarStartTime: new Date("2026-03-25T12:00:00.000Z"),
        sourceWarEndTime: new Date("2026-03-26T12:00:00.000Z"),
        sourceWarState: "inWar",
        sourceCurrentWarUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        sourceUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        observedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        playerTag: "#PYLQ0289",
        position: 8,
        playerName: "Alpha",
        townHall: 15,
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([]);

    const cocService = makeCocServiceSpy();
    const interaction = makeTodoInteraction({ type: "WAR" });

    await Todo.run({} as any, interaction as any, cocService as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("- #8 Alpha - `1 / 2`");
    expect(prismaMock.warAttacks.findMany).toHaveBeenCalledTimes(1);
    expect(cocService.getCurrentWar).not.toHaveBeenCalled();
    expect(cocService.getPlayerRaw).not.toHaveBeenCalled();
  });


  it("renders exact WAR attack details for exact start-time contexts when war IDs are unavailable", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: true,
        warClanTag: "#PQL0289",
        warClanName: "Clan One",
        warOwnerWarId: null,
        warPosition: 8,
        warAttacksUsed: 1,
        warAttacksMax: 2,
        warPhase: "battle day",
        warEndsAt: new Date("2026-03-26T12:00:00.000Z"),
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:", name: "Clan One" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warId: null,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: null,
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        sourceWarId: null,
        sourceWarStartTime: new Date("2026-03-25T12:00:00.000Z"),
        sourceWarEndTime: new Date("2026-03-26T12:00:00.000Z"),
        sourceWarState: "inWar",
        sourceCurrentWarUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        sourceUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        observedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        playerTag: "#PYLQ0289",
        position: 8,
        playerName: "Alpha",
        townHall: 15,
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([
      {
        warId: 1234,
        clanTag: "#PQL0289",
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#PYLQ0289",
        playerPosition: 8,
        attacksUsed: 1,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: 4,
        stars: 3,
        attackSeenAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);

    const cocService = makeCocServiceSpy();
    const interaction = makeTodoInteraction({ type: "WAR" });

    await Todo.run({} as any, interaction as any, cocService as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("war status: 1 / 2 attacks completed");
    expect(prismaMock.warAttacks.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.warAttacks.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          clanTag: "#PQL0289",
          warStartTime: new Date("2026-03-25T12:00:00.000Z"),
          playerTag: { in: ["#PYLQ0289"] },
        },
      }),
    );
    expect(description).toContain("- #8 Alpha - `1 / 2` | :dagger: #4");
    expect(description).not.toContain(":dagger: #9");
    expect(cocService.getCurrentWar).not.toHaveBeenCalled();
    expect(cocService.getPlayerRaw).not.toHaveBeenCalled();
  });

  it("rejects legacy tracked-war parents from rendering exact WAR attack details", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: true,
        warClanTag: "#PQL0289",
        warClanName: "Clan One",
        warOwnerWarId: 1001,
        warPosition: 8,
        warAttacksUsed: 1,
        warAttacksMax: 2,
        warPhase: "battle day",
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:", name: "Clan One" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: null,
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        sourceWarId: null,
        sourceWarStartTime: null,
        sourceWarEndTime: null,
        sourceWarState: "inWar",
        sourceCurrentWarUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        sourceUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        observedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        playerTag: "#PYLQ0289",
        position: 8,
        playerName: "Alpha",
        townHall: 15,
      },
    ]);

    const cocService = makeCocServiceSpy();
    const interaction = makeTodoInteraction({ type: "WAR" });

    await Todo.run({} as any, interaction as any, cocService as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("war status: 1 / 2 attacks completed");
    expect(description).toContain("- #8 Alpha - `1 / 2`");
    expect(description).not.toContain(":dagger: #4");
    expect(prismaMock.warAttacks.findMany).not.toHaveBeenCalled();
    expect(cocService.getCurrentWar).not.toHaveBeenCalled();
    expect(cocService.getPlayerRaw).not.toHaveBeenCalled();
  });

  it("rejects mismatched non-null war IDs from rendering exact WAR attack details", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: true,
        warClanTag: "#PQL0289",
        warClanName: "Clan One",
        warOwnerWarId: 1001,
        warPosition: 8,
        warAttacksUsed: 1,
        warAttacksMax: 2,
        warPhase: "battle day",
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:", name: "Clan One" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warId: 2002,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: null,
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        sourceWarId: 2002,
        sourceWarStartTime: new Date("2026-03-25T12:00:00.000Z"),
        sourceWarEndTime: new Date("2026-03-26T12:00:00.000Z"),
        sourceWarState: "inWar",
        sourceCurrentWarUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        sourceUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        observedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        playerTag: "#PYLQ0289",
        position: 8,
        playerName: "Alpha",
        townHall: 15,
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([
      {
        warId: 2002,
        clanTag: "#PQL0289",
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#PYLQ0289",
        playerPosition: 8,
        attacksUsed: 1,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: 4,
        stars: 3,
        attackSeenAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);

    const cocService = makeCocServiceSpy();
    const interaction = makeTodoInteraction({ type: "WAR" });

    await Todo.run({} as any, interaction as any, cocService as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("war status: 1 / 2 attacks completed");
    expect(description).toContain("- #8 Alpha - `1 / 2`");
    expect(description).not.toContain(":dagger: #4");
    expect(prismaMock.warAttacks.findMany).toHaveBeenCalledTimes(1);
    expect(cocService.getCurrentWar).not.toHaveBeenCalled();
    expect(cocService.getPlayerRaw).not.toHaveBeenCalled();
  });

  it("preserves WAR progress when exact attack details are unavailable", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: true,
        warClanTag: "#PQL0289",
        warClanName: "Clan One",
        warOwnerWarId: 1001,
        warPosition: 8,
        warAttacksUsed: 1,
        warAttacksMax: 2,
        warPhase: "battle day",
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:", name: "Clan One" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: null,
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        sourceWarId: 1001,
        sourceWarStartTime: new Date("2026-03-25T12:00:00.000Z"),
        sourceWarEndTime: new Date("2026-03-26T12:00:00.000Z"),
        sourceWarState: "inWar",
        sourceCurrentWarUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        sourceUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        observedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        playerTag: "#PYLQ0289",
        position: 8,
        playerName: "Alpha",
        townHall: 15,
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([]);

    const cocService = makeCocServiceSpy();
    const interaction = makeTodoInteraction({ type: "WAR" });

    await Todo.run({} as any, interaction as any, cocService as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("war status: 1 / 2 attacks completed");
    expect(description).toContain("- #8 Alpha - `1 / 2`");
    expect(description).not.toContain(":dagger: #4");
    expect(prismaMock.warAttacks.findMany).toHaveBeenCalledTimes(1);
    expect(cocService.getCurrentWar).not.toHaveBeenCalled();
    expect(cocService.getPlayerRaw).not.toHaveBeenCalled();
  });

  it("admits any matching retained snapshot for a clan regardless of snapshot order", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-02T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 2 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: true,
        warClanTag: "#PQL0289",
        warClanName: "Clan One",
        warOwnerWarId: 1001,
        warPosition: 1,
        warAttacksUsed: 1,
        warAttacksMax: 2,
        warPhase: "battle day",
      }),
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: true,
        warClanTag: "#PQL0289",
        warClanName: "Clan One",
        warOwnerWarId: 2002,
        warPosition: 8,
        warAttacksUsed: 1,
        warAttacksMax: 2,
        warPhase: "battle day",
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:", name: "Clan One" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warId: 2002,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: "WIN",
        state: "finished",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        sourceWarId: 2002,
        sourceWarStartTime: new Date("2026-03-25T12:00:00.000Z"),
        sourceWarEndTime: new Date("2026-03-26T12:00:00.000Z"),
        sourceWarState: "finished",
        sourceCurrentWarUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        sourceUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        observedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        playerTag: "#QGRJ2222",
        position: 1,
        playerName: "Bravo",
        townHall: 14,
      },
      {
        clanTag: "#PQL0289",
        playerTag: "#PYLQ0289",
        position: 8,
        playerName: "Alpha",
        townHall: 15,
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([
      {
        warId: 2002,
        clanTag: "#PQL0289",
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#QGRJ2222",
        playerPosition: 1,
        attacksUsed: 1,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: 8,
        stars: 3,
        attackSeenAt: new Date("2026-03-26T00:05:00.000Z"),
      },
      {
        warId: 2002,
        clanTag: "#PQL0289",
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#PYLQ0289",
        playerPosition: 8,
        attacksUsed: 1,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: 4,
        stars: 3,
        attackSeenAt: new Date("2026-03-26T00:10:00.000Z"),
      },
    ]);

    const cocService = makeCocServiceSpy();
    const interaction = makeTodoInteraction({ type: "WAR" });

    await Todo.run({} as any, interaction as any, cocService as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("war status: 2 / 4 attacks completed");
    expect(description).toContain("- #1 Bravo - `1 / 2`");
    expect(description).not.toContain("- #1 Bravo - `1 / 2` | :dagger: #8");
    expect(description).toContain("- #8 Alpha - `1 / 2` | :dagger: #4");
    expect(prismaMock.warAttacks.findMany).toHaveBeenCalledTimes(1);
    expect(cocService.getCurrentWar).not.toHaveBeenCalled();
    expect(cocService.getPlayerRaw).not.toHaveBeenCalled();
  });

  it("shows linked non-lineup players from active war clans without affecting WAR completion", async () => {
    const consoleInfoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
      { playerTag: "#CUV9082", createdAt: new Date("2026-03-03T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 3 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: true,
        warAttacksUsed: 1,
        warAttacksMax: 2,
        warPhase: "battle day",
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: false,
        warAttacksUsed: 0,
        warAttacksMax: 2,
        warPhase: "battle day",
        clanMembershipObservedAt: new Date("2026-03-26T00:00:00.000Z"),
      }),
      makeSnapshotRow({
        playerTag: "#CUV9082",
        playerName: "Delta",
        clanTag: "#NONT",
        clanName: "Inactive Clan",
        warActive: false,
        warAttacksUsed: 0,
        warAttacksMax: 2,
        warPhase: "battle day",
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:" },
      { tag: "#2QG2C08UP", clanBadge: ":ak:" },
      { tag: "#NONT", clanBadge: ":zz:" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: "WIN",
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        clanTag: "#2QG2C08UP",
        warId: 1002,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "BL",
        outcome: null,
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        clanTag: "#NONT",
        warId: 1003,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: "WIN",
        state: "finished",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        playerTag: "#PYLQ0289",
        position: 8,
        playerName: "Alpha",
        townHall: 15,
      },
    ]);
    prismaMock.fwaWarMemberCurrent.findMany.mockResolvedValue([]);

    const interaction = makeTodoInteraction({ type: "WAR" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(getReplyColor(interaction)).toBe(TODO_INCOMPLETE_EMBED_COLOR);
    expect(description).toContain("war status: 1 / 2 attacks completed");
    expect(description).toContain("**In active war clan, not in lineup**");
    expect(description).toContain(`- Bravo — ${clanHeader("Clan One", "#PQL0289")}`);
    expect(description).not.toContain("Delta");
    expect(
      consoleInfoSpy.mock.calls.some(
        ([message]) =>
          String(message).includes("event=todo_war_render_summary") &&
          String(message).includes("page=WAR") &&
          String(message).includes("linked_player_count=3") &&
          String(message).includes("active_lineup_count=1") &&
          String(message).includes("non_lineup_count=1") &&
          String(message).includes("active_tracked_war_clan_count=1") &&
          String(message).includes("missing_snapshot_count=0") &&
          String(message).includes("stale_snapshot_count=0"),
      ),
    ).toBe(true);
    consoleInfoSpy.mockRestore();
  });

  it("shows the informational WAR section when no linked players are in an active lineup", async () => {
    const consoleInfoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
      { playerTag: "#CUV9082", createdAt: new Date("2026-03-03T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 3 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: false,
        warAttacksUsed: 0,
        warPhase: null,
        clanMembershipObservedAt: new Date("2026-03-26T00:00:00.000Z"),
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        clanTag: "#2QG2C08UP",
        clanName: "Clan Two",
        warActive: false,
        warAttacksUsed: 0,
        warPhase: null,
        clanMembershipObservedAt: new Date("2026-03-26T00:00:00.000Z"),
      }),
      makeSnapshotRow({
        playerTag: "#CUV9082",
        playerName: "Charlie",
        clanTag: "#NONT",
        clanName: "Inactive Clan",
        warActive: false,
        warAttacksUsed: 0,
        warPhase: null,
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:" },
      { tag: "#2QG2C08UP", clanBadge: ":ak:" },
      { tag: "#NONT", clanBadge: ":zz:" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: "WIN",
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        clanTag: "#2QG2C08UP",
        warId: 1002,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "BL",
        outcome: null,
        state: "preparation",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        clanTag: "#NONT",
        warId: 1003,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: "WIN",
        state: "finished",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaWarMemberCurrent.findMany.mockResolvedValue([]);

    const interaction = makeTodoInteraction({ type: "WAR" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(getReplyColor(interaction)).toBe(TODO_DEFAULT_EMBED_COLOR);
    expect(description).toContain("No linked accounts are in an active war lineup.");
    expect(description).toContain("**In active war clan, not in lineup**");
    expect(description).toContain(`- Alpha — ${clanHeader("Clan One", "#PQL0289")}`);
    expect(description).toContain(`- Bravo — ${clanHeader("Clan Two", "#2QG2C08UP")}`);
    expect(description).not.toContain("No war active");
    expect(description).not.toContain("Charlie");
    expect(
      consoleInfoSpy.mock.calls.some(
        ([message]) =>
          String(message).includes("event=todo_war_render_summary") &&
          String(message).includes("page=WAR") &&
          String(message).includes("linked_player_count=3") &&
          String(message).includes("active_lineup_count=0") &&
          String(message).includes("non_lineup_count=2") &&
          String(message).includes("active_tracked_war_clan_count=2") &&
          String(message).includes("missing_snapshot_count=0") &&
          String(message).includes("stale_snapshot_count=0"),
      ),
    ).toBe(true);
    consoleInfoSpy.mockRestore();
  });

  it("renders the explicit active WAR clan name instead of the current membership clan name", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#2QG2C08UP",
        clanName: "Current Clan",
        warActive: true,
        warAttacksUsed: 1,
        warAttacksMax: 2,
        warClanTag: "#PQL0289",
        warClanName: null,
        warPosition: 8,
        warPhase: "battle day",
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        clanName: "War Clan",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: "WIN",
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaWarMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([]);
    prismaMock.currentCwlRound.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberHistory.findMany.mockResolvedValue([]);

    const interaction = makeTodoInteraction({ type: "WAR" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain(`${clanHeader("War Clan", "#PQL0289")}`);
    expect(description).not.toContain("Current Clan");
  });

  it("uses check-mark bullets for completed WAR rows while keeping unfinished bullets unchanged", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 2 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warAttacksUsed: 1,
        warPhase: "battle day",
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warAttacksUsed: 2,
        warPhase: "battle day",
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: "WIN",
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        warId: 1001,
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#PYLQ0289",
        playerPosition: 1,
        attacksUsed: 1,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: 10,
        stars: 2,
        attackSeenAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        clanTag: "#PQL0289",
        warId: 1001,
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#QGRJ2222",
        playerPosition: 2,
        attacksUsed: 2,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: 8,
        stars: 3,
        attackSeenAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        clanTag: "#PQL0289",
        warId: 1001,
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#QGRJ2222",
        playerPosition: 2,
        attacksUsed: 2,
        attackOrder: 2,
        attackNumber: 2,
        defenderPosition: 7,
        stars: 2,
        attackSeenAt: new Date("2026-03-26T00:05:00.000Z"),
      },
    ]);

    const interaction = makeTodoInteraction({ type: "WAR" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("Alpha - `1 / 2`");
    expect(description).toContain(":white_check_mark: #1 Bravo - `2 / 2`");
  });

  it("uses green WAR sidebar when all battle-day participant attacks are completed", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 2 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warAttacksUsed: 2,
        warPhase: "battle day",
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warAttacksUsed: 2,
        warPhase: "battle day",
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: "WIN",
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        warId: 1001,
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#PYLQ0289",
        playerPosition: 1,
        attacksUsed: 2,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: 10,
        stars: 3,
        attackSeenAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        clanTag: "#PQL0289",
        warId: 1001,
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#QGRJ2222",
        playerPosition: 2,
        attacksUsed: 2,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: 8,
        stars: 3,
        attackSeenAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);

    const interaction = makeTodoInteraction({ type: "WAR" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    expect(getReplyColor(interaction)).toBe(TODO_COMPLETE_EMBED_COLOR);
    expect(getReplyDescription(interaction)).toContain(
      "war status: 4 / 4 attacks completed",
    );
  });

  it("keeps WAR sidebar default during preparation-only states", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warAttacksUsed: 0,
        warPhase: "preparation",
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: "WIN",
        state: "preparation",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        warId: 1001,
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#PYLQ0289",
        playerPosition: 1,
        attacksUsed: 0,
        attackOrder: 0,
        attackNumber: 0,
        defenderPosition: null,
        stars: 0,
        attackSeenAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);

    const interaction = makeTodoInteraction({ type: "WAR" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    expect(getReplyColor(interaction)).toBe(TODO_DEFAULT_EMBED_COLOR);
    expect(getReplyDescription(interaction)).toContain(
      "war status: 0 / 2 attacks completed",
    );
  });

  it("moves fully completed WAR clans below unfinished clans while preserving subgroup order", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
      { playerTag: "#CUV9082", createdAt: new Date("2026-03-03T00:00:00.000Z") },
      { playerTag: "#LQ9P8R2", createdAt: new Date("2026-03-04T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 4 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "A Clan",
        warAttacksUsed: 1,
        warPhase: "battle day",
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        clanTag: "#2QG2C08UP",
        clanName: "B Clan",
        warAttacksUsed: 2,
        warPhase: "battle day",
      }),
      makeSnapshotRow({
        playerTag: "#CUV9082",
        playerName: "Charlie",
        clanTag: "#Q2V8P9L2",
        clanName: "C Clan",
        warAttacksUsed: 1,
        warPhase: "battle day",
      }),
      makeSnapshotRow({
        playerTag: "#LQ9P8R2",
        playerName: "Delta",
        clanTag: "#9C8VY2L2",
        clanName: "D Clan",
        warAttacksUsed: 2,
        warPhase: "battle day",
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: "" },
      { tag: "#2QG2C08UP", clanBadge: "" },
      { tag: "#Q2V8P9L2", clanBadge: "" },
      { tag: "#9C8VY2L2", clanBadge: "" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        warId: 2001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "MM",
        outcome: "WIN",
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        clanTag: "#2QG2C08UP",
        warId: 2002,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "MM",
        outcome: "WIN",
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        clanTag: "#Q2V8P9L2",
        warId: 2003,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "MM",
        outcome: "WIN",
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        clanTag: "#9C8VY2L2",
        warId: 2004,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "MM",
        outcome: "WIN",
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        warId: 2001,
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#PYLQ0289",
        playerPosition: 1,
        attacksUsed: 1,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: 3,
        stars: 2,
        attackSeenAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        clanTag: "#2QG2C08UP",
        warId: 2002,
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#QGRJ2222",
        playerPosition: 2,
        attacksUsed: 2,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: 4,
        stars: 3,
        attackSeenAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        clanTag: "#Q2V8P9L2",
        warId: 2003,
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#CUV9082",
        playerPosition: 3,
        attacksUsed: 1,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: 5,
        stars: 1,
        attackSeenAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        clanTag: "#9C8VY2L2",
        warId: 2004,
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#LQ9P8R2",
        playerPosition: 4,
        attacksUsed: 2,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: 6,
        stars: 3,
        attackSeenAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);

    const interaction = makeTodoInteraction({ type: "WAR" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    const indexA = description.indexOf(`**${clanHeader("A Clan", "#PQL0289")}`);
    const indexB = description.indexOf(`**${clanHeader("B Clan", "#2QG2C08UP")}`);
    const indexC = description.indexOf(`**${clanHeader("C Clan", "#Q2V8P9L2")}`);
    const indexD = description.indexOf(`**${clanHeader("D Clan", "#9C8VY2L2")}`);

    expect(indexA).toBeGreaterThan(-1);
    expect(indexB).toBeGreaterThan(-1);
    expect(indexC).toBeGreaterThan(-1);
    expect(indexD).toBeGreaterThan(-1);
    expect(indexA).toBeLessThan(indexC);
    expect(indexC).toBeLessThan(indexB);
    expect(indexB).toBeLessThan(indexD);
  });

  it("suppresses WAR stale-snapshot suffix for 2/2 rows while keeping it for incomplete rows", async () => {
    const staleAt = new Date("2026-03-25T20:00:00.000Z");
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 2 },
      _max: { updatedAt: staleAt },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warAttacksUsed: 2,
        warPhase: "battle day",
        lastUpdatedAt: staleAt,
        updatedAt: staleAt,
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warAttacksUsed: 1,
        warPhase: "battle day",
        lastUpdatedAt: staleAt,
        updatedAt: staleAt,
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: "WIN",
        state: "inWar",
        endTime: new Date("2026-03-31T12:00:00.000Z"),
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([
      {
        warId: 1001,
        clanTag: "#PQL0289",
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#PYLQ0289",
        playerPosition: 1,
        attacksUsed: 2,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: 5,
        stars: 3,
        attackSeenAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        warId: 1001,
        clanTag: "#PQL0289",
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#PYLQ0289",
        playerPosition: 1,
        attacksUsed: 2,
        attackOrder: 2,
        attackNumber: 2,
        defenderPosition: 4,
        stars: 2,
        attackSeenAt: new Date("2026-03-26T00:05:00.000Z"),
      },
      {
        warId: 1001,
        clanTag: "#PQL0289",
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#QGRJ2222",
        playerPosition: 2,
        attacksUsed: 1,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: 8,
        stars: 2,
        attackSeenAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);

    prismaMock.warAttacks.groupBy.mockResolvedValue([
      { clanTag: "#PQL0289", _max: { updatedAt: new Date("2026-03-25T23:59:00.000Z") } },
    ]);

    const interaction = makeTodoInteraction({ type: "WAR" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expectTodoLegendWithLastUpdated(description, "war data updated");
    expect(description).toContain(":white_check_mark: #8 Alpha - `2 / 2`");
    expect(description).not.toContain("stale snapshot");
    expect(description).toContain("- #1 Bravo - `1 / 2` - :hourglass:");
  });

  it("keeps WAR rows visible when the linked account's current clan differs from the war clan context", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 2 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289J",
        clanName: "New Clan",
        warActive: true,
        warAttacksUsed: 0,
        warClanTag: "#PQL0289",
        warClanName: "Clan One",
        warPosition: 8,
        warPhase: "battle day",
        warEndsAt: new Date("2026-03-31T12:00:00.000Z"),
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        clanTag: "#PQL0289J",
        clanName: "New Clan",
        warActive: false,
        warAttacksUsed: 0,
        warClanTag: null,
        warClanName: null,
        warPhase: null,
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: "WIN",
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        playerTag: "#PYLQ0289",
        clanTag: "#PQL0289J",
        townHall: 15,
        sourceSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        playerTag: "#QGRJ2222",
        clanTag: "#PQL0289J",
        townHall: 14,
        sourceSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    const cocService = makeCocServiceSpy();
    cocService.getPlayerRaw = vi.fn().mockImplementation(async (playerTag: string) => ({
      tag: playerTag,
      clan: { tag: "#PQL0289J", name: "New Clan" },
      townHallLevel: playerTag === "#PYLQ0289" ? 15 : 14,
    }));

    const interaction = makeTodoInteraction({ type: "WAR" });
    await Todo.run({} as any, interaction as any, cocService as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("#8 Alpha - `0 / 2`");
    expect(description).not.toContain("No war active");
    expect(description).not.toContain("Bravo");
  });

  it("does not show the non-lineup WAR section when there is no active CurrentWar for the tracked clan", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: false,
        warAttacksUsed: 0,
        warClanTag: null,
        warClanName: null,
        warPhase: null,
        warPosition: null,
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    prismaMock.warAttacks.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        playerTag: "#PYLQ0289",
        clanTag: "#PQL0289",
        townHall: 15,
        sourceSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaWarMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([]);
    prismaMock.currentCwlRound.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberHistory.findMany.mockResolvedValue([]);

    const interaction = makeTodoInteraction({ type: "WAR" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("No war active");
    expect(description).not.toContain("In active war clan, not in lineup");
  });

  it("does not show the non-lineup WAR section for a finished CurrentWar row", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: false,
        warAttacksUsed: 0,
        warClanTag: null,
        warClanName: null,
        warPhase: null,
        warPosition: null,
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: "WIN",
        state: "warEnded",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        playerTag: "#PYLQ0289",
        clanTag: "#PQL0289",
        townHall: 15,
        sourceSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaWarMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([]);
    prismaMock.currentCwlRound.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberHistory.findMany.mockResolvedValue([]);

    const interaction = makeTodoInteraction({ type: "WAR" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("No war active");
    expect(description).not.toContain("In active war clan, not in lineup");
  });

  it("keeps active WAR freshness tied to war data and not stale membership age", async () => {
    const oneMinuteAgo = new Date("2026-03-25T23:59:00.000Z");
    const fiftyMinutesAgo = new Date("2026-03-25T23:10:00.000Z");
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: oneMinuteAgo },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: true,
        warAttacksUsed: 1,
        warPhase: "battle day",
        warPosition: 8,
        warSourceUpdatedAt: oneMinuteAgo,
        clanMembershipObservedAt: fiftyMinutesAgo,
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: "WIN",
        state: "inWar",
        updatedAt: oneMinuteAgo,
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([
      {
        warId: 1001,
        clanTag: "#PQL0289",
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#PYLQ0289",
        playerPosition: 8,
        attacksUsed: 1,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: 7,
        stars: 2,
        attackSeenAt: oneMinuteAgo,
      },
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaWarMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([]);
    prismaMock.currentCwlRound.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberHistory.findMany.mockResolvedValue([]);

    const interaction = makeTodoInteraction({ type: "WAR" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expectTodoLegendWithLastUpdated(description, "war data updated");
    expect(description).toContain(
      `:hourglass: war data updated <t:${Math.floor(oneMinuteAgo.getTime() / 1000)}:R>`,
    );
    expect(description).not.toContain(
      `<t:${Math.floor(fiftyMinutesAgo.getTime() / 1000)}:R>`,
    );
  });

  it("keeps displayed non-lineup WAR freshness on the older of war data and membership age", async () => {
    const oneMinuteAgo = new Date("2026-03-25T23:59:00.000Z");
    const fiftyMinutesAgo = new Date("2026-03-25T23:10:00.000Z");
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: oneMinuteAgo },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: false,
        warAttacksUsed: 0,
        warClanTag: null,
        warClanName: null,
        warPhase: "battle day",
        warPosition: null,
        warSourceUpdatedAt: fiftyMinutesAgo,
        clanMembershipObservedAt: oneMinuteAgo,
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: "WIN",
        state: "inWar",
        updatedAt: fiftyMinutesAgo,
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaWarMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([]);
    prismaMock.currentCwlRound.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberHistory.findMany.mockResolvedValue([]);

    const interaction = makeTodoInteraction({ type: "WAR" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain(
      `:hourglass: war data updated <t:${Math.floor(fiftyMinutesAgo.getTime() / 1000)}:R>`,
    );
    expect(description).not.toContain(
      `<t:${Math.floor(oneMinuteAgo.getTime() / 1000)}:R>`,
    );
  });

  it("includes membership freshness for displayed non-lineup WAR rows", async () => {
    const oneMinuteAgo = new Date("2026-03-25T23:59:00.000Z");
    const fiftyMinutesAgo = new Date("2026-03-25T23:10:00.000Z");
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: oneMinuteAgo },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: false,
        warAttacksUsed: 0,
        warClanTag: null,
        warClanName: null,
        warPhase: "battle day",
        warPosition: null,
        warSourceUpdatedAt: oneMinuteAgo,
        clanMembershipObservedAt: fiftyMinutesAgo,
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: "WIN",
        state: "inWar",
        updatedAt: oneMinuteAgo,
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaWarMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([]);
    prismaMock.currentCwlRound.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberHistory.findMany.mockResolvedValue([]);

    const interaction = makeTodoInteraction({ type: "WAR" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("In active war clan, not in lineup");
    expectTodoLegendWithLastUpdated(description, "war data updated");
    expect(description).toContain(
      `:hourglass: war data updated <t:${Math.floor(fiftyMinutesAgo.getTime() / 1000)}:R>`,
    );
  });

  it("counts stale current-clan WAR rows in suppression telemetry even without a warClanTag", async () => {
    const consoleInfoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const staleMembershipAt = new Date("2026-03-25T21:00:00.000Z");
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: false,
        warAttacksUsed: 0,
        warClanTag: null,
        warClanName: null,
        warPhase: "battle day",
        warPosition: null,
        clanMembershipObservedAt: staleMembershipAt,
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: "WIN",
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaWarMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([]);
    prismaMock.currentCwlRound.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberHistory.findMany.mockResolvedValue([]);

    const interaction = makeTodoInteraction({ type: "WAR" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(description).not.toContain("In active war clan, not in lineup");
    expect(
      consoleInfoSpy.mock.calls.some(
        ([message]) =>
          String(message).includes("event=todo_war_render_summary") &&
          String(message).includes("suppressed_non_lineup_stale_membership_count=1") &&
          String(message).includes("non_lineup_count=0") &&
          String(message).includes("active_tracked_war_clan_count=1"),
      ),
    ).toBe(true);
    consoleInfoSpy.mockRestore();
  });

  it("keeps RAIDS rows visible when the linked account's current clan differs from the raid clan context", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 2 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        raidActive: true,
        raidAttacksUsed: 3,
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        raidActive: false,
        raidAttacksUsed: 0,
      }),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        playerTag: "#PYLQ0289",
        clanTag: "#PQL0289J",
        townHall: 15,
        sourceSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        playerTag: "#QGRJ2222",
        clanTag: "#PQL0289J",
        townHall: 14,
        sourceSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);

    const interaction = makeTodoInteraction({ type: "RAIDS" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expectTodoLegendWithLastUpdated(description);
    expect(description).toContain(":yellow_circle: Alpha - 3 / 6");
  });

  it("uses safe #? fallback when war lineup position is unavailable", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warAttacksUsed: 1,
        warPhase: "battle day",
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: "WIN",
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([
      {
        warId: 1001,
        clanTag: "#PQL0289",
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#PYLQ0289",
        playerPosition: null,
        attacksUsed: 1,
        attackOrder: 0,
        attackNumber: 0,
        defenderPosition: null,
        stars: 0,
        attackSeenAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        warId: 1001,
        clanTag: "#PQL0289",
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#PYLQ0289",
        playerPosition: null,
        attacksUsed: 1,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: null,
        stars: 2,
        attackSeenAt: new Date("2026-03-26T00:05:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#Q2V8P9L2",
        playerTag: "#PYLQ0289",
        position: 8,
        playerName: "Alpha",
        townHall: 15,
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaWarMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        playerTag: "#PYLQ0289",
        position: null,
        attacks: 1,
        defender1Position: null,
        stars1: 2,
        defender2Position: null,
        stars2: null,
        sourceSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);

    const interaction = makeTodoInteraction({ type: "WAR" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("- #? Alpha - `1 / 2`");
  });

  it("renders persisted WAR positions when current-war rows are temporarily unavailable", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: true,
        warAttacksUsed: 0,
        warClanTag: "#PQL0289",
        warClanName: "Clan One",
        warPhase: "battle day",
        warPosition: 8,
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    prismaMock.warAttacks.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaWarMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([]);
    prismaMock.currentCwlRound.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberHistory.findMany.mockResolvedValue([]);

    const interaction = makeTodoInteraction({ type: "WAR" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("- #8 Alpha - `0 / 2`");
    expect(description).not.toContain("#? Alpha");
  });

  it("uses current-war validated tracked rows for war position even when feed clan context differs", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#Q2V8P9L2",
        clanName: "Stale Clan",
        warAttacksUsed: 1,
        warPhase: "battle day",
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#Q2V8P9L2", clanBadge: ":rd:" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#Q2V8P9L2",
        warId: 1003,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: "WIN",
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([
      {
        warId: 1003,
        clanTag: "#Q2V8P9L2",
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#PYLQ0289",
        playerPosition: 8,
        attacksUsed: 1,
        attackOrder: 0,
        attackNumber: 0,
        defenderPosition: null,
        stars: 0,
        attackSeenAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        warId: 1003,
        clanTag: "#Q2V8P9L2",
        warStartTime: new Date("2026-03-25T12:00:00.000Z"),
        playerTag: "#PYLQ0289",
        playerPosition: 8,
        attacksUsed: 1,
        attackOrder: 1,
        attackNumber: 1,
        defenderPosition: 7,
        stars: 2,
        attackSeenAt: new Date("2026-03-26T00:05:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#Q2V8P9L2",
        sourceWarId: 1003,
        sourceWarStartTime: new Date("2026-03-25T12:00:00.000Z"),
        sourceWarEndTime: new Date("2026-03-26T12:00:00.000Z"),
        sourceWarState: "inWar",
        sourceCurrentWarUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        sourceUpdatedAt: new Date("2026-03-26T00:00:00.000Z"),
        observedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#Q2V8P9L2",
        playerTag: "#PYLQ0289",
        position: 8,
        playerName: "Alpha",
        townHall: 15,
      },
    ]);
    prismaMock.fwaWarMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        playerTag: "#PYLQ0289",
        position: 8,
        attacks: 1,
        defender1Position: 7,
        stars1: 2,
        defender2Position: null,
        stars2: null,
        sourceSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);

    const interaction = makeTodoInteraction({ type: "WAR" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("Alpha - `1 / 2`");
    expect(description).not.toContain("- #? Alpha -");
  });

  it("does not use stale/foreign FwaWarMemberCurrent fallback when no validated tracked row exists", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289J",
        clanName: "New Clan",
        warActive: false,
        warAttacksUsed: 0,
        warClanTag: null,
        warClanName: null,
        warPhase: "battle day",
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", clanBadge: ":rd:" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PQL0289",
        warId: 1001,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        matchType: "FWA",
        outcome: "WIN",
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.warAttacks.findMany.mockResolvedValue([]);
    prismaMock.fwaWarMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#ZZZZZZZZ",
        playerTag: "#PYLQ0289",
        position: 36,
        attacks: 1,
        defender1Position: 20,
        stars1: 2,
        defender2Position: null,
        stars2: null,
        sourceSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);

    const interaction = makeTodoInteraction({ type: "WAR" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("No war active");
    expect(description).not.toContain("Alpha #PYLQ0289");
    expect(description).not.toContain("#36 Alpha");
    expect(prismaMock.fwaWarMemberCurrent.findMany).not.toHaveBeenCalled();
  });

  it("renders CWL grouped sections by shared context and omits non-active linked rows", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
      { playerTag: "#CUV9082", createdAt: new Date("2026-03-03T00:00:00.000Z") },
      { playerTag: "#LQ9P8R2", createdAt: new Date("2026-03-04T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 4 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        cwlAttacksUsed: 1,
        cwlPhase: "battle day",
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        cwlAttacksUsed: 0,
        cwlPhase: "battle day",
      }),
      makeSnapshotRow({
        playerTag: "#CUV9082",
        playerName: "Charlie",
        clanTag: "#2QG2C08UP",
        clanName: "Clan Two",
        cwlAttacksUsed: 1,
        cwlPhase: "preparation",
        cwlEndsAt: new Date("2026-03-29T18:00:00.000Z"),
      }),
      makeSnapshotRow({
        playerTag: "#LQ9P8R2",
        playerName: "Delta",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        cwlActive: false,
        cwlPhase: null,
        cwlEndsAt: null,
        cwlClanTag: null,
        cwlClanName: null,
        cwlAttacksUsed: 0,
      }),
    ]);

    const interaction = makeTodoInteraction({ type: "CWL" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(getReplyTitle(interaction)).toBe("Todo - CWL");
    expect(getReplyColor(interaction)).toBe(TODO_INCOMPLETE_EMBED_COLOR);
    expect(description).toContain("CWL Status: 1 / 2 attacks completed");
    expect(description).not.toContain("Linked players:");
    expect(description).toContain(
      "[Clan One](https://link.clashofclans.com/en?action=OpenClanProfile&tag=PQL0289) `#PQL0289` - war ends <t:",
    );
    expect(description).toContain(
      "[Clan Two](https://link.clashofclans.com/en?action=OpenClanProfile&tag=2QG2C08UP) `#2QG2C08UP` - prep ends <t:",
    );
    expect(description).toContain(":white_check_mark: Alpha - `1 / 1`");
    expect(description).toContain(":black_circle: Bravo - `0 / 1`");
    expect(description).toContain(":black_circle: Charlie - `0 / 0`");
    expect(description).not.toContain("Delta");
  });

  it("uses green CWL sidebar when all active battle-day participants have attacked", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 2 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        cwlAttacksUsed: 1,
        cwlPhase: "battle day",
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        cwlAttacksUsed: 1,
        cwlPhase: "battle day",
      }),
    ]);

    const interaction = makeTodoInteraction({ type: "CWL" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    expect(getReplyColor(interaction)).toBe(TODO_COMPLETE_EMBED_COLOR);
    expect(getReplyDescription(interaction)).toContain(
      "CWL Status: 2 / 2 attacks completed",
    );
  });

  it("keeps CWL sidebar default during preparation-only states", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        cwlAttacksUsed: 0,
        cwlPhase: "preparation",
      }),
    ]);

    const interaction = makeTodoInteraction({ type: "CWL" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    expect(getReplyColor(interaction)).toBe(TODO_DEFAULT_EMBED_COLOR);
    expect(getReplyDescription(interaction)).toContain(
      "CWL Status: Not in war yet",
    );
    expect(getReplyDescription(interaction)).not.toContain("No CWL active");
    expect(getReplyDescription(interaction)).toContain(":black_circle: Alpha - `0 / 0`");
  });

  it("groups non-tracked CWL rows by cwlClanTag/cwlClanName and attack state", async () => {
    vi.spyOn(todoSnapshotService, "refreshSnapshotsForPlayerTags").mockResolvedValue({
      playerCount: 0,
      updatedCount: 0,
    });
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 2 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Home Clan",
        cwlClanTag: "#QGRJ",
        cwlClanName: "Nontracked Clan",
        cwlActive: true,
        cwlAttacksUsed: 1,
        cwlAttacksMax: 1,
        cwlPhase: "battle day",
        cwlEndsAt: new Date("2026-03-30T12:00:00.000Z"),
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        clanTag: "#PQL0289",
        clanName: "Home Clan",
        cwlClanTag: "#QGRJ",
        cwlClanName: "Nontracked Clan",
        cwlActive: true,
        cwlAttacksUsed: 0,
        cwlAttacksMax: 1,
        cwlPhase: "battle day",
        cwlEndsAt: new Date("2026-03-30T12:00:00.000Z"),
      }),
    ]);

    const interaction = makeTodoInteraction({ type: "CWL" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("Nontracked Clan");
    expect(description).toContain("#QGRJ");
    expect(description).toMatch(/ - (war|prep) ends <t:/);
    expect(description).not.toContain("Home Clan");
    expect(description).toContain(":white_check_mark: Alpha - `1 / 1`");
    expect(description).toContain(":black_circle: Bravo - `0 / 1`");
  });

  it("leaves CWL rotation plan details off the page", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        cwlActive: false,
        cwlPhase: null,
        cwlEndsAt: null,
        cwlClanTag: "#QGRJ",
        cwlClanName: "Nontracked Clan",
      }),
    ]);
    prismaMock.currentCwlRound.findMany.mockResolvedValue([
      {
        season: "2026-03",
        clanTag: "#QGRJ",
        clanName: "Nontracked Clan",
        roundDay: 2,
        roundState: "preparation",
        startTime: new Date("2026-03-26T12:00:00.000Z"),
        endTime: new Date("2026-03-27T12:00:00.000Z"),
      },
    ]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
    vi.mocked(cwlRotationService.listActivePlanExports).mockResolvedValue([
      {
        season: "2026-03",
        clanTag: "#QGRJ",
        clanName: "Nontracked Clan",
        version: 1,
        rosterSize: 2,
        generatedFromRoundDay: 2,
        excludedPlayerTags: [],
        warningSummary: null,
        metadata: null,
        days: [
          {
            roundDay: 2,
            lineupSize: 2,
            locked: false,
            metadata: null,
            rows: [],
          },
          {
            roundDay: 4,
            lineupSize: 2,
            locked: false,
            metadata: null,
            rows: [
              {
                playerTag: "#PYLQ0289",
                playerName: "Alpha",
                subbedOut: false,
                assignmentOrder: 0,
              },
            ],
          },
        ],
      },
    ]);

    const interaction = makeTodoInteraction({ type: "CWL" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("No CWL active");
    expect(description).not.toContain("planned sub");
    expect(cwlRotationService.listActivePlanExports).not.toHaveBeenCalled();
  });

  it("keeps CWL freshness tied to displayed state timestamps instead of old rotation plan metadata", async () => {
    const displayedFreshnessAt = new Date("2026-03-25T20:00:00.000Z");
    const oldPlanUpdatedAt = new Date("2026-03-20T00:00:00.000Z");
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        cwlActive: true,
        cwlPhase: "battle day",
        cwlEndsAt: new Date("2026-03-30T12:00:00.000Z"),
        cwlClanTag: "#QGRJ",
        cwlClanName: "Nontracked Clan",
      }),
    ]);
    prismaMock.currentCwlRound.findMany.mockResolvedValue([
      {
        season: "2026-03",
        clanTag: "#QGRJ",
        clanName: "Nontracked Clan",
        roundDay: 2,
        roundState: "battle day",
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        endTime: new Date("2026-03-26T12:00:00.000Z"),
        sourceUpdatedAt: displayedFreshnessAt,
        updatedAt: new Date("2026-03-25T22:00:00.000Z"),
      },
    ]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#QGRJ",
        playerTag: "#PYLQ0289",
        subbedIn: false,
        updatedAt: new Date("2026-03-25T21:00:00.000Z"),
      },
    ]);
    vi.mocked(cwlRotationService.listActivePlanExports).mockResolvedValue([
      {
        season: "2026-03",
        clanTag: "#QGRJ",
        clanName: "Nontracked Clan",
        version: 1,
        updatedAt: oldPlanUpdatedAt,
        rosterSize: 2,
        generatedFromRoundDay: 2,
        excludedPlayerTags: [],
        warningSummary: null,
        metadata: null,
        days: [
          {
            roundDay: 2,
            lineupSize: 2,
            locked: false,
            metadata: null,
            rows: [],
          },
        ],
      },
    ]);

    const interaction = makeTodoInteraction({ type: "CWL" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expectTodoLegendWithLastUpdated(description);
    expect(description).toContain(
      `:hourglass: last updated <t:${Math.floor(displayedFreshnessAt.getTime() / 1000)}:R>`,
    );
    expect(description).not.toContain(
      `:hourglass: last updated <t:${Math.floor(oldPlanUpdatedAt.getTime() / 1000)}:R>`,
    );
  });

  it("keeps the CWL freshness legend on the oldest remaining displayed state timestamp", async () => {
    const olderDisplayedFreshnessAt = new Date("2026-03-25T18:00:00.000Z");
    const newerDisplayedFreshnessAt = new Date("2026-03-25T21:00:00.000Z");
    const oldPlanUpdatedAt = new Date("2026-03-20T00:00:00.000Z");
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 2 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        cwlActive: true,
        cwlPhase: "battle day",
        cwlEndsAt: new Date("2026-03-30T12:00:00.000Z"),
        cwlClanTag: "#QGRJ",
        cwlClanName: "Nontracked Clan",
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        cwlActive: true,
        cwlPhase: "battle day",
        cwlEndsAt: new Date("2026-03-30T12:00:00.000Z"),
        cwlClanTag: "#QGRJ",
        cwlClanName: "Nontracked Clan",
      }),
    ]);
    prismaMock.currentCwlRound.findMany.mockResolvedValue([
      {
        season: "2026-03",
        clanTag: "#QGRJ",
        clanName: "Nontracked Clan",
        roundDay: 2,
        roundState: "battle day",
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        endTime: new Date("2026-03-26T12:00:00.000Z"),
        sourceUpdatedAt: new Date("2026-03-25T22:00:00.000Z"),
        updatedAt: new Date("2026-03-25T23:00:00.000Z"),
      },
    ]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#QGRJ",
        playerTag: "#PYLQ0289",
        subbedIn: false,
        updatedAt: newerDisplayedFreshnessAt,
      },
      {
        clanTag: "#QGRJ",
        playerTag: "#QGRJ2222",
        subbedIn: false,
        updatedAt: olderDisplayedFreshnessAt,
      },
    ]);
    vi.mocked(cwlRotationService.listActivePlanExports).mockResolvedValue([
      {
        season: "2026-03",
        clanTag: "#QGRJ",
        clanName: "Nontracked Clan",
        version: 1,
        updatedAt: oldPlanUpdatedAt,
        rosterSize: 2,
        generatedFromRoundDay: 2,
        excludedPlayerTags: [],
        warningSummary: null,
        metadata: null,
        days: [
          {
            roundDay: 2,
            lineupSize: 2,
            locked: false,
            metadata: null,
            rows: [],
          },
        ],
      },
    ]);

    const interaction = makeTodoInteraction({ type: "CWL" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expectTodoLegendWithLastUpdated(description);
    expect(description).toContain(
      `:hourglass: last updated <t:${Math.floor(olderDisplayedFreshnessAt.getTime() / 1000)}:R>`,
    );
    expect(description).not.toContain(
      `:hourglass: last updated <t:${Math.floor(oldPlanUpdatedAt.getTime() / 1000)}:R>`,
    );
  });

  it("hides stale CWL clan context when the player is not a confirmed participant", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        cwlActive: false,
        cwlPhase: null,
        cwlEndsAt: null,
        cwlClanTag: "#2QG2C08UP",
        cwlClanName: "Clan Two",
      }),
    ]);

    const interaction = makeTodoInteraction({ type: "CWL" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("CWL Status: 0 / 0 attacks completed");
    expect(description).toContain("No CWL active");
    expect(description).not.toContain("Clan Two");
    expect(description).not.toContain("2QG2C08UP");
  });

  it("shows explicit inactive WAR page message when no active war contexts exist", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        warActive: false,
      }),
    ]);

    const interaction = makeTodoInteraction({ type: "WAR" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);
    expect(getReplyColor(interaction)).toBe(TODO_DEFAULT_EMBED_COLOR);
    expect(getReplyDescription(interaction)).toContain(
      "war status: 0 / 0 attacks completed",
    );
    expect(getReplyDescription(interaction)).toContain("No war active");
  });

  it("shows explicit inactive CWL page message when no active CWL contexts exist", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        cwlActive: false,
        cwlPhase: null,
        cwlEndsAt: null,
        cwlClanTag: null,
        cwlClanName: null,
      }),
    ]);

    const interaction = makeTodoInteraction({ type: "CWL" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);
    expect(getReplyColor(interaction)).toBe(TODO_DEFAULT_EMBED_COLOR);
    expect(getReplyDescription(interaction)).toContain(
      "CWL Status: 0 / 0 attacks completed",
    );
    expect(getReplyDescription(interaction)).toContain("No CWL active");
  });

  it("shows explicit inactive RAIDS page message when raid weekend is not active", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        raidActive: false,
      }),
    ]);

    const interaction = makeTodoInteraction({ type: "RAIDS" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);
    expect(getReplyDescription(interaction)).toContain("No raids active");
  });

  it("does not activate the RAIDS page when only an expired persisted raid row remains", async () => {
    vi.setSystemTime(new Date("2026-04-02T12:00:00.000Z"));
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-04-02T12:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        raidActive: true,
        raidAttacksUsed: 4,
        raidAttacksMax: 6,
        raidClanTag: "#PQL0289",
        raidClanName: "Clan One",
        raidEndsAt: new Date("2026-03-30T07:00:00.000Z"),
        raidSourceUpdatedAt: new Date("2026-03-29T12:00:00.000Z"),
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", name: "Clan One" },
    ]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([
      { clanTag: "#PQL0289", name: "Clan One" },
    ]);

    const interaction = makeTodoInteraction({ type: "RAIDS" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("No raids active");
    expect(description).not.toContain("Time remaining");
    expect(description).not.toContain("4 / 6");
    expect(description).not.toContain(":yellow_circle: Alpha - 4 / 6");
  });

  it("shows off-cycle GAMES view when clan games is not active", async () => {
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        gamesActive: false,
        gamesChampionTotal: 1200,
        gamesSeasonBaseline: 1200,
        gamesCycleKey: "1776758400000",
        gamesPoints: null,
        gamesTarget: null,
      }),
    ]);

    const interaction = makeTodoInteraction({ type: "GAMES" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);
    const description = getReplyDescription(interaction);
    expect(description).toContain(
      "Clan Games is not active. Showing lifetime Clan Games totals.",
    );
    expect(description).toContain("Alpha `#PYLQ0289` — 1,200");
  });

  it("classifies tracked, no-raid, and unknown RAID rows correctly", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
      { playerTag: "#LQ9P8R2", createdAt: new Date("2026-03-03T00:00:00.000Z") },
      { playerTag: "#CUV9900", createdAt: new Date("2026-03-04T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 4 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Tracked FWA Clan",
        raidClanTag: "#PQL0289",
        raidClanName: "Tracked FWA Clan",
        raidActive: true,
        raidAttacksUsed: 6,
        raidEndsAt: new Date("2026-03-29T07:00:00.000Z"),
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        clanTag: "#QGRJ",
        clanName: "Tracked Raid Clan",
        raidClanTag: "#QGRJ",
        raidClanName: "Tracked Raid Clan",
        raidActive: true,
        raidAttacksUsed: 1,
        raidEndsAt: new Date("2026-03-29T07:00:00.000Z"),
      }),
      makeSnapshotRow({
        playerTag: "#LQ9P8R2",
        playerName: "Charlie",
        clanTag: "#PQL0289",
        clanName: "Tracked FWA Clan",
        raidClanTag: "#PQL0289",
        raidClanName: "Tracked FWA Clan",
        raidActive: true,
        raidAttacksUsed: 0,
        raidEndsAt: new Date("2026-03-29T07:00:00.000Z"),
      }),
      makeSnapshotRow({
        playerTag: "#CUV9900",
        playerName: "Delta",
        clanTag: "#NONT",
        clanName: "Unknown Clan",
        raidClanTag: null,
        raidClanName: null,
        raidActive: true,
        raidAttacksUsed: 2,
        raidEndsAt: new Date("2026-03-29T07:00:00.000Z"),
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQL0289", name: "Tracked FWA Clan" },
    ]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([
      { clanTag: "#QGRJ", name: "Tracked Raid Clan" },
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        playerTag: "#PYLQ0289",
        clanTag: "#PQL0289",
        townHall: 15,
        sourceSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        playerTag: "#QGRJ2222",
        clanTag: "#QGRJ",
        townHall: 14,
        sourceSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        playerTag: "#LQ9P8R2",
        clanTag: "#PQL0289",
        townHall: 13,
        sourceSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        playerTag: "#CUV9900",
        clanTag: "#NONT",
        townHall: 16,
        sourceSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
      {
        playerTag: "#PYLQ0289",
        latestTownHall: 15,
        lastSeenAt: new Date("2026-03-26T00:00:00.000Z"),
        lastSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        playerTag: "#QGRJ2222",
        latestTownHall: 14,
        lastSeenAt: new Date("2026-03-26T00:00:00.000Z"),
        lastSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        playerTag: "#LQ9P8R2",
        latestTownHall: 13,
        lastSeenAt: new Date("2026-03-26T00:00:00.000Z"),
        lastSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);

    const interaction = makeTodoInteraction({ type: "RAIDS" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expectTodoLegendWithLastUpdated(description);
    expect(description).toContain("**Time remaining:** <t:");
    expect(countOccurrences(description, "<t:")).toBe(2);
    expect(description).toContain(":white_check_mark: Alpha - 6 / 6");
    expect(description).toContain(":yellow_circle: Bravo - 1 / 6");
    expect(description).toContain(":black_circle: Charlie - 0 / 6");
    expect(description).toContain(":yellow_circle: Delta - started raids in unknown clan");
  });

  it("queries current membership, active WAR owners, and active RAID owners separately for moved players", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#2RYGLU2UY",
        clanName: "Current Clan B",
        warActive: true,
        warClanTag: "#PQL0289",
        warClanName: "War Clan A",
        warPosition: 8,
        warPhase: "battle day",
        warAttacksUsed: 1,
        raidActive: true,
        raidClanTag: "#PQL0289",
        raidClanName: "Raid Clan A",
        raidAttacksUsed: 5,
        raidEndsAt: new Date("2026-03-30T07:00:00.000Z"),
      }),
    ]);
    prismaMock.trackedClan.findMany.mockImplementation(async (args: any) => {
      expect(args.where.tag.in).toEqual(
        expect.arrayContaining(["#2RYGLU2UY", "#PQL0289"]),
      );
      expect(args.where.tag.in).toHaveLength(2);
      return [{ tag: "#PQL0289", clanBadge: ":rd:", name: "War Clan A" }];
    });
    prismaMock.raidTrackedClan.findMany.mockImplementation(async (args: any) => {
      expect(args.where.clanTag.in).toEqual(
        expect.arrayContaining(["#2RYGLU2UY", "#PQL0289"]),
      );
      expect(args.where.clanTag.in).toHaveLength(2);
      return [{ clanTag: "#PQL0289", name: "Raid Clan A" }];
    });
    prismaMock.currentWar.findMany.mockImplementation(async (args: any) => {
      expect(args.where.clanTag.in).toEqual(
        expect.arrayContaining(["#2RYGLU2UY", "#PQL0289"]),
      );
      expect(args.where.clanTag.in).toHaveLength(2);
      return [
        {
          clanTag: "#2RYGLU2UY",
          clanName: "Current Clan B",
          warId: 1000,
          startTime: new Date("2026-03-24T12:00:00.000Z"),
          matchType: "FWA",
          outcome: "WIN",
          state: "finished",
          updatedAt: new Date("2026-03-25T12:00:00.000Z"),
        },
        {
          clanTag: "#PQL0289",
          clanName: "War Clan A",
          warId: 1001,
          startTime: new Date("2026-03-25T12:00:00.000Z"),
          matchType: "FWA",
          outcome: "WIN",
          state: "inWar",
          updatedAt: new Date("2026-03-26T00:00:00.000Z"),
        },
      ];
    });
    prismaMock.warAttacks.findMany.mockImplementation(async (args: any) => {
      expect(args.where.clanTag.in).toEqual(["#PQL0289"]);
      return [];
    });
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockImplementation(
      async (args: any) => {
        expect(args.where.clanTag.in).toEqual(["#PQL0289"]);
        return [
          {
            clanTag: "#PQL0289",
            playerTag: "#PYLQ0289",
            position: 8,
            playerName: "Alpha",
            townHall: 15,
          },
        ];
      },
    );
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        playerTag: "#PYLQ0289",
        clanTag: "#2RYGLU2UY",
        townHall: 15,
        sourceSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([]);
    prismaMock.fwaWarMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([]);
    prismaMock.currentCwlRound.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberHistory.findMany.mockResolvedValue([]);

    const pages = await buildTodoPagesForUser({
      discordUserId: "111111111111111111",
      nowMs: Date.now(),
    });

    expect(pages.pages.WAR).toContain(`${clanHeader("War Clan A", "#PQL0289")}`);
    expect(pages.pages.WAR).not.toContain("Current Clan B");
    expect(pages.pages.WAR).toContain("#8 Alpha - `1 / 2`");
    expect(pages.pages.RAIDS).toContain(":yellow_circle: Alpha - 5 / 6");
    expect(pages.pages.RAIDS).not.toContain("started raids in unknown clan");
  });

  it("sorts RAIDS rows by attacks used desc, then TH desc, then deterministic fallback order", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PQQQ0000", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#PYLL0002", createdAt: new Date("2026-03-02T00:00:00.000Z") },
      { playerTag: "#QGRJ2008", createdAt: new Date("2026-03-03T00:00:00.000Z") },
      { playerTag: "#CUV9900", createdAt: new Date("2026-03-04T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 4 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PQQQ0000",
        playerName: "Delta",
        raidActive: true,
        raidAttacksUsed: 3,
      }),
      makeSnapshotRow({
        playerTag: "#PYLL0002",
        playerName: "Charlie",
        raidActive: true,
        raidAttacksUsed: 3,
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2008",
        playerName: "Bravo",
        raidActive: true,
        raidAttacksUsed: 3,
      }),
      makeSnapshotRow({
        playerTag: "#CUV9900",
        playerName: "Alpha",
        raidActive: true,
        raidAttacksUsed: 1,
      }),
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        playerTag: "#PQQQ0000",
        clanTag: "#PQL0289",
        townHall: 15,
        sourceSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        playerTag: "#PYLL0002",
        clanTag: "#PQL0289",
        townHall: 15,
        sourceSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        playerTag: "#QGRJ2008",
        clanTag: "#PQL0289",
        townHall: 13,
        sourceSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        playerTag: "#CUV9900",
        clanTag: "#PQL0289",
        townHall: 16,
        sourceSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);

    const interaction = makeTodoInteraction({ type: "RAIDS" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    const indexDelta = description.indexOf("Delta - 3 / 6");
    const indexCharlie = description.indexOf("Charlie - 3 / 6");
    const indexBravo = description.indexOf("Bravo - 3 / 6");
    const indexAlpha = description.indexOf("Alpha - 1 / 6");

    expect(indexDelta).toBeGreaterThan(-1);
    expect(indexCharlie).toBeGreaterThan(-1);
    expect(indexBravo).toBeGreaterThan(-1);
    expect(indexAlpha).toBeGreaterThan(-1);
    expect(indexDelta).toBeLessThan(indexCharlie);
    expect(indexCharlie).toBeLessThan(indexBravo);
    expect(indexBravo).toBeLessThan(indexAlpha);
  });

  it("renders GAMES emojis by progress threshold and sorts by gamesPoints desc then gamesChampionTotal desc", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
      { playerTag: "#CUV9082", createdAt: new Date("2026-03-03T00:00:00.000Z") },
      { playerTag: "#LQ9P8R2", createdAt: new Date("2026-03-04T00:00:00.000Z") },
      { playerTag: "#Q2V8P9L2", createdAt: new Date("2026-03-05T00:00:00.000Z") },
      { playerTag: "#9C8VY2L2", createdAt: new Date("2026-03-06T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 6 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Echo",
        gamesActive: true,
        gamesPoints: 0,
        gamesChampionTotal: 5000,
        gamesEndsAt: new Date("2026-03-28T08:00:00.000Z"),
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Delta",
        gamesActive: true,
        gamesPoints: 3999,
        gamesChampionTotal: 6500,
        gamesEndsAt: new Date("2026-03-28T08:00:00.000Z"),
      }),
      makeSnapshotRow({
        playerTag: "#CUV9082",
        playerName: "Charlie",
        gamesActive: true,
        gamesPoints: 5200,
        gamesChampionTotal: 7000,
        gamesEndsAt: new Date("2026-03-28T08:00:00.000Z"),
      }),
      makeSnapshotRow({
        playerTag: "#LQ9P8R2",
        playerName: "Alpha",
        gamesActive: true,
        gamesPoints: 10000,
        gamesChampionTotal: 15000,
        gamesEndsAt: new Date("2026-03-28T08:00:00.000Z"),
      }),
      makeSnapshotRow({
        playerTag: "#Q2V8P9L2",
        playerName: "Bravo",
        gamesActive: true,
        gamesPoints: 4000,
        gamesChampionTotal: 8000,
        gamesEndsAt: new Date("2026-03-28T08:00:00.000Z"),
      }),
      makeSnapshotRow({
        playerTag: "#9C8VY2L2",
        playerName: "Foxtrot",
        gamesActive: true,
        gamesPoints: 3999,
        gamesChampionTotal: 5000,
        gamesEndsAt: new Date("2026-03-28T08:00:00.000Z"),
      }),
    ]);
    prismaMock.botSetting.findMany.mockResolvedValue([
      {
        key: "player_signal_state:#PYLQ0289",
        value: JSON.stringify({
          version: 1,
          lastSeenAtMs: new Date("2026-03-26T00:00:00.000Z").getTime(),
          updatedAtMs: new Date("2026-03-26T00:00:00.000Z").getTime(),
          signalTimes: {},
        }),
      },
      {
        key: "player_signal_state:#QGRJ2222",
        value: JSON.stringify({
          version: 1,
          lastSeenAtMs: new Date("2026-03-26T00:00:00.000Z").getTime(),
          updatedAtMs: new Date("2026-03-26T00:00:00.000Z").getTime(),
          signalTimes: {},
        }),
      },
      {
        key: "player_signal_state:#CUV9082",
        value: JSON.stringify({
          version: 1,
          lastSeenAtMs: new Date("2026-03-26T00:00:00.000Z").getTime(),
          updatedAtMs: new Date("2026-03-26T00:00:00.000Z").getTime(),
          signalTimes: {},
        }),
      },
      {
        key: "player_signal_state:#LQ9P8R2",
        value: JSON.stringify({
          version: 1,
          lastSeenAtMs: new Date("2026-03-26T00:00:00.000Z").getTime(),
          updatedAtMs: new Date("2026-03-26T00:00:00.000Z").getTime(),
          signalTimes: {},
        }),
      },
      {
        key: "player_signal_state:#Q2V8P9L2",
        value: JSON.stringify({
          version: 1,
          lastSeenAtMs: new Date("2026-03-26T00:00:00.000Z").getTime(),
          updatedAtMs: new Date("2026-03-26T00:00:00.000Z").getTime(),
          signalTimes: {},
        }),
      },
      {
        key: "player_signal_state:#9C8VY2L2",
        value: JSON.stringify({
          version: 1,
          lastSeenAtMs: new Date("2026-03-26T00:00:00.000Z").getTime(),
          updatedAtMs: new Date("2026-03-26T00:00:00.000Z").getTime(),
          signalTimes: {},
        }),
      },
    ]);

    const interaction = makeTodoInteraction({ type: "GAMES" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("**Time remaining:** <t:");
    expect(countOccurrences(description, "<t:")).toBe(2);
    expect(description).toContain("Alpha #LQ9P8R2 - clan games points: 10000/4000");
    expect(description).toContain("Bravo #Q2V8P9L2 - clan games points: 4000/4000");
    expect(description).toContain("Charlie #CUV9082 - clan games points: 5200/4000");
    expect(description).toContain("Delta #QGRJ2222 - clan games points: 3999/4000");
    expect(description).toContain("Foxtrot #9C8VY2L2 - clan games points: 3999/4000");
    expect(description).toContain(":black_circle: Echo #PYLQ0289 - clan games points: 0/4000");
    expect(description).toContain("🏆 Alpha #LQ9P8R2 - clan games points: 10000/4000");
    expect(description).toContain("✅ Bravo #Q2V8P9L2 - clan games points: 4000/4000");
    expect(description).toContain("✅ Charlie #CUV9082 - clan games points: 5200/4000");
    expect(description).not.toContain("- 🏆");
    expect(description).not.toContain("- ✅");
    expect(description).not.toContain("- 🟡");

    const indexTrophy = description.indexOf("Alpha #LQ9P8R2");
    const indexBravo = description.indexOf("Bravo #Q2V8P9L2");
    const indexCharlie = description.indexOf("Charlie #CUV9082");
    const indexDelta = description.indexOf("Delta #QGRJ2222");
    const indexFoxtrot = description.indexOf("Foxtrot #9C8VY2L2");
    const indexEcho = description.indexOf("Echo #PYLQ0289");
    expect(indexTrophy).toBeGreaterThan(-1);
    expect(indexBravo).toBeGreaterThan(-1);
    expect(indexCharlie).toBeGreaterThan(-1);
    expect(indexDelta).toBeGreaterThan(-1);
    expect(indexFoxtrot).toBeGreaterThan(-1);
    expect(indexEcho).toBeGreaterThan(-1);
    expect(description).not.toContain("- Echo #PYLQ0289 - clan games points: 0/4000");
    expect(indexTrophy).toBeLessThan(indexCharlie);
    expect(indexCharlie).toBeLessThan(indexBravo);
    expect(indexBravo).toBeLessThan(indexDelta);
    expect(indexDelta).toBeLessThan(indexFoxtrot);
    expect(indexFoxtrot).toBeLessThan(indexEcho);
  });
  it("falls back to PlayerLink identity for linked rows before final raw-tag fallback", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      {
        playerTag: "#PYLQ0289",
        playerName: "Linked Alias",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
      {
        playerTag: "#QGRJ2222",
        playerName: null,
        createdAt: new Date("2026-03-02T00:00:00.000Z"),
      },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 2 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "#PYLQ0289",
        gamesActive: true,
        gamesPoints: 1200,
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "",
        gamesActive: true,
        gamesPoints: 0,
      }),
    ]);

    const interaction = makeTodoInteraction({ type: "GAMES" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("🟡 Linked Alias #PYLQ0289 - clan games points: 1200/4000");
    expect(description).not.toContain("- 🟡 Linked Alias #PYLQ0289");
    expect(description).toContain(":black_circle: #QGRJ2222 - clan games points: 0/4000");
  });

  it("does not use discordUsername as normal todo player identity fallback", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      {
        playerTag: "#PYLQ0289",
        discordUsername: "tonyk_2020",
        playerName: null,
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "#PYLQ0289",
        gamesActive: true,
        gamesPoints: 1200,
      }),
    ]);

    const interaction = makeTodoInteraction({ type: "GAMES" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain("🟡 #PYLQ0289 - clan games points: 1200/4000");
    expect(description).not.toContain("- 🟡 #PYLQ0289 - clan games points: 1200/4000");
    expect(description).not.toContain("tonyk_2020");
  });

  it("renders GAMES not-started rows with :black_circle: and no extra bullet prefix", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 2 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        gamesActive: true,
        gamesPoints: 1200,
        gamesChampionTotal: 1200,
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        gamesActive: false,
        gamesPoints: 0,
        gamesChampionTotal: 0,
      }),
    ]);

    const interaction = makeTodoInteraction({ type: "GAMES" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain(
      ":black_circle: Bravo #QGRJ2222 - clan games points: 0/4000 - not active",
    );
    expect(description).not.toContain(
      "- :black_circle: Bravo #QGRJ2222 - clan games points: 0/4000 - not active",
    );
  });

  it("renders post-reward off-cycle lifetime rankings for all linked accounts", async () => {
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));
    prismaMock.playerLink.findMany.mockResolvedValue([
      {
        playerTag: "#PYLQ0289",
        playerName: "Linked Alpha",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
      {
        playerTag: "#QGRJ2222",
        createdAt: new Date("2026-03-02T00:00:00.000Z"),
      },
      {
        playerTag: "#CUV9082",
        playerName: "Linked Charlie",
        createdAt: new Date("2026-03-03T00:00:00.000Z"),
      },
      {
        playerTag: "#LQ9P8R2",
        createdAt: new Date("2026-03-04T00:00:00.000Z"),
      },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 4 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha Snapshot",
        gamesActive: false,
        gamesChampionTotal: 24000,
        gamesSeasonBaseline: 24000,
        gamesCycleKey: "1776758400000",
        gamesPoints: null,
        gamesTarget: null,
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo Snapshot",
        gamesActive: false,
        gamesChampionTotal: 30000,
        gamesSeasonBaseline: 30000,
        gamesCycleKey: "1776758400000",
        gamesPoints: null,
        gamesTarget: null,
      }),
      makeSnapshotRow({
        playerTag: "#CUV9082",
        playerName: "Charlie Snapshot",
        gamesActive: false,
        gamesChampionTotal: 18000,
        gamesSeasonBaseline: 18000,
        gamesCycleKey: "1776758400000",
        gamesPoints: null,
        gamesTarget: null,
      }),
      makeSnapshotRow({
        playerTag: "#LQ9P8R2",
        playerName: "Delta Snapshot",
        gamesActive: false,
        gamesChampionTotal: null,
        gamesSeasonBaseline: null,
        gamesCycleKey: "1776758400000",
        gamesPoints: null,
        gamesTarget: null,
      }),
    ]);

    const interaction = makeTodoInteraction({ type: "GAMES" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    const statusIndex = description.indexOf(
      "Clan Games is not active. Showing lifetime Clan Games totals.",
    );
    const lifetimeBravoIndex = description.indexOf(
      "Bravo Snapshot `#QGRJ2222` — 30,000",
    );
    const lifetimeAlphaIndex = description.indexOf(
      "Alpha Snapshot `#PYLQ0289` — 24,000",
    );
    const lifetimeCharlieIndex = description.indexOf(
      "Charlie Snapshot `#CUV9082` — 18,000",
    );
    const lifetimeDeltaIndex = description.indexOf("Delta Snapshot `#LQ9P8R2` — 0");

    expect(statusIndex).toBeGreaterThan(-1);
    expect(description).not.toContain("**This season participants");
    expect(lifetimeAlphaIndex).toBeGreaterThan(lifetimeBravoIndex);
    expect(lifetimeCharlieIndex).toBeGreaterThan(lifetimeAlphaIndex);
    expect(lifetimeDeltaIndex).toBeGreaterThan(lifetimeCharlieIndex);
  });

  it("shows latest Clan Games reward-collection results throughout the extended claim window", async () => {
    vi.setSystemTime(new Date("2026-04-03T12:00:00.000Z"));
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 2 },
      _max: { updatedAt: new Date("2026-04-03T11:40:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        gamesActive: false,
        gamesPoints: 3900,
        gamesChampionTotal: 12345,
        gamesSeasonBaseline: 10000,
        gamesCycleKey: "1774166400000",
        gamesEndsAt: new Date("2026-03-28T08:00:00.000Z"),
        lastUpdatedAt: new Date("2026-04-03T11:40:00.000Z"),
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        gamesActive: false,
        gamesPoints: 0,
        gamesTarget: 4000,
        gamesChampionTotal: 10000,
        gamesSeasonBaseline: 10000,
        gamesCycleKey: "1774166400000",
        gamesEndsAt: new Date("2026-03-28T08:00:00.000Z"),
        lastUpdatedAt: new Date("2026-04-03T11:40:00.000Z"),
      }),
    ]);

    const interaction = makeTodoInteraction({ type: "GAMES" });
    await Todo.run({} as any, interaction as any, makeCocServiceSpy() as any);

    const description = getReplyDescription(interaction);
    expect(description).toContain(
      "Clan Games point earning has ended. Showing latest Clan Games results during reward collection.",
    );
    expect(description).toContain("**Reward collection time remaining:** <t:");
    expect(description).toContain("Alpha #PYLQ0289 - latest clan games points: 3900/4000");
    expect(description).toContain(
      ":black_circle: Bravo #QGRJ2222 - latest clan games points: 0/4000 - non-participant",
    );
  });
});

describe("/todo pagination buttons", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    resetTodoRenderCacheForTest();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-26T00:00:00.000Z"));

    prismaMock.playerLink.findMany.mockReset();
    prismaMock.todoPlayerSnapshot.aggregate.mockReset();
    prismaMock.todoPlayerSnapshot.findMany.mockReset();
    prismaMock.fwaPlayerCatalog.findMany.mockReset();
    prismaMock.fwaClanMemberCurrent.findMany.mockReset();
    prismaMock.fwaWarMemberCurrent.findMany.mockReset();
    prismaMock.currentWar.findMany.mockReset();
    prismaMock.warAttacks.findMany.mockReset();
    prismaMock.trackedClan.findMany.mockReset();
    prismaMock.raidTrackedClan.findMany.mockReset();
    prismaMock.cwlTrackedClan.findMany.mockReset();
    prismaMock.cwlEventClan.findMany.mockReset();
    prismaMock.cwlRotationPlan.findMany.mockReset();
    prismaMock.cwlRotationPlanDay.findMany.mockReset();
    prismaMock.cwlPlayerClanSeason.findMany.mockReset();
    prismaMock.cwlPlayerClanSeason.upsert.mockReset();
    prismaMock.botSetting.findMany.mockReset();
    prismaMock.playerCurrent.findMany.mockResolvedValue([]);
    mockCurrentCwlEventsForRequestedTags();
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlRotationPlan.findMany.mockResolvedValue([]);
    prismaMock.cwlRotationPlanDay.findMany.mockResolvedValue([]);
    vi.spyOn(cwlRotationService, "listActivePlanExports").mockResolvedValue([]);

    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 2 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        warActive: false,
        warAttacksUsed: 1,
        cwlAttacksUsed: 1,
        raidAttacksUsed: 3,
        gamesPoints: 1200,
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        warActive: false,
        warAttacksUsed: 2,
        cwlAttacksUsed: 0,
        raidAttacksUsed: 0,
        gamesPoints: 4000,
      }),
    ]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaWarMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    prismaMock.warAttacks.findMany.mockResolvedValue([]);
    prismaMock.warAttacks.groupBy.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([
      { clanTag: "#PQL0289" },
    ]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([]);
    prismaMock.cwlPlayerClanSeason.upsert.mockResolvedValue(undefined);
    prismaMock.botSetting.findMany.mockResolvedValue([]);
    vi.spyOn(todoLastViewedTypeService, "setLastViewedType").mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("paginates across WAR/CWL/RAIDS/GAMES with user-scoped access", async () => {
    const checks: Array<{ type: TodoType; contains: string }> = [
      { type: "WAR", contains: "No war active" },
      { type: "CWL", contains: "CWL Status:" },
      { type: "RAIDS", contains: "Alpha - 3 / 6" },
      { type: "GAMES", contains: "clan games points:" },
    ];

    for (const check of checks) {
      const interaction = makeTodoButtonInteraction({
        customId: buildTodoPageButtonCustomId("111111111111111111", check.type),
      });
      await handleTodoPageButtonInteraction(interaction as any, makeCocServiceSpy() as any);

      expect(interaction.update).toHaveBeenCalledTimes(1);
      const payload = interaction.update.mock.calls[0]?.[0] as any;
      const embed = payload.embeds[0].toJSON();
      expect(embed.title).toBe(`Todo - ${check.type}`);
      expect(String(embed.description ?? "")).toContain(check.contains);
      expect(interaction.reply).not.toHaveBeenCalled();
    }
  });

  it("keeps overflow pages private when a button is pressed on a private view", async () => {
    const alphabet = "PYLQGRJCUV0289";
    prismaMock.playerLink.findMany.mockResolvedValue(
      Array.from({ length: 300 }, (_, index) => ({
        playerTag: `#PY${alphabet[Math.floor(index / 196) % 14]}${alphabet[Math.floor(index / 14) % 14]}${alphabet[index % 14]}`,
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      })),
    );
    const privateMessage = { id: "999999999999999999", flags: { has: () => true } };
    for (const press of ["page", "refresh"] as const) {
      const scope = { guildScopeId: "123456789012345678", requesterUserId: "111111111111111111", targetUserId: "111111111111111111", type: "GAMES" as const };
      const interaction: any = {
        ...makeTodoButtonInteraction({
          customId: press === "page" ? buildTodoPageButtonCustomId(scope) : buildTodoRefreshButtonCustomId(scope),
        }),
        message: privateMessage,
        ephemeral: null,
      };
      if (press === "page") await handleTodoPageButtonInteraction(interaction, makeCocServiceSpy() as any);
      else await handleTodoRefreshButtonInteraction(interaction, makeCocServiceSpy() as any);

      expect(interaction.followUp).toHaveBeenCalled();
      for (const [payload] of interaction.followUp.mock.calls) expect(payload.ephemeral).toBe(true);
    }
  });

  it("denies other users on scoped refresh and page handlers, and opens self accounts To-do privately", async () => {
    const ownerId = "111111111111111111";
    const otherId = "222222222222222222";
    const refresh = makeTodoButtonInteraction({
      customId: buildTodoRefreshButtonCustomId({ guildScopeId: "123456789012345678", requesterUserId: ownerId, targetUserId: ownerId, type: "WAR" }),
      userId: otherId,
    });
    await handleTodoRefreshButtonInteraction(refresh as any, makeCocServiceSpy() as any);
    expect(refresh.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(prismaMock.playerLink.findMany).not.toHaveBeenCalled();

    const page = makeTodoButtonInteraction({
      customId: buildTodoPageButtonCustomId({ guildScopeId: "123456789012345678", requesterUserId: ownerId, targetUserId: ownerId, type: "CWL" }),
      userId: otherId,
    });
    await handleTodoPageButtonInteraction(page as any, makeCocServiceSpy() as any);
    expect(page.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(page.update).not.toHaveBeenCalled();

    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
    ]);
    const accountButton = makeTodoButtonInteraction({ customId: "accounts:test:todo", userId: ownerId });
    await openSelfTodoFromAccounts({ interaction: accountButton as any, cocService: makeCocServiceSpy() as any, targetDiscordUserId: ownerId });
    expect(accountButton.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(accountButton.editReply).toHaveBeenCalledWith(expect.objectContaining({ embeds: expect.any(Array) }));

    const buttons = accountButton.editReply.mock.calls[0][0].components.flatMap((row: any) => row.toJSON().components);
    const backId = buttons.find((button: any) => button.label === "Back to Accounts").custom_id;
    const firstPageId = buttons.find((button: any) => button.label === "WAR").custom_id;
    const accountPage = makeTodoButtonInteraction({ customId: firstPageId });
    await handleTodoPageButtonInteraction(accountPage as any, makeCocServiceSpy() as any);
    const pageButtons = accountPage.update.mock.calls[0][0].components.flatMap((row: any) => row.toJSON().components);
    expect(pageButtons).toContainEqual(expect.objectContaining({ custom_id: backId }));

    const refreshId = pageButtons.find((button: any) => button.custom_id.startsWith("todo-refresh:")).custom_id;
    const accountRefresh = makeTodoButtonInteraction({ customId: refreshId });
    await handleTodoRefreshButtonInteraction(accountRefresh as any, makeCocServiceSpy() as any);
    const refreshed = accountRefresh.editReply.mock.calls.at(-1)?.[0];
    expect(refreshed.components.flatMap((row: any) => row.toJSON().components))
      .toContainEqual(expect.objectContaining({ custom_id: backId }));

    for (const args of [{ userId: otherId }, { guildId: "555555555555555555" }]) {
      const denied = makeTodoButtonInteraction({ customId: backId, ...args });
      await handleTodoPageButtonInteraction(denied as any, makeCocServiceSpy() as any);
      expect(denied.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
      expect(denied.deleteReply).not.toHaveBeenCalled();
    }
    const back = makeTodoButtonInteraction({ customId: backId });
    await handleTodoPageButtonInteraction(back as any, makeCocServiceSpy() as any);
    expect(back.deferUpdate).toHaveBeenCalledOnce();
    expect(back.deleteReply).toHaveBeenCalledOnce();
    expect(back.editReply).not.toHaveBeenCalled();

    const unauthorizedAccountButton = makeTodoButtonInteraction({ customId: "accounts:test:todo", userId: otherId });
    await openSelfTodoFromAccounts({ interaction: unauthorizedAccountButton as any, cocService: makeCocServiceSpy() as any, targetDiscordUserId: ownerId });
    expect(unauthorizedAccountButton.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(unauthorizedAccountButton.deferReply).not.toHaveBeenCalled();
  });

  it("rejects stale guild-scoped clicks without rendering or refreshing", async () => {
    const staleRefresh = makeTodoButtonInteraction({
      customId: buildTodoRefreshButtonCustomId({ guildScopeId: "111111111111111111", requesterUserId: "111111111111111111", targetUserId: "222222222222222222", type: "WAR" }),
      userId: "111111111111111111",
      guildId: "999999999999999999",
    });
    await handleTodoRefreshButtonInteraction(staleRefresh as any, makeCocServiceSpy() as any);
    expect(staleRefresh.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(staleRefresh.update).not.toHaveBeenCalled();

    const stalePage = makeTodoButtonInteraction({
      customId: buildTodoPageButtonCustomId({ guildScopeId: "111111111111111111", requesterUserId: "111111111111111111", targetUserId: "222222222222222222", type: "WAR" }),
      userId: "111111111111111111",
      guildId: "999999999999999999",
    });
    await handleTodoPageButtonInteraction(stalePage as any, makeCocServiceSpy() as any);
    expect(stalePage.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(stalePage.update).not.toHaveBeenCalled();
    expect(prismaMock.playerLink.findMany).not.toHaveBeenCalled();
  });

  it("keeps cache scoped by user identity for repeated interactions", async () => {
    prismaMock.playerLink.findMany.mockImplementation(async (args: any) => {
      const userId = String(args?.where?.discordUserId ?? "");
      if (userId === "111111111111111111") {
        return [
          { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
          { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
        ];
      }
      return [
        { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
        { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
      ];
    });

    const firstUserWar = makeTodoButtonInteraction({
      customId: buildTodoPageButtonCustomId("111111111111111111", "WAR"),
    });
    await handleTodoPageButtonInteraction(firstUserWar as any, makeCocServiceSpy() as any);

    const firstUserCwl = makeTodoButtonInteraction({
      customId: buildTodoPageButtonCustomId("111111111111111111", "CWL"),
    });
    await handleTodoPageButtonInteraction(firstUserCwl as any, makeCocServiceSpy() as any);

    const secondUserWar = makeTodoButtonInteraction({
      customId: buildTodoPageButtonCustomId("222222222222222222", "WAR"),
      userId: "222222222222222222",
    });
    await handleTodoPageButtonInteraction(secondUserWar as any, makeCocServiceSpy() as any);

    expect(prismaMock.todoPlayerSnapshot.findMany).toHaveBeenCalledTimes(2);
  });

  it("busts cached todo pages after refresh so later page switches see refreshed CWL data", async () => {
    const discordUserId = "111111111111111111";
    let snapshotRows = [
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        cwlClanTag: "#PQL0289",
        cwlClanName: "Clan One",
        cwlActive: true,
        cwlPhase: "battle day",
        cwlAttacksUsed: 0,
        cwlAttacksMax: 1,
      }),
    ];

    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockImplementation(async () => ({
      _count: { _all: snapshotRows.length },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    }));
    prismaMock.todoPlayerSnapshot.findMany.mockImplementation(async () => snapshotRows);

    const initialPages = await buildTodoPagesForUser({
      discordUserId,
      cocService: makeCocServiceSpy() as any,
    });
    expect(initialPages.pages.CWL).toContain("CWL Status: 0 / 1 attacks completed");

    snapshotRows = [
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        cwlClanTag: "#PQL0289",
        cwlClanName: "Clan One",
        cwlActive: true,
        cwlPhase: "battle day",
        cwlAttacksUsed: 1,
        cwlAttacksMax: 1,
      }),
    ];

    const cachedPages = await buildTodoPagesForUser({
      discordUserId,
      cocService: makeCocServiceSpy() as any,
    });
    expect(cachedPages.pages.CWL).toContain("CWL Status: 0 / 1 attacks completed");

    bumpTodoRenderCacheGenerationForUser(discordUserId);
    const refreshedPages = await buildTodoPagesForUser({
      discordUserId,
      cocService: makeCocServiceSpy() as any,
    });
    expect(refreshedPages.pages.CWL).toContain("CWL Status: 1 / 1 attacks completed");
  });

  it("keeps the last updated legend tied to persisted snapshot freshness across rerenders and page types", async () => {
    const discordUserId = "111111111111111111";
    const firstRefreshAt = new Date("2026-03-25T20:00:00.000Z");
    const secondRefreshAt = new Date("2026-03-25T21:00:00.000Z");
    const snapshotRows = [
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        cwlClanTag: "#PQL0289",
        cwlClanName: "Clan One",
        lastUpdatedAt: firstRefreshAt,
        updatedAt: firstRefreshAt,
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        cwlClanTag: "#PQL0289",
        cwlClanName: "Clan One",
        lastUpdatedAt: firstRefreshAt,
        updatedAt: firstRefreshAt,
      }),
    ];

    const setDisplayedFreshness = (freshness: Date) => {
      prismaMock.currentWar.findMany.mockResolvedValue([
        {
          clanTag: "#PQL0289",
          warId: 101,
          state: "inWar",
          startTime: new Date("2026-03-25T12:00:00.000Z"),
          endTime: new Date("2026-03-31T12:00:00.000Z"),
          matchType: "FWA",
          outcome: "WIN",
          updatedAt: freshness,
        },
      ]);
      prismaMock.warAttacks.findMany.mockResolvedValue([]);
      prismaMock.warAttacks.groupBy.mockResolvedValue([{ clanTag: "#PQL0289", _max: { updatedAt: freshness } }]);
      prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
        {
          playerTag: "#PYLQ0289",
          clanTag: "#PQL0289",
          townHall: 15,
          sourceSyncedAt: freshness,
        },
        {
          playerTag: "#QGRJ2222",
          clanTag: "#PQL0289",
          townHall: 14,
          sourceSyncedAt: freshness,
        },
      ]);
      prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
        {
          playerTag: "#PYLQ0289",
          latestTownHall: 15,
          lastSeenAt: freshness,
          lastSyncedAt: freshness,
        },
        {
          playerTag: "#QGRJ2222",
          latestTownHall: 14,
          lastSeenAt: freshness,
          lastSyncedAt: freshness,
        },
      ]);
      prismaMock.botSetting.findMany.mockResolvedValue([
        {
          key: "player_signal_state:#PYLQ0289",
          value: JSON.stringify({
            version: 1,
            lastSeenAtMs: freshness.getTime(),
            updatedAtMs: freshness.getTime(),
            signalTimes: {},
          }),
        },
        {
          key: "player_signal_state:#QGRJ2222",
          value: JSON.stringify({
            version: 1,
            lastSeenAtMs: freshness.getTime(),
            updatedAtMs: freshness.getTime(),
            signalTimes: {},
          }),
        },
      ]);
      prismaMock.currentCwlRound.findMany.mockResolvedValue([
        {
          season: "2026-03",
          clanTag: "#PQL0289",
          clanName: "Clan One",
          roundDay: 1,
          roundState: "idle",
          startTime: null,
          endTime: null,
          sourceUpdatedAt: freshness,
          updatedAt: freshness,
        },
      ]);
      prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
      vi.spyOn(cwlRotationService, "listActivePlanExports").mockResolvedValue([]);
    };

    setDisplayedFreshness(firstRefreshAt);

    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue(snapshotRows);
    prismaMock.todoPlayerSnapshot.aggregate
      .mockResolvedValueOnce({
        _count: { _all: 2 },
        _max: { lastUpdatedAt: firstRefreshAt, updatedAt: firstRefreshAt },
      })
      .mockResolvedValueOnce({
        _count: { _all: 2 },
        _max: { lastUpdatedAt: firstRefreshAt, updatedAt: firstRefreshAt },
      })
      .mockResolvedValueOnce({
        _count: { _all: 2 },
        _max: { lastUpdatedAt: secondRefreshAt, updatedAt: secondRefreshAt },
      });

    const firstPages = await buildTodoPagesForUser({
      discordUserId,
      cocService: makeCocServiceSpy() as any,
    });
    expectTodoPagesLastUpdatedAt(firstPages.pages, firstRefreshAt, "war data updated");

    const rerenderedPages = await buildTodoPagesForUser({
      discordUserId,
      cocService: makeCocServiceSpy() as any,
    });
    expectTodoPagesLastUpdatedAt(rerenderedPages.pages, firstRefreshAt, "war data updated");

    setDisplayedFreshness(secondRefreshAt);
    const refreshedPages = await buildTodoPagesForUser({
      discordUserId,
      cocService: makeCocServiceSpy() as any,
    });
    expect(refreshedPages.pages.RAIDS).toContain(
      `:hourglass: last updated <t:${Math.floor(firstRefreshAt.getTime() / 1000)}:R>`,
    );
    expect(refreshedPages.pages.WAR).toContain(
      `:hourglass: war data updated <t:${Math.floor(secondRefreshAt.getTime() / 1000)}:R>`,
    );
    expect(refreshedPages.pages.CWL).toContain(
      `:hourglass: last updated <t:${Math.floor(secondRefreshAt.getTime() / 1000)}:R>`,
    );
    expect(refreshedPages.pages.GAMES).toContain(
      `:hourglass: last updated <t:${Math.floor(secondRefreshAt.getTime() / 1000)}:R>`,
    );
  });

  it("keeps RAID freshness tied to preserved raidSourceUpdatedAt even when global timestamps are newer", async () => {
    const discordUserId = "111111111111111111";
    const preservedRaidSourceUpdatedAt = new Date("2026-03-25T19:00:00.000Z");
    const newerLastUpdatedAt = new Date("2026-03-25T20:00:00.000Z");
    const newerUpdatedAt = new Date("2026-03-25T21:00:00.000Z");
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", discordUserId },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { lastUpdatedAt: newerLastUpdatedAt, updatedAt: newerUpdatedAt },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: true,
        warAttacksUsed: 1,
        warAttacksMax: 2,
        warPhase: "battle day",
        warEndsAt: new Date("2026-03-31T12:00:00.000Z"),
        warPosition: 8,
        warSourceUpdatedAt: newerUpdatedAt,
        raidActive: true,
        raidClanTag: "#PQL0289",
        raidClanName: "Clan One",
        raidAttacksUsed: 3,
        raidAttacksMax: 6,
        raidSourceUpdatedAt: preservedRaidSourceUpdatedAt,
        lastUpdatedAt: newerLastUpdatedAt,
        updatedAt: newerUpdatedAt,
      }),
    ]);

    const pages = await buildTodoPagesForUser({
      discordUserId,
      nowMs: new Date("2026-03-26T00:00:00.000Z").getTime(),
    });

    expect(pages.pages.RAIDS).toContain(
      `:hourglass: last updated <t:${Math.floor(preservedRaidSourceUpdatedAt.getTime() / 1000)}:R>`,
    );
    expect(pages.pages.RAIDS).not.toContain(
      `:hourglass: last updated <t:${Math.floor(newerLastUpdatedAt.getTime() / 1000)}:R>`,
    );
    expect(pages.pages.WAR).toContain(
      `:hourglass: war data updated <t:${Math.floor(newerUpdatedAt.getTime() / 1000)}:R>`,
    );
    expect(pages.pages.WAR).not.toContain(
      `:hourglass: war data updated <t:${Math.floor(preservedRaidSourceUpdatedAt.getTime() / 1000)}:R>`,
    );
  });

  it("falls back to preserved lastUpdatedAt when raidSourceUpdatedAt is missing", async () => {
    const discordUserId = "111111111111111111";
    const preservedLastUpdatedAt = new Date("2026-03-25T21:00:00.000Z");
    const olderUpdatedAt = new Date("2026-03-25T19:00:00.000Z");
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", discordUserId },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { lastUpdatedAt: preservedLastUpdatedAt, updatedAt: olderUpdatedAt },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#PQL0289",
        clanName: "Clan One",
        warActive: false,
        cwlActive: false,
        cwlClanTag: null,
        cwlClanName: null,
        gamesActive: false,
        raidActive: true,
        raidClanTag: "#PQL0289",
        raidClanName: "Clan One",
        raidAttacksUsed: 3,
        raidAttacksMax: 6,
        raidSourceUpdatedAt: null,
        lastUpdatedAt: preservedLastUpdatedAt,
        updatedAt: olderUpdatedAt,
      }),
    ]);

    const pages = await buildTodoPagesForUser({
      discordUserId,
      nowMs: new Date("2026-03-26T00:00:00.000Z").getTime(),
    });

    expect(pages.pages.RAIDS).toContain(
      `:hourglass: last updated <t:${Math.floor(preservedLastUpdatedAt.getTime() / 1000)}:R>`,
    );
    expect(pages.pages.RAIDS).not.toContain(
      `:hourglass: last updated <t:${Math.floor(olderUpdatedAt.getTime() / 1000)}:R>`,
    );
  });

  it("falls back to updatedAt when raidSourceUpdatedAt and lastUpdatedAt are missing", async () => {
    const discordUserId = "111111111111111111";
    const updatedAt = new Date("2026-03-25T22:00:00.000Z");
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", discordUserId },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 1 },
      _max: { lastUpdatedAt: null, updatedAt },
    });
    const snapshotRow = makeSnapshotRow({
      playerTag: "#PYLQ0289",
      playerName: "Alpha",
      clanTag: "#PQL0289",
      clanName: "Clan One",
      warActive: false,
      cwlActive: false,
      cwlClanTag: null,
      cwlClanName: null,
      gamesActive: false,
      raidActive: true,
      raidClanTag: "#PQL0289",
      raidClanName: "Clan One",
      raidAttacksUsed: 3,
      raidAttacksMax: 6,
      raidSourceUpdatedAt: null,
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      {
        ...snapshotRow,
        lastUpdatedAt: null,
        updatedAt,
      },
    ]);

    const pages = await buildTodoPagesForUser({
      discordUserId,
      nowMs: new Date("2026-03-26T00:00:00.000Z").getTime(),
    });

    expect(pages.pages.RAIDS).toContain(
      `:hourglass: last updated <t:${Math.floor(updatedAt.getTime() / 1000)}:R>`,
    );
  });

  it("rejects button interactions from non-requesting users", async () => {
    const interaction = makeTodoButtonInteraction({
      customId: buildTodoPageButtonCustomId("111111111111111111", "WAR"),
      userId: "222222222222222222",
    });

    await handleTodoPageButtonInteraction(interaction as any, makeCocServiceSpy() as any);

    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    expect(interaction.update).not.toHaveBeenCalled();
  });

  it("updates remembered page when pagination changes page type", async () => {
    const setSpy = vi
      .spyOn(todoLastViewedTypeService, "setLastViewedType")
      .mockResolvedValue(undefined);
    const interaction = makeTodoButtonInteraction({
      customId: buildTodoPageButtonCustomId("111111111111111111", "CWL"),
    });

    await handleTodoPageButtonInteraction(interaction as any, makeCocServiceSpy() as any);

    expect(setSpy).toHaveBeenCalledWith({
      discordUserId: "111111111111111111",
      type: "CWL",
    });
  });
});

/** Refreshing a page other than CWL checks CWL only while it can be running. */
const duringCwl = () => vi.setSystemTime(new Date("2026-03-05T12:00:00Z"));

describe("/todo refresh button", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    resetTodoRenderCacheForTest();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-26T00:00:00.000Z"));

    prismaMock.playerLink.findMany.mockReset();
    prismaMock.todoPlayerSnapshot.aggregate.mockReset();
    prismaMock.todoPlayerSnapshot.findMany.mockReset();
    prismaMock.fwaPlayerCatalog.findMany.mockReset();
    prismaMock.fwaClanMemberCurrent.findMany.mockReset();
    prismaMock.fwaWarMemberCurrent.findMany.mockReset();
    prismaMock.currentWar.findMany.mockReset();
    prismaMock.warAttacks.findMany.mockReset();
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockReset();
    prismaMock.trackedClan.findMany.mockReset();
    prismaMock.raidTrackedClan.findMany.mockReset();
    prismaMock.cwlTrackedClan.findMany.mockReset();
    prismaMock.cwlEventClan.findMany.mockReset();
    prismaMock.cwlPlayerClanSeason.findMany.mockReset();
    prismaMock.cwlPlayerClanSeason.upsert.mockReset();
    prismaMock.botSetting.findMany.mockReset();
    prismaMock.playerCurrent.findMany.mockResolvedValue([]);
    mockCurrentCwlEventsForRequestedTags();

    prismaMock.playerLink.findMany.mockImplementation(async (args: any) => {
      const userId = String(args?.where?.discordUserId ?? "");
      if (userId === "222222222222222222") {
        return [
          { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
          { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
        ];
      }
      return [
        { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
        { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
      ];
    });
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 2 },
      _max: { updatedAt: new Date("2026-03-26T00:00:00.000Z") },
    });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        warAttacksUsed: 1,
        cwlAttacksUsed: 1,
        raidAttacksUsed: 3,
        gamesPoints: 1200,
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        warAttacksUsed: 2,
        cwlAttacksUsed: 0,
        raidAttacksUsed: 0,
        gamesPoints: 2000,
      }),
    ]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaWarMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    prismaMock.warAttacks.findMany.mockResolvedValue([]);
    prismaMock.warAttacks.groupBy.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([]);
    prismaMock.cwlPlayerClanSeason.upsert.mockResolvedValue(undefined);
    prismaMock.botSetting.findMany.mockResolvedValue([]);
    vi.spyOn(todoLastViewedTypeService, "setLastViewedType").mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("refreshes the target user snapshots and updates the existing message on the same page", async () => {
    duringCwl();
    const bumpSpy = vi.spyOn(TodoServiceModule, "bumpTodoRenderCacheGenerationForUser");
    const cwlRefreshSpy = vi
      .spyOn(cwlStateService, "refreshTrackedCwlStateForPlayerTags")
      .mockResolvedValue({
        season: "2026-03",
        trackedClanCount: 1,
        refreshedClanCount: 1,
        currentRoundCount: 1,
        currentMemberCount: 2,
        historyRoundCount: 0,
        historyMemberCount: 0,
      });
    const refreshSpy = vi
      .spyOn(todoSnapshotService, "refreshSnapshotsForPlayerTags")
      .mockResolvedValue({ playerCount: 2, updatedCount: 2 });
    const interaction = makeTodoButtonInteraction({
      customId: buildTodoRefreshButtonCustomId({
        guildScopeId: "123456789012345678",
        requesterUserId: "111111111111111111",
        targetUserId: "222222222222222222",
        type: "GAMES",
      }),
      userId: "111111111111111111",
      guildId: "123456789012345678",
    });

    await handleTodoRefreshButtonInteraction(interaction as any, makeCocServiceSpy() as any);

    expect(interaction.update).toHaveBeenCalledTimes(1);
    expect(interaction.deferUpdate).not.toHaveBeenCalled();
    expect(cwlRefreshSpy).toHaveBeenCalledWith({
      cocService: expect.anything(),
      playerTags: ["#PYLQ0289", "#QGRJ2222"],
    });
    expect(refreshSpy).toHaveBeenCalledWith({
      playerTags: ["#PYLQ0289", "#QGRJ2222"],
      cocService: expect.anything(),
      includeNonTrackedCwlRefresh: true,
    });
    expect(bumpSpy).toHaveBeenCalledWith("222222222222222222");
    expect(cwlRefreshSpy.mock.invocationCallOrder[0]).toBeLessThan(
      refreshSpy.mock.invocationCallOrder[0],
    );
    const refreshingPayload = interaction.update.mock.calls[0]?.[0] as any;
    expect(refreshingPayload.components[1].components.map((b: any) => b.toJSON().label)).toEqual([
      "Refreshing",
    ]);
    expect(
      refreshingPayload.components[1].components.map((b: any) => b.toJSON().disabled),
    ).toEqual([true]);
    expect(
      refreshingPayload.components[1].components.map((b: any) => b.toJSON().emoji?.name),
    ).toEqual([String.fromCodePoint(0x23f3)]);
    expect(interaction.editReply).toHaveBeenCalledTimes(1);
    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    expect(payload.embeds[0].toJSON().title).toBe("Todo - GAMES");
    expect(payload.components[1].components.map((b: any) => b.toJSON().label)).toEqual([
      undefined,
    ]);
    expect(payload.components[1].components.map((b: any) => b.toJSON().emoji?.name)).toEqual([
      String.fromCodePoint(0x1f504),
    ]);
    expect(todoLastViewedTypeService.setLastViewedType).toHaveBeenCalledWith({
      discordUserId: "111111111111111111",
      type: "GAMES",
    });
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it.each([["WAR", "2026-03-20T12:00:00Z", false], ["WAR", "2026-03-05T12:00:00Z", true], ["CWL", "2026-03-20T12:00:00Z", true]] as const)(
    "refreshing %s at %s reads CWL: %s", async (type, now, readsCwl) => {
      vi.setSystemTime(new Date(now));
      const cwlRefreshSpy = vi.spyOn(cwlStateService, "refreshTrackedCwlStateForPlayerTags").mockResolvedValue({} as never);
      const refreshSpy = vi.spyOn(todoSnapshotService, "refreshSnapshotsForPlayerTags").mockResolvedValue({ playerCount: 2, updatedCount: 2 });
      const interaction = makeTodoButtonInteraction({
        customId: buildTodoRefreshButtonCustomId({
          guildScopeId: "123456789012345678", requesterUserId: "111111111111111111", targetUserId: "111111111111111111", type,
        }),
        userId: "111111111111111111",
        guildId: "123456789012345678",
      });
      await handleTodoRefreshButtonInteraction(interaction as any, makeCocServiceSpy() as any);
      expect(cwlRefreshSpy).toHaveBeenCalledTimes(readsCwl ? 1 : 0);
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(refreshSpy.mock.calls[0]?.[0].includeNonTrackedCwlRefresh).toBe(readsCwl ? true : undefined);
    });

  it("does not refresh player snapshots when targeted CWL persistence partially fails", async () => {
    const cwlRefreshSpy = vi
      .spyOn(cwlStateService, "refreshTrackedCwlStateForPlayerTags")
      .mockRejectedValue(
        new CwlTrackedStateRefreshPartialError({
          season: "2026-03",
          trackedClanCount: 1,
          refreshedClanCount: 0,
          failedClanCount: 1,
          failedClanTagSample: ["#2QG2C08UP"],
          currentRoundCount: 0,
          currentMemberCount: 0,
          historyRoundCount: 0,
          historyMemberCount: 0,
        }),
      );
    const refreshSpy = vi.spyOn(todoSnapshotService, "refreshSnapshotsForPlayerTags");
    const bumpSpy = vi.spyOn(TodoServiceModule, "bumpTodoRenderCacheGenerationForUser");
    const interaction = makeTodoButtonInteraction({
      customId: buildTodoRefreshButtonCustomId({
        guildScopeId: "123456789012345678",
        requesterUserId: "111111111111111111",
        targetUserId: "222222222222222222",
        type: "CWL",
      }),
      userId: "111111111111111111",
      guildId: "123456789012345678",
    });

    await handleTodoRefreshButtonInteraction(interaction as any, makeCocServiceSpy() as any);

    expect(cwlRefreshSpy).toHaveBeenCalledTimes(1);
    expect(refreshSpy).not.toHaveBeenCalled();
    expect(bumpSpy).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ ephemeral: true }),
    );
  });

  it("refreshes WAR rows from live current-war fallback and rerenders active lineup players", async () => {
    duringCwl();
    const cwlRefreshSpy = vi
      .spyOn(cwlStateService, "refreshTrackedCwlStateForPlayerTags")
      .mockResolvedValue({
        season: "2026-03",
        trackedClanCount: 0,
        refreshedClanCount: 0,
        currentRoundCount: 0,
        currentMemberCount: 0,
        historyRoundCount: 0,
        historyMemberCount: 0,
      });
    const cwlMappingRefreshSpy = vi
      .spyOn(cwlStateService, "refreshSeasonalCwlClanMappingsForPlayerTags")
      .mockResolvedValue({
        season: "2026-03",
        playerCount: 0,
        existingMappingCount: 0,
        persistedEvidenceCount: 0,
        liveEvidenceCount: 0,
        learnedClanCount: 0,
        failedClanCount: 0,
      });
    const _refreshedAt = new Date("2026-03-26T01:00:00.000Z");
    let snapshotRows = [
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        clanTag: "#OLDCLAN",
        clanName: "Old Clan",
        warActive: false,
        warAttacksUsed: 0,
        warAttacksMax: 2,
        warPhase: null,
        lastUpdatedAt: new Date("2026-03-25T10:00:00.000Z"),
        updatedAt: new Date("2026-03-25T10:00:00.000Z"),
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        clanTag: "#OLDCLAN",
        clanName: "Old Clan",
        warActive: false,
        warAttacksUsed: 0,
        warAttacksMax: 2,
        warPhase: null,
        lastUpdatedAt: new Date("2026-03-25T10:00:00.000Z"),
        updatedAt: new Date("2026-03-25T10:00:00.000Z"),
      }),
    ];
    const liveWar = {
      state: "inWar",
      attacksPerMember: 2,
      startTime: "20260325T120000.000Z",
      endTime: "20260326T120000.000Z",
      clan: {
        tag: "#2QVGPQP0U",
        name: "Clan Two",
        members: [
          {
            tag: "#PYLQ0289",
            name: "Live Alpha",
            townhallLevel: 16,
            mapPosition: 3,
            attacks: [{ order: 1 }],
          },
        ],
      },
      opponent: {
        tag: "#OPP",
        name: "Opponent",
        members: [],
      },
    };

    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", createdAt: new Date("2026-03-02T00:00:00.000Z") },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockImplementation(async () => ({
      _count: { _all: snapshotRows.length },
      _max: {
        lastUpdatedAt: snapshotRows.reduce(
          (max, row) => (row.lastUpdatedAt && row.lastUpdatedAt > max ? row.lastUpdatedAt : max),
          snapshotRows[0].lastUpdatedAt,
        ),
        updatedAt: snapshotRows.reduce(
          (max, row) => (row.updatedAt && row.updatedAt > max ? row.updatedAt : max),
          snapshotRows[0].updatedAt,
        ),
      },
    }));
    prismaMock.todoPlayerSnapshot.findMany.mockImplementation(async () =>
      snapshotRows.map((row) => ({ ...row })),
    );
    txMock.todoPlayerSnapshot.upsert.mockImplementation(async (args: any) => {
      const playerTag = String(args?.where?.playerTag ?? "");
      const nextRow = {
        ...(snapshotRows.find((row) => row.playerTag === playerTag) ?? {}),
        ...(args?.create ?? {}),
        ...(args?.update ?? {}),
      };
      const index = snapshotRows.findIndex((row) => row.playerTag === playerTag);
      if (index >= 0) {
        snapshotRows[index] = nextRow;
      } else {
        snapshotRows.push(nextRow);
      }
      return nextRow;
    });
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        playerTag: "#PYLQ0289",
        clanTag: "#2QVGPQP0U",
        playerName: "Linked Alpha",
        sourceSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        playerTag: "#QGRJ2222",
        clanTag: "#2QVGPQP0U",
        playerName: "Linked Bravo",
        sourceSyncedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaWarMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterCurrent.findMany.mockResolvedValue([
      { clanTag: "#2QVGPQP0U" },
    ]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#2QVGPQP0U",
        warId: 1002,
        startTime: new Date("2026-03-25T12:00:00.000Z"),
        endTime: new Date("2026-03-26T12:00:00.000Z"),
        state: "inWar",
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#2QVGPQP0U", name: "Clan Two", clanBadge: ":ak:" },
    ]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([]);
    prismaMock.warAttacks.findMany.mockResolvedValue([]);
    prismaMock.warAttacks.groupBy.mockResolvedValue([]);
    prismaMock.botSetting.findMany.mockResolvedValue([]);
    const refreshSpy = vi.spyOn(todoSnapshotService, "refreshSnapshotsForPlayerTags");

    const interaction = makeTodoButtonInteraction({
      customId: buildTodoRefreshButtonCustomId({
        guildScopeId: "123456789012345678",
        requesterUserId: "111111111111111111",
        targetUserId: "111111111111111111",
        type: "WAR",
      }),
      userId: "111111111111111111",
      guildId: "123456789012345678",
    });

    const cocService = makeCocServiceSpy();
    cocService.getPlayerRaw = vi.fn().mockImplementation(async (playerTag: string) => ({
      tag: playerTag,
      clan: { tag: "#2QVGPQP0U", name: "Clan Two" },
      townHallLevel: playerTag === "#PYLQ0289" ? 16 : 15,
    }));
    cocService.getCurrentWar = vi.fn().mockResolvedValue(liveWar);
    cocService.getClanWarLeagueGroup = vi.fn().mockResolvedValue(null);
    cocService.getClanWarLeagueWar = vi.fn().mockResolvedValue(null);

    await handleTodoRefreshButtonInteraction(interaction as any, cocService as any);

    expect(cwlRefreshSpy).toHaveBeenCalledWith({
      cocService: cocService as any,
      playerTags: ["#PYLQ0289", "#QGRJ2222"],
    });
    expect(cwlMappingRefreshSpy).toHaveBeenCalled();
    expect(refreshSpy).toHaveBeenCalledWith({
      playerTags: ["#PYLQ0289", "#QGRJ2222"],
      cocService: cocService as any,
      includeNonTrackedCwlRefresh: true,
    });
    expect(cocService.getCurrentWar).toHaveBeenCalledTimes(1);
    expect(cocService.getCurrentWar).toHaveBeenCalledWith("#2QVGPQP0U");
    expect(txMock.todoPlayerSnapshot.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { playerTag: "#PYLQ0289" },
        update: expect.objectContaining({
          clanTag: "#2QVGPQP0U",
          clanName: "Clan Two",
          playerName: "Live Alpha",
          warActive: true,
          warAttacksUsed: 1,
          warAttacksMax: 2,
          warPhase: "battle day",
          warEndsAt: new Date("2026-03-26T12:00:00.000Z"),
        }),
      }),
    );

    expect(interaction.editReply).toHaveBeenCalledTimes(1);
    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    const description = String(payload.embeds[0].toJSON().description ?? "");
    expect(description).toContain("war status: 1 / 2 attacks completed");
    expect(description).toContain("Live Alpha");
    expect(description).toContain("`1 / 2`");
    expect(description).toContain("**In active war clan, not in lineup**");
    expect(description).not.toContain("No linked accounts are in an active war lineup.");
    expect(description).not.toContain("No war active");
    expect(description).toContain(":hourglass: war data updated <t:");
    expect(todoLastViewedTypeService.setLastViewedType).toHaveBeenCalledWith({
      discordUserId: "111111111111111111",
      type: "WAR",
    });
  });

  it("refreshes RAID snapshot freshness metadata coherently after a manual refresh", async () => {
    const refreshedAt = new Date("2026-03-26T01:00:00.000Z");
    const snapshotRows = [
      makeSnapshotRow({
        playerTag: "#PYLQ0289",
        playerName: "Alpha",
        raidActive: true,
        raidAttacksUsed: 3,
        updatedAt: new Date("2026-03-25T10:00:00.000Z"),
        lastUpdatedAt: new Date("2026-03-25T10:00:00.000Z"),
      }),
      makeSnapshotRow({
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        raidActive: true,
        raidAttacksUsed: 0,
        updatedAt: new Date("2026-03-25T10:00:00.000Z"),
        lastUpdatedAt: new Date("2026-03-25T10:00:00.000Z"),
      }),
    ];

    vi.spyOn(cwlStateService, "refreshTrackedCwlStateForPlayerTags").mockResolvedValue({
      season: "2026-03",
      trackedClanCount: 0,
      refreshedClanCount: 0,
      currentRoundCount: 0,
      currentMemberCount: 0,
      historyRoundCount: 0,
      historyMemberCount: 0,
    });
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([
      { clanTag: "#PQL0289" },
    ]);
    prismaMock.todoPlayerSnapshot.aggregate.mockImplementation(async () => ({
      _count: { _all: snapshotRows.length },
      _max: {
        updatedAt: snapshotRows.reduce(
          (max, row) => (row.updatedAt > max ? row.updatedAt : max),
          snapshotRows[0].updatedAt,
        ),
      },
    }));
    prismaMock.todoPlayerSnapshot.findMany.mockImplementation(async () => snapshotRows);

    vi.spyOn(todoSnapshotService, "refreshSnapshotsForPlayerTags").mockImplementation(
      async () => {
        for (const row of snapshotRows) {
          row.updatedAt = refreshedAt;
          row.lastUpdatedAt = refreshedAt;
        }
        return { playerCount: snapshotRows.length, updatedCount: snapshotRows.length };
      },
    );

    const interaction = makeTodoButtonInteraction({
      customId: buildTodoRefreshButtonCustomId({
        guildScopeId: "123456789012345678",
        requesterUserId: "111111111111111111",
        targetUserId: "111111111111111111",
        type: "RAIDS",
      }),
      userId: "111111111111111111",
      guildId: "123456789012345678",
    });

    await handleTodoRefreshButtonInteraction(interaction as any, makeCocServiceSpy() as any);

    expect(interaction.editReply).toHaveBeenCalledTimes(1);
    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    const description = String(payload.embeds[0].toJSON().description ?? "");
    expect(description).toContain(":hourglass: last updated <t:");
    expect(description).toContain(
      `<t:${Math.floor(refreshedAt.getTime() / 1000)}:R>`,
    );
    expect(description).not.toContain("No raids active");
    expect(description).toContain(":yellow_circle: Alpha - 3 / 6");
  });

  it("uses no-linked-tags behavior when the target user has no links", async () => {
    const refreshSpy = vi
      .spyOn(todoSnapshotService, "refreshSnapshotsForPlayerTags")
      .mockResolvedValue({ playerCount: 0, updatedCount: 0 });
    prismaMock.playerLink.findMany.mockResolvedValue([]);
    const interaction = makeTodoButtonInteraction({
      customId: buildTodoRefreshButtonCustomId({
        guildScopeId: "123456789012345678",
        requesterUserId: "111111111111111111",
        targetUserId: "222222222222222222",
        type: "WAR",
      }),
      userId: "111111111111111111",
      guildId: "123456789012345678",
    });

    await handleTodoRefreshButtonInteraction(interaction as any, makeCocServiceSpy() as any);

    expect(refreshSpy).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith({
      content:
        "no_linked_tags: no linked player tags found for your Discord account. Use `/link create player-tag:<tag>` first.",
      embeds: [],
      components: [],
    });
  });

  it("returns a specific ephemeral error when targeted refresh fails", async () => {
    vi.spyOn(todoSnapshotService, "refreshSnapshotsForPlayerTags").mockRejectedValue(
      new Error("refresh failed"),
    );
    const interaction = makeTodoButtonInteraction({
      customId: buildTodoRefreshButtonCustomId({
        guildScopeId: "123456789012345678",
        requesterUserId: "111111111111111111",
        targetUserId: "222222222222222222",
        type: "RAIDS",
      }),
      userId: "111111111111111111",
      guildId: "123456789012345678",
    });

    await handleTodoRefreshButtonInteraction(interaction as any, makeCocServiceSpy() as any);

    expect(interaction.followUp).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Failed to refresh todo data. Please try again.",
    });
    expect(interaction.editReply).toHaveBeenCalledTimes(1);
    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    expect(payload.embeds[0].toJSON().title).toBe("Todo - RAIDS");
    expect(payload.components[1].components[0].toJSON().disabled).toBeUndefined();
    expect(payload.components[1].components[0].toJSON().emoji?.name).toBe("🔄");
  });

  it("rejects refresh clicks from non-requesting users", async () => {
    const interaction = makeTodoButtonInteraction({
      customId: buildTodoRefreshButtonCustomId({
        guildScopeId: "123456789012345678",
        requesterUserId: "111111111111111111",
        targetUserId: "222222222222222222",
        type: "WAR",
      }),
      userId: "333333333333333333",
      guildId: "123456789012345678",
    });

    await handleTodoRefreshButtonInteraction(interaction as any, makeCocServiceSpy() as any);

    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    expect(interaction.deferUpdate).not.toHaveBeenCalled();
  });

  describe("/account raid weekend status", () => {
    const TAG = "#PYLQ0289";
    const start = Date.parse("2026-03-27T07:00:00.000Z");
    const end = Date.parse("2026-03-30T07:00:00.000Z");

    beforeEach(() => {
      prismaMock.playerLink.findMany.mockResolvedValue([{ playerTag: TAG, createdAt: new Date("2026-03-01T00:00:00.000Z") }]);
    });

    async function raidsAt(nowMs: number, row: Partial<Parameters<typeof makeSnapshotRow>[0]>) {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(nowMs));
      prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([
        makeSnapshotRow({ playerTag: TAG, playerName: "Alpha", ...row }),
      ]);
      const status = await TodoServiceModule.buildTodoAccountStatus({ discordUserId: "111111111111111111", playerTag: TAG, nowMs });
      return status?.raids;
    }

    it("runs from Friday 07:00 UTC up to, not including, Monday 07:00 UTC", async () => {
      expect(await raidsAt(start - 1, {})).toBeNull();
      expect(await raidsAt(start, {})).toMatchObject({ endsAt: new Date(end) });
      expect(await raidsAt(end - 1, {})).toMatchObject({ endsAt: new Date(end) });
      expect(await raidsAt(end, {})).toBeNull();
    });

    it("stays on for an account with no stored attack, without claiming zero", async () => {
      const now = start + 60 * 60 * 1000;
      expect(await raidsAt(now, { raidActive: false, raidSourceUpdatedAt: new Date(start + 1000) })).toMatchObject({ used: null, max: 6 });
      expect(await raidsAt(now, { raidActive: false, raidSourceUpdatedAt: new Date(start - 1000) })).toMatchObject({ used: null });
    });

    it("shows this weekend's progress and ignores last weekend's", async () => {
      const now = start + 60 * 60 * 1000;
      const attacked = { raidActive: true, raidAttacksUsed: 4, raidClanTag: "#PQL0289", raidClanName: "Clan One" };
      expect(await raidsAt(now, { ...attacked, raidEndsAt: new Date(end), raidSourceUpdatedAt: new Date(now) }))
        .toMatchObject({ used: 4, max: 6, clanTag: "#PQL0289" });
      expect(await raidsAt(now, {
        ...attacked, raidEndsAt: new Date(end - 7 * 24 * 60 * 60 * 1000), raidSourceUpdatedAt: new Date(start - 1000),
      })).toMatchObject({ used: null, clanTag: null });
    });
  });
});
