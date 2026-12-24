import { PointsEstimateResolverService } from "../src/services/PointsEstimateResolverService";
import { deriveFwaProjectedOutcomeFromPreparedSync } from "../src/services/MatchTypeResolutionService";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  trackedClan: {
    findMany: vi.fn(),
  },
  currentWar: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    createMany: vi.fn(),
    upsert: vi.fn(),
  },
  clanPointsSync: {
    findMany: vi.fn(),
  },
  syncCycle: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
  },
  scheduledSyncPost: {
    findMany: vi.fn(),
  },
  trackedMessage: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

const carryoverMock = vi.hoisted(() => ({
  resolve: vi.fn(),
}));

vi.mock("../src/services/fwa/FwaBasesCarryoverService", async () => {
  const actual = await vi.importActual<typeof import("../src/services/fwa/FwaBasesCarryoverService")>(
    "../src/services/fwa/FwaBasesCarryoverService",
  );
  return { ...actual, resolveFwaBasesCheckDecision: carryoverMock.resolve };
});

vi.mock("../src/services/CoCService", () => ({
  CoCService: vi.fn().mockImplementation(() => ({})),
}));

const warMailLifecycleMock = vi.hoisted(() => ({
  resolveStatusForCurrentWar: vi.fn().mockResolvedValue({
    status: "not_posted",
    mailStatusEmoji: "\u{1F4ED}",
    debug: null,
  }),
}));

vi.mock("../src/services/WarMailLifecycleService", () => ({
  WarMailLifecycleService: class {
    resolveStatusForCurrentWar(...args: unknown[]) {
      return warMailLifecycleMock.resolveStatusForCurrentWar(...args);
    }
  },
}));

import {
  buildFwaMatchChecklistRowContextKey,
  trackedMessageService,
  type FwaMatchChecklistBasesCompletionTransition,
} from "../src/services/TrackedMessageService";
import { buildFwaMatchBasesMessageContent } from "../src/services/FwaMatchChecklistService";
import {
  buildFwaMatchChecklistRenderStateForGuild,
  resolveFwaChecklistSyncNumberByMessageId,
} from "../src/services/FwaMatchChecklistStateService";
import {
  handleFwaMatchChecklistRefreshButton,
  publishFwaMatchChecklistMessageToChannel,
} from "../src/services/FwaMatchChecklistService";
import { WarMailLifecycleService } from "../src/services/WarMailLifecycleService";
import { shouldApplyFwaMatchChecklistBadgeReaction } from "../src/services/TrackedMessageService";

const july15BasesCompletionTransition: FwaMatchChecklistBasesCompletionTransition = {
  persisted: true,
  messageId: "bases-completion-july-15",
  transition: "COMMITTED",
  committedByUserId: null,
};

function makeBaseSwapTrackedMessageRow(params: {
  messageId: string;
  createdAtIso: string;
  syncMessageId?: string | null;
  status?: "ACTIVE" | "COMPLETED";
  entries: Array<{
    position: number;
    playerTag: string;
    playerName: string;
    discordUserId: string | null;
    townhallLevel: number | null;
    section: "war_bases" | "base_errors" | "fwa_bases";
    acknowledged: boolean;
  }>;
}) {
  return {
    id: `${params.messageId}-tracked`,
    guildId: "guild-1",
    channelId: "channel-1",
    messageId: params.messageId,
    referenceId: "fwa-base-swap:split-1",
    clanTag: "#PYPY",
    createdAt: new Date(params.createdAtIso),
    expiresAt: new Date("2026-06-13T19:00:00.000Z"),
    status: params.status ?? "ACTIVE",
    metadata: {
      clanKind: "FWA",
      clanName: "Alpha",
      createdByUserId: "user-1",
      createdAtIso: params.createdAtIso,
      syncMessageId: params.syncMessageId ?? undefined,
      clanRoleId: null,
      swapReminder: false,
      renderVariant: "single",
      phaseTimingLine: null,
      alertEmoji: null,
      fwaAlertEmoji: null,
      layoutBulletEmoji: null,
      entries: params.entries,
      layoutLinks: [],
    },
  } as any;
}

function makeCurrentWarRow(params: {
  clanTag: string;
  warId: number;
  startTimeIso: string;
  prepStartTimeIso?: string | null;
  endTimeIso?: string | null;
  opponentTag: string;
  state?: string | null;
  matchType?: string | null;
  inferredMatchType?: boolean | null;
  outcome?: string | null;
  fwaPoints?: number | null;
  opponentFwaPoints?: number | null;
}) {
  return {
    clanTag: params.clanTag,
    warId: params.warId,
    prepStartTime: params.prepStartTimeIso ? new Date(params.prepStartTimeIso) : null,
    startTime: new Date(params.startTimeIso),
    endTime: params.endTimeIso ? new Date(params.endTimeIso) : null,
    opponentTag: params.opponentTag,
    matchType: params.matchType ?? "FWA",
    inferredMatchType: params.inferredMatchType ?? null,
    outcome: params.outcome ?? null,
    fwaPoints: params.fwaPoints ?? null,
    opponentFwaPoints: params.opponentFwaPoints ?? null,
    state: params.state ?? "preparation",
  } as any;
}

function toClashApiTime(input: string): string {
  const date = new Date(input);
  const pad = (value: number, size: number) => String(value).padStart(size, "0");
  return [
    pad(date.getUTCFullYear(), 4),
    pad(date.getUTCMonth() + 1, 2),
    pad(date.getUTCDate(), 2),
    "T",
    pad(date.getUTCHours(), 2),
    pad(date.getUTCMinutes(), 2),
    pad(date.getUTCSeconds(), 2),
    ".000Z",
  ].join("");
}

function makeLiveWarSnapshot(params: {
  startTimeIso: string;
  opponentTag: string;
  state?: string | null;
  opponentName?: string | null;
  warId?: number | string | null;
}) {
  return {
    startTime: toClashApiTime(params.startTimeIso),
    warId: params.warId ?? undefined,
    opponent: {
      tag: params.opponentTag,
      name: params.opponentName ?? "Opponent",
    },
    state: params.state ?? "preparation",
  } as any;
}

function makePersistedSyncRow(params: {
  startTimeIso: string;
  opponentTag?: string;
  warId?: number | string | null;
  outcome?: string | null;
  lastKnownOutcome?: string | null;
  clanPoints?: number | null;
  opponentPoints?: number | null;
  syncNum?: number | null;
  lastKnownMatchType?: string | null;
  confirmedByClanMail?: boolean;
}) {
  return {
    clanTag: "#PYPY",
    warId: params.warId === undefined ? "1001" : String(params.warId ?? ""),
    warStartTime: new Date(params.startTimeIso),
    opponentTag: params.opponentTag ?? "#OPP1",
    isFwa: true,
    lastKnownMatchType: params.lastKnownMatchType ?? "FWA",
    confirmedByClanMail: params.confirmedByClanMail ?? false,
    outcome: params.outcome ?? null,
    lastKnownOutcome: params.lastKnownOutcome ?? null,
    syncNum: params.syncNum ?? null,
    clanPoints: params.clanPoints ?? null,
    opponentPoints: params.opponentPoints ?? null,
    needsValidation: false,
  } as any;
}

function configureSingleClanChecklistScenario(params: {
  currentWar: unknown;
  liveWar: unknown;
  persistedSyncRows?: unknown[];
}) {
  prismaMock.trackedClan.findMany.mockResolvedValue([
    { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
  ]);
  prismaMock.currentWar.findMany.mockResolvedValue([params.currentWar]);
  prismaMock.clanPointsSync.findMany.mockResolvedValue(params.persistedSyncRows ?? []);
  vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValue(null);
  vi.mocked(trackedMessageService.resolveLatestRelevantSyncPostForClanWar).mockResolvedValue(
    null as any,
  );
  vi.mocked(trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan).mockResolvedValue(
    null as any,
  );
  vi.mocked(trackedMessageService.findLatestFwaMatchChecklistBasesCompletionForClan).mockResolvedValue(
    null as any,
  );
  return { cocService: { getCurrentWar: vi.fn().mockResolvedValue(params.liveWar) } as any };
}

function makePreviousMailChecklistRow(params: {
  clanTag: string;
  warId: number;
  startTimeIso: string;
  opponentTag: string;
  badgeEmojiId?: string;
}) {
  return {
    clanTag: params.clanTag,
    compactCopyLine: `📭 | 🟢 | ${params.clanTag} vs \`Opponent\` (${params.opponentTag}) ⚠️`,
    badgeEmojiId: params.badgeEmojiId ?? "111",
    badgeEmojiName: "rr",
    badgeEmojiInline: `<:rr:${params.badgeEmojiId ?? "111"}>`,
    matchType: "FWA",
    matchStateInferred: true,
    outcome: "UNKNOWN",
    contextKey: buildFwaMatchChecklistRowContextKey({
      clanTag: params.clanTag,
      warId: params.warId,
      opponentTag: params.opponentTag,
    }),
    warId: params.warId,
    opponentTag: params.opponentTag,
    warStartTimeIso: params.startTimeIso,
  } as any;
}

function configureActiveChecklistChronology() {
  prismaMock.syncCycle.findMany.mockResolvedValue([
    {
      guildId: "guild-1",
      syncNumber: 101,
      syncTime: new Date("2026-05-11T18:00:00.000Z"),
      resolutionSource: "ACTIVE_WAR_CONFIRMED",
    },
  ] as any);
  prismaMock.scheduledSyncPost.findMany.mockResolvedValue([
    {
      id: "sync-102",
      syncTime: new Date("2026-05-12T18:00:00.000Z"),
      status: "POSTED",
    },
  ]);
}

function makeSafeChecklistProjectionResolver() {
  return {
    resolveMatchup: vi.fn().mockResolvedValue({
      clan: {
        balance: 101,
        source: "validated_same_war",
        provenance: null,
        baseline: null,
        isEstimate: false,
        isValidatedCurrentMatchupEvidence: true,
        coverage: "complete_reconstruction",
        projectionSafe: true,
        syncNumber: 102,
        syncNumberSource: "caller_context",
        appliedWarIds: [],
        reason: "validated_same_war_points_sync",
      },
      opponent: {
        balance: 99,
        source: "validated_same_war",
        provenance: null,
        baseline: null,
        isEstimate: false,
        isValidatedCurrentMatchupEvidence: true,
        coverage: "complete_reconstruction",
        projectionSafe: true,
        syncNumber: 102,
        syncNumberSource: "caller_context",
        appliedWarIds: [],
        reason: "validated_same_war_points_sync",
      },
    }),
  };
}

function makeJuly15TrackedClansForPublicationSnapshot() {
  return [
    { tag: "#2YUYLJCGV", clanBadge: "<:Logo_RisingDawn:1363320268755435772>", name: "RISING DAWN", shortName: "RD" },
    { tag: "#LQQ99UV8", clanBadge: "<:Logo_ZeroGravity:1363320272035385524>", name: "ZERO GRAVITY", shortName: "ZG" },
    { tag: "#R80L8VYG", clanBadge: "<:Logo_DarkEmpire:1363320285595435148>", name: "DARK EMPIRE\u2122!", shortName: "DE" },
    { tag: "#82YLR9Q2", clanBadge: "<:Logo_SteelEmpire:1463680051261341799>", name: "Steel Empire 2", shortName: "SE" },
    { tag: "#29PCQGUV0", clanBadge: "<:Logo_TheWiseCowboys:1367885051622195230>", name: "TheWiseCowboys", shortName: "TWC" },
    { tag: "#2RYGLU2UY", clanBadge: "<:Logo_RockyRoad:1463679964334526495>", name: "Rocky Road", shortName: "RR" },
    { tag: "#2RVV0L0VP", clanBadge: "<:Logo_Akatsuki:1464436468578517125>", name: '" \uFF21\uFF2B\uFF21\uFF34\uFF33\uFF35\uFF2B\uFF29 "', shortName: "AK" },
    { tag: "#C0CU2Q82", clanBadge: "<:Logo_StrawHats:1496617661264695296>", name: "StrawHats", shortName: "SH" },
    { tag: "#2QVGPQP0U", clanBadge: "<:Logo_EternalBlaze:1496617820115435702>", name: "Eternal Blaze", shortName: "EB" },
  ] as const;
}

function makeJuly15CurrentWarsForPublicationSnapshot() {
  return [
    {
      clanTag: "#2YUYLJCGV",
      warId: null,
      prepStartTime: null,
      startTime: null,
      endTime: null,
      opponentTag: null,
      opponentName: null,
      matchType: null,
      inferredMatchType: null,
      outcome: null,
      state: "notInWar",
    },
    {
      clanTag: "#LQQ99UV8",
      warId: null,
      prepStartTime: null,
      startTime: null,
      endTime: null,
      opponentTag: null,
      opponentName: null,
      matchType: null,
      inferredMatchType: null,
      outcome: null,
      state: "notInWar",
    },
    {
      clanTag: "#R80L8VYG",
      warId: null,
      prepStartTime: null,
      startTime: null,
      endTime: null,
      opponentTag: null,
      opponentName: null,
      matchType: null,
      inferredMatchType: null,
      outcome: null,
      state: "notInWar",
    },
    {
      clanTag: "#82YLR9Q2",
      warId: 1000627,
      prepStartTime: null,
      startTime: new Date("2026-07-16T20:08:41.000Z"),
      endTime: new Date("2026-07-17T20:08:41.000Z"),
      opponentTag: "#2PV0CC98V",
      opponentName: "T\u00E9am Pok\u00E9mon",
      matchType: "FWA",
      inferredMatchType: null,
      outcome: "WIN",
      state: "preparation",
      pendingEventType: "war_started",
      pendingEventTargetState: "preparation",
    },
    {
      clanTag: "#29PCQGUV0",
      warId: null,
      prepStartTime: null,
      startTime: null,
      endTime: null,
      opponentTag: null,
      opponentName: null,
      matchType: null,
      inferredMatchType: null,
      outcome: null,
      state: "notInWar",
    },
    {
      clanTag: "#2RYGLU2UY",
      warId: null,
      prepStartTime: null,
      startTime: new Date("2026-07-16T20:00:41.000Z"),
      endTime: new Date("2026-07-17T20:00:41.000Z"),
      opponentTag: "#2J02UUJ8U",
      opponentName: "RISE FWA",
      matchType: "FWA",
      inferredMatchType: null,
      outcome: "LOSE",
      state: "preparation",
    },
    {
      clanTag: "#2RVV0L0VP",
      warId: 1000626,
      prepStartTime: null,
      startTime: new Date("2026-07-16T20:06:51.000Z"),
      endTime: new Date("2026-07-17T20:06:51.000Z"),
      opponentTag: "#2C90QQ0Q9",
      opponentName: "REQ N LEAVE",
      matchType: "FWA",
      inferredMatchType: null,
      outcome: "WIN",
      state: "preparation",
      pendingEventType: "war_started",
      pendingEventTargetState: "preparation",
    },
    {
      clanTag: "#C0CU2Q82",
      warId: null,
      prepStartTime: null,
      startTime: null,
      endTime: null,
      opponentTag: null,
      opponentName: null,
      matchType: null,
      inferredMatchType: null,
      outcome: null,
      state: "notInWar",
    },
    {
      clanTag: "#2QVGPQP0U",
      warId: null,
      prepStartTime: null,
      startTime: null,
      endTime: null,
      opponentTag: null,
      opponentName: null,
      matchType: null,
      inferredMatchType: null,
      outcome: null,
      state: "notInWar",
    },
  ] as const;
}

function makeJuly15LatestRetainedRefreshedBasesRows() {
  return [
    {
      warId: null,
      clanTag: "#2YUYLJCGV",
      matchType: "FWA",
      contextKey: null,
      basesStatus: "all_good",
      detailLines: null,
      opponentTag: "2RU0J9QQJ",
      badgeEmojiId: "1363320268755435772",
      badgeEmojiName: "Logo_RisingDawn",
      compactCopyLine: "RD | \u{1f7e2} | \u2705 Bases checked and all good",
      warStartTimeIso: "2026-07-16T20:03:41.000Z",
      badgeEmojiInline: "<:Logo_RisingDawn:1363320268755435772>",
    },
    {
      warId: null,
      clanTag: "#LQQ99UV8",
      matchType: "FWA",
      contextKey: null,
      basesStatus: "not_checked",
      detailLines: null,
      opponentTag: "R80L8VYG",
      badgeEmojiId: "1363320272035385524",
      badgeEmojiName: "Logo_ZeroGravity",
      compactCopyLine: "ZG | \u{1f534} | \u274c Bases not checked",
      warStartTimeIso: "2026-07-16T20:00:41.000Z",
      badgeEmojiInline: "<:Logo_ZeroGravity:1363320272035385524>",
    },
    {
      warId: null,
      clanTag: "#R80L8VYG",
      matchType: "FWA",
      contextKey: null,
      basesStatus: "not_checked",
      detailLines: null,
      opponentTag: "LQQ99UV8",
      badgeEmojiId: "1363320285595435148",
      badgeEmojiName: "Logo_DarkEmpire",
      compactCopyLine: "DE | \u{1f7e2} | \u274c Bases not checked",
      warStartTimeIso: "2026-07-16T20:00:41.000Z",
      badgeEmojiInline: "<:Logo_DarkEmpire:1363320285595435148>",
    },
    {
      warId: 1000627,
      clanTag: "#82YLR9Q2",
      matchType: "FWA",
      contextKey: "clan=#82YLR9Q2|war=1000627|opponent=#2PV0CC98V",
      basesStatus: "not_checked",
      detailLines: null,
      opponentTag: "2PV0CC98V",
      badgeEmojiId: "1463680051261341799",
      badgeEmojiName: "Logo_SteelEmpire",
      compactCopyLine: "SE | \u{1f7e2} | \u274c Bases not checked",
      warStartTimeIso: "2026-07-16T20:08:41.000Z",
      badgeEmojiInline: "<:Logo_SteelEmpire:1463680051261341799>",
    },
    {
      warId: null,
      clanTag: "#29PCQGUV0",
      matchType: "FWA",
      contextKey: null,
      basesStatus: "not_checked",
      detailLines: null,
      opponentTag: "2JQ2JJGGG",
      badgeEmojiId: "1367885051622195230",
      badgeEmojiName: "Logo_TheWiseCowboys",
      compactCopyLine: "TWC | \u{1f534} | \u274c Bases not checked",
      warStartTimeIso: "2026-07-16T20:00:51.000Z",
      badgeEmojiInline: "<:Logo_TheWiseCowboys:1367885051622195230>",
    },
    {
      warId: null,
      clanTag: "#2RYGLU2UY",
      matchType: "FWA",
      contextKey: null,
      basesStatus: "not_checked",
      detailLines: null,
      opponentTag: "2J02UUJ8U",
      badgeEmojiId: "1463679964334526495",
      badgeEmojiName: "Logo_RockyRoad",
      compactCopyLine: "RR | \u{1f534} | \u274c Bases not checked",
      warStartTimeIso: "2026-07-16T20:00:41.000Z",
      badgeEmojiInline: "<:Logo_RockyRoad:1463679964334526495>",
    },
    {
      warId: 1000626,
      clanTag: "#2RVV0L0VP",
      matchType: "FWA",
      contextKey: "clan=#2RVV0L0VP|war=1000626|opponent=#2C90QQ0Q9",
      basesStatus: "not_checked",
      detailLines: null,
      opponentTag: "#2C90QQ0Q9",
      badgeEmojiId: "1464436468578517125",
      badgeEmojiName: "Logo_Akatsuki",
      compactCopyLine: "AK | \u{1f7e2} | \u274c Bases not checked",
      warStartTimeIso: "2026-07-16T20:06:51.000Z",
      badgeEmojiInline: "<:Logo_Akatsuki:1464436468578517125>",
    },
    {
      warId: null,
      clanTag: "#C0CU2Q82",
      matchType: "FWA",
      contextKey: null,
      basesStatus: "all_good",
      detailLines: null,
      opponentTag: "99RULR9Q",
      badgeEmojiId: "1496617661264695296",
      badgeEmojiName: "Logo_StrawHats",
      compactCopyLine: "SH | \u{1f7e2} | \u2705 Bases checked and all good",
      warStartTimeIso: "2026-07-16T20:01:51.000Z",
      badgeEmojiInline: "<:Logo_StrawHats:1496617661264695296>",
    },
    {
      warId: null,
      clanTag: "#2QVGPQP0U",
      matchType: "FWA",
      contextKey: null,
      basesStatus: "all_good",
      detailLines: null,
      opponentTag: "9GP2YGQG",
      badgeEmojiId: "1496617820115435702",
      badgeEmojiName: "Logo_EternalBlaze",
      compactCopyLine: "EB | \u{1f7e2} | \u2705 Bases checked and all good",
      warStartTimeIso: "2026-07-16T20:00:51.000Z",
      badgeEmojiInline: "<:Logo_EternalBlaze:1496617820115435702>",
    },
  ] as const;
}

function makeJuly15IncidentGateBasesRows() {
  return [
    {
      clanTag: "#2YUYLJCGV",
      compactCopyLine: "RD | \u{1f4d0} | Skipped this sync \u{1f634}",
      badgeEmojiId: "1363320268755435772",
      badgeEmojiName: "Logo_RisingDawn",
      badgeEmojiInline: "<:Logo_RisingDawn:1363320268755435772>",
      basesStatus: "skipped",
      matchType: "UNKNOWN",
      warId: null,
      opponentTag: null,
      warStartTimeIso: null,
    },
    {
      clanTag: "#LQQ99UV8",
      compactCopyLine: "ZG | \u{1f4d0} | Skipped this sync \u{1f634}",
      badgeEmojiId: "1363320272035385524",
      badgeEmojiName: "Logo_ZeroGravity",
      badgeEmojiInline: "<:Logo_ZeroGravity:1363320272035385524>",
      basesStatus: "skipped",
      matchType: "UNKNOWN",
      warId: null,
      opponentTag: null,
      warStartTimeIso: null,
    },
    {
      clanTag: "#R80L8VYG",
      compactCopyLine: "DE | \u{1f4d0} | Skipped this sync \u{1f634}",
      badgeEmojiId: "1363320285595435148",
      badgeEmojiName: "Logo_DarkEmpire",
      badgeEmojiInline: "<:Logo_DarkEmpire:1363320285595435148>",
      basesStatus: "skipped",
      matchType: "UNKNOWN",
      warId: null,
      opponentTag: null,
      warStartTimeIso: null,
    },
    {
      clanTag: "#82YLR9Q2",
      compactCopyLine: "SE | \u{1f4d0} | \u274c Bases not checked",
      badgeEmojiId: "1463680051261341799",
      badgeEmojiName: "Logo_SteelEmpire",
      badgeEmojiInline: "<:Logo_SteelEmpire:1463680051261341799>",
      basesStatus: "not_checked",
      matchType: "FWA",
      warId: 1000627,
      opponentTag: "#2PV0CC98V",
      warStartTimeIso: "2026-07-16T20:08:41.000Z",
    },
    {
      clanTag: "#29PCQGUV0",
      compactCopyLine: "TWC | \u{1f4d0} | Skipped this sync \u{1f634}",
      badgeEmojiId: "1367885051622195230",
      badgeEmojiName: "Logo_TheWiseCowboys",
      badgeEmojiInline: "<:Logo_TheWiseCowboys:1367885051622195230>",
      basesStatus: "skipped",
      matchType: "UNKNOWN",
      warId: null,
      opponentTag: null,
      warStartTimeIso: null,
    },
    {
      clanTag: "#2RYGLU2UY",
      compactCopyLine: "RR | \u{1f534} | \u274c Bases not checked",
      badgeEmojiId: "1463679964334526495",
      badgeEmojiName: "Logo_RockyRoad",
      badgeEmojiInline: "<:Logo_RockyRoad:1463679964334526495>",
      basesStatus: "not_checked",
      matchType: "FWA",
      warId: null,
      opponentTag: "#2J02UUJ8U",
      warStartTimeIso: "2026-07-16T20:00:41.000Z",
    },
    {
      clanTag: "#2RVV0L0VP",
      compactCopyLine: "AK | \u{1f4d0} | \u274c Bases not checked",
      badgeEmojiId: "1464436468578517125",
      badgeEmojiName: "Logo_Akatsuki",
      badgeEmojiInline: "<:Logo_Akatsuki:1464436468578517125>",
      basesStatus: "not_checked",
      matchType: "FWA",
      warId: 1000626,
      opponentTag: "#2C90QQ0Q9",
      warStartTimeIso: "2026-07-16T20:06:51.000Z",
    },
    {
      clanTag: "#C0CU2Q82",
      compactCopyLine: "SH | \u{1f4d0} | Skipped this sync \u{1f634}",
      badgeEmojiId: "1496617661264695296",
      badgeEmojiName: "Logo_StrawHats",
      badgeEmojiInline: "<:Logo_StrawHats:1496617661264695296>",
      basesStatus: "skipped",
      matchType: "UNKNOWN",
      warId: null,
      opponentTag: null,
      warStartTimeIso: null,
    },
    {
      clanTag: "#2QVGPQP0U",
      compactCopyLine: "EB | \u{1f4d0} | Skipped this sync \u{1f634}",
      badgeEmojiId: "1496617820115435702",
      badgeEmojiName: "Logo_EternalBlaze",
      badgeEmojiInline: "<:Logo_EternalBlaze:1496617820115435702>",
      basesStatus: "skipped",
      matchType: "UNKNOWN",
      warId: null,
      opponentTag: null,
      warStartTimeIso: null,
    },
  ] as const;
}

function makeJuly15TrackedBasesChecklistSnapshot(rows: readonly unknown[]) {
  return {
    id: "tracked-bases-july-15",
    guildId: "guild-1",
    channelId: "channel-1",
    messageId: "bases-message-july-15",
    featureType: "FWA_MATCH_CHECKLIST",
    status: "ACTIVE",
    referenceId: "1526856991119769693",
    clanTag: null,
    createdAt: new Date("2026-07-15T21:17:46.618Z"),
    expiresAt: new Date("2026-07-15T22:00:00.000Z"),
    metadata: {
      kind: "bases_checklist",
      createdByUserId: "user-1",
      createdAtIso: "2026-07-15T21:17:46.618Z",
      scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=production",
      referenceId: "1526856991119769693",
      checkedClanTags: [],
      rows,
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "bases-message-july-15",
      clanTag: null,
    },
  } as any;
}

function makeJuly15InitialBasesReactionCache() {
  return new Map([
    [
      "se",
      {
        emoji: { id: "1463680051261341799", name: "Logo_SteelEmpire" },
        count: 1,
        me: true,
      },
    ],
    [
      "rr",
      {
        emoji: { id: "1463679964334526495", name: "Logo_RockyRoad" },
        count: 1,
        me: true,
      },
    ],
    [
      "ak",
      {
        emoji: { id: "1464436468578517125", name: "Logo_Akatsuki" },
        count: 1,
        me: true,
      },
    ],
  ]);
}

describe("FwaMatchChecklistStateService checklist expiry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-13T16:00:00.000Z"));
    vi.clearAllMocks();
    prismaMock.currentWar.createMany.mockResolvedValue({ count: 1 });
    prismaMock.currentWar.findUnique.mockResolvedValue(null);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
      { tag: "#PYPL", clanBadge: "<:twc:222>", name: "Bravo", shortName: "B" },
    ]);
    prismaMock.trackedMessage.findMany.mockResolvedValue([]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1,
        startTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "BL",
        inferredMatchType: null,
        outcome: null,
        state: "preparation",
      },
      {
        clanTag: "#PYPL",
        warId: 2,
        startTime: new Date("2026-05-13T22:00:00.000Z"),
        opponentTag: "#OPP2",
        matchType: "BL",
        inferredMatchType: null,
        outcome: null,
        state: "preparation",
      },
    ]);
    prismaMock.clanPointsSync.findMany.mockResolvedValue([]);
    prismaMock.syncCycle.findMany.mockResolvedValue([]);
    prismaMock.syncCycle.findFirst.mockResolvedValue(null);
    prismaMock.scheduledSyncPost.findMany.mockResolvedValue([]);
    vi.spyOn(trackedMessageService, "resolveLatestActiveSyncPost").mockResolvedValue(null);
    vi.spyOn(trackedMessageService, "resolveLatestRelevantSyncPostForClanWar").mockResolvedValue(
      null as any,
    );
    vi.spyOn(trackedMessageService, "findLatestActiveFwaBaseSwapTrackedMessageForClan").mockResolvedValue(
      null as any,
    );
    vi.spyOn(
      trackedMessageService,
      "findLatestFwaMatchChecklistBasesCompletionForClan",
    ).mockResolvedValue(null as any);
    vi.spyOn(WarMailLifecycleService.prototype, "resolveStatusForCurrentWar").mockResolvedValue({
      status: "posted",
      mailStatusEmoji: "\u{1F4EC}",
      debug: {
        currentWarId: null,
        trackedMailWarId: null,
        trackedChannelId: null,
        trackedMessageId: null,
        trackedMessageExists: "unknown",
        currentWarConfigMatchesTrackedMessage: false,
        winningSource: "none",
        finalNormalizedStatus: "posted",
        reconciliationOutcome: "not_checked",
        reconciliationCertainty: "not_checked",
        debugReasonCode: "no_post_tracked",
        debugReason: "No POSTED lifecycle row exists for the active war.",
        environmentMismatchSignal: false,
        trackingCleared: false,
      },
    } as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("uses the latest confirmed current-war end time as the checklist expiry", async () => {
    const getCurrentWar = vi.fn().mockImplementation(async (clanTag: string) => {
      if (clanTag === "#PYPY") {
        return makeLiveWarSnapshot({
          startTimeIso: "2026-05-13T18:00:00.000Z",
          opponentTag: "#OPP1",
          state: "preparation",
        });
      }
      if (clanTag === "#PYPL") {
        return makeLiveWarSnapshot({
          startTimeIso: "2026-05-13T22:00:00.000Z",
          opponentTag: "#OPP2",
          state: "preparation",
        });
      }
      return null;
    });
    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar } as any,
      guildId: "guild-1",
      client: {} as any,
    });

    expect(state.expiresAt?.toISOString()).toBe("2026-05-14T22:00:00.000Z");
  });

  it("reconciles an active live war when CurrentWar still says notInWar", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1,
        startTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: true,
        outcome: "WIN",
        state: "notInWar",
      },
    ]);
    const getCurrentWar = vi.fn().mockResolvedValue(
      makeLiveWarSnapshot({
        startTimeIso: "2026-05-13T18:00:00.000Z",
        opponentTag: "#OPP1",
        state: "preparation",
      }),
    );
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar } as any,
      guildId: "guild-1",
      client: {} as any,
    });

    expect(state.rows).toHaveLength(1);
    expect(state.rows[0].compactCopyLine).toBe(
      "\u{1F4EC} | \u{1F518} | A vs `Opponent` (`#OPP1`) ⚠️",
    );
    expect(state.rows[0].contextKey).not.toBeNull();
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining("[fwa_checklist_identity]"));
  });

  it("reconciles an active live war when the persisted state is unknown", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1,
        startTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "MM",
        inferredMatchType: null,
        outcome: null,
        state: "mystery",
      },
    ]);
    const getCurrentWar = vi.fn().mockResolvedValue(
      makeLiveWarSnapshot({
        startTimeIso: "2026-05-13T18:00:00.000Z",
        opponentTag: "#OPP1",
        state: "preparation",
      }),
    );
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar } as any,
      guildId: "guild-1",
      client: {} as any,
    });

    expect(state.rows[0].compactCopyLine).toBe(
      "\u{1F4EC} | \u{26AA} | A vs `Opponent` (`#OPP1`) ⚠️",
    );
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining("[fwa_checklist_identity]"));
  });

  it("reconciles a stale BL row from the active live war", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1,
        startTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "BL",
        inferredMatchType: null,
        outcome: null,
        state: "mystery",
      },
    ]);
    const getCurrentWar = vi.fn().mockResolvedValue(
      makeLiveWarSnapshot({
        startTimeIso: "2026-05-13T18:00:00.000Z",
        opponentTag: "#OPP1",
        state: "preparation",
      }),
    );

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar } as any,
      guildId: "guild-1",
      client: {} as any,
    });

    expect(state.rows[0].compactCopyLine).toBe(
      "\u{1F4EC} | \u{26AB} | A vs `Opponent` (`#OPP1`) ⚠️",
    );
  });

  it("reconciles a stale MM row from the active live war", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1,
        startTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "MM",
        inferredMatchType: null,
        outcome: null,
        state: "mystery",
      },
    ]);
    const getCurrentWar = vi.fn().mockResolvedValue(
      makeLiveWarSnapshot({
        startTimeIso: "2026-05-13T18:00:00.000Z",
        opponentTag: "#OPP1",
        state: "preparation",
      }),
    );

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar } as any,
      guildId: "guild-1",
      client: {} as any,
    });

    expect(state.rows[0].compactCopyLine).toBe(
      "\u{1F4EC} | \u{26AA} | A vs `Opponent` (`#OPP1`) ⚠️",
    );
  });

  it("does not let a stale previous-war row override the supplied fallback expiry", async () => {
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1,
        prepStartTime: new Date("2026-05-11T13:00:00.000Z"),
        startTime: null,
        endTime: new Date("2026-05-11T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "BL",
        inferredMatchType: null,
        outcome: null,
        state: "notInWar",
      },
    ]);
    const fallbackExpiresAt = new Date("2026-05-15T16:00:00.000Z");
    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar: vi.fn().mockRejectedValue(new Error("boom")) } as any,
      guildId: "guild-1",
      client: {} as any,
      fallbackExpiresAt,
    });

    expect(state.expiresAt).toBeInstanceOf(Date);
    expect(state.expiresAt!.toISOString()).toBe(fallbackExpiresAt.toISOString());
    expect(state.rows[0].compactCopyLine).toBe("\u{1F4ED} | \u{1F518} | A vs `-`");
  });

  it("uses missing_identity and the 30-minute fallback when the live war API fails", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1,
        prepStartTime: new Date("2026-05-11T13:00:00.000Z"),
        startTime: new Date("2026-05-11T18:00:00.000Z"),
        endTime: new Date("2026-05-11T19:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: null,
        outcome: null,
        state: "preparation",
      },
    ]);
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const before = Date.now();
    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar: vi.fn().mockRejectedValue(new Error("boom")) } as any,
      guildId: "guild-1",
      client: {} as any,
    });

    expect(state.rows[0].compactCopyLine).toBe("\u{1F4ED} | \u{1F518} | A vs `-`");
    expect(state.expiresAt!.getTime()).toBeGreaterThanOrEqual(before + 30 * 60 * 1000);
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining("reason=missing_identity"));
  });

  it("falls back to the existing 30-minute expiry when war timing is unavailable", async () => {
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1,
        startTime: null,
        opponentTag: "#OPP1",
        matchType: "BL",
        inferredMatchType: null,
        outcome: null,
        state: "mystery",
      },
    ]);
    const before = Date.now();
    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar: vi.fn().mockResolvedValue(null) } as any,
      guildId: "guild-1",
      client: {} as any,
    });

    expect(state.expiresAt).toBeInstanceOf(Date);
    expect(state.expiresAt!.getTime()).toBeGreaterThanOrEqual(before + 30 * 60 * 1000);
    expect(state.rows[0].compactCopyLine).toBe("\u{1F4ED} | \u{1F518} | A vs `-`");
  });

  it("renders a bases checklist from current-war and tracked base-swap metadata", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
      { tag: "#PYPL", clanBadge: "<:twc:222>", name: "Bravo", shortName: null },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1,
        startTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "BL",
        inferredMatchType: null,
        outcome: null,
      },
      {
        clanTag: "#PYPL",
        warId: 2,
        startTime: new Date("2026-05-13T22:00:00.000Z"),
        opponentTag: "#OPP2",
        matchType: "FWA",
        inferredMatchType: null,
        outcome: "WIN",
      },
    ]);
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValue({
      id: "sync-tracked-2",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "sync-message-2",
      referenceId: null,
      clanTag: null,
      createdAt: new Date("2026-05-13T16:55:00.000Z"),
      expiresAt: null,
      metadata: {} as any,
    } as any);
    vi.mocked(trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan).mockImplementation(
      async ({ clanTag, syncMessageId }) => {
        if (clanTag !== "#PYPY") return null;
        if (syncMessageId !== "sync-message-2") return null;
        return {
          id: "tracked-1",
          guildId: "guild-1",
          channelId: "channel-1",
          messageId: "message-1",
          referenceId: "fwa-base-swap:split-1",
          clanTag: "#PYPY",
          createdAt: new Date("2026-05-13T17:00:00.000Z"),
          expiresAt: null,
          metadata: {
            clanName: "Alpha",
            createdByUserId: "user-1",
            createdAtIso: "2026-05-13T17:00:00.000Z",
            syncMessageId: "sync-message-2",
            clanRoleId: null,
            swapReminder: true,
            entries: [
              {
                position: 12,
                playerTag: "#AAA",
                playerName: "PlayerOne",
                discordUserId: "111",
                townhallLevel: 15,
                section: "war_bases",
                acknowledged: false,
              },
              {
                position: 23,
                playerTag: "#BBB",
                playerName: "PlayerTwo",
                discordUserId: "222",
                townhallLevel: 14,
                section: "base_errors",
                acknowledged: false,
              },
            ],
          } as any,
        } as any;
      },
    );
    vi.mocked(
      trackedMessageService.findLatestFwaMatchChecklistBasesCompletionForClan,
    ).mockImplementation(async ({ clanTag, warId, syncMessageId }) => {
      if (clanTag !== "#PYPL") return null;
      if (String(warId ?? "") !== "2") return null;
      if (syncMessageId !== "sync-message-2") return null;
      return {
        id: "completion-1",
        guildId: "guild-1",
        channelId: "channel-1",
        messageId:
          "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPL|war=2|opponent=OPP2|start=2026-05-13T22:00:00.000Z|sync=sync-message-2",
        referenceId: "sync-message-2",
        clanTag: "#PYPL",
        createdAt: new Date("2026-05-13T21:59:00.000Z"),
        expiresAt: null,
        metadata: {
          kind: "bases_completion",
          createdByUserId: "user-1",
          createdAtIso: "2026-05-13T21:58:00.000Z",
          syncMessageId: "sync-message-2",
          syncReferenceId: null,
          clanTag: "PYPL",
          clanName: "Bravo",
          checked: true,
          warId: "2",
          opponentTag: "OPP2",
          warStartTimeIso: "2026-05-13T22:00:00.000Z",
        },
      } as any;
    });

    const getCurrentWar = vi.fn().mockResolvedValue(null);
    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar } as any,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
    });

    expect(state.viewType).toBe("Bases");
    expect(state.rows).toHaveLength(2);
    expect(state.rows[0].compactCopyLine).toContain("A |");
    expect(state.rows[0].compactCopyLine).toContain("\u{26A0}\u{FE0F} Bases checked - issues found");
    expect(state.rows[0].compactCopyLine).toContain("[base-swap post](");
    expect(state.rows[0].detailLines).toBeNull();
    expect(state.rows[1].compactCopyLine).toContain("Bravo |");
    expect(state.rows[1].compactCopyLine).toContain("\u{2705} Bases checked and all good");
    expect(trackedMessageService.findLatestFwaMatchChecklistBasesCompletionForClan).toHaveBeenCalledWith(
      expect.objectContaining({
        guildId: "guild-1",
        clanTag: "#PYPL",
        warId: 2,
        warStartTime: new Date("2026-05-13T22:00:00.000Z"),
        opponentTag: "#OPP2",
        syncMessageId: "sync-message-2",
      }),
    );
    expect(state.referenceId).toBe("sync-message-2");
    expect(state.expiresAt?.toISOString()).toBe("2026-05-14T22:00:00.000Z");
    expect(getCurrentWar).toHaveBeenCalledTimes(2);
  });

  it("treats a completed current-scope base-swap as resolved without a separate checklist completion", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1,
        startTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "BL",
        inferredMatchType: null,
        outcome: null,
        state: "battle",
      },
    ]);
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValue({
      id: "sync-tracked-2",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "sync-message-2",
      referenceId: null,
      clanTag: null,
      createdAt: new Date("2026-05-13T16:55:00.000Z"),
      expiresAt: null,
      metadata: {} as any,
    } as any);
    vi.mocked(trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan).mockResolvedValue(
      makeBaseSwapTrackedMessageRow({
        messageId: "message-1",
        createdAtIso: "2026-05-13T17:00:00.000Z",
        syncMessageId: "sync-message-2",
        status: "COMPLETED",
        entries: [
          {
            position: 12,
            playerTag: "#AAA",
            playerName: "PlayerOne",
            discordUserId: "111",
            townhallLevel: 15,
            section: "war_bases",
            acknowledged: true,
          },
        ],
      }) as any,
    );
    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar: vi.fn().mockResolvedValue(null) } as any,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
    });

    expect(state.rows[0].compactCopyLine).toContain("\u{2705} Bases checked and all good");
    expect(state.rows[0].compactCopyLine).not.toContain("\u{274C} Bases not checked");
    expect(trackedMessageService.findLatestFwaMatchChecklistBasesCompletionForClan).not.toHaveBeenCalled();
  });

  it("uses a current-war unscoped active base-swap when no sync root exists", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1001,
        prepStartTime: new Date("2026-05-13T13:00:00.000Z"),
        startTime: new Date("2026-05-13T18:00:00.000Z"),
        endTime: new Date("2026-05-14T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "BL",
        inferredMatchType: null,
        outcome: null,
        state: "preparation",
      },
    ]);
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValue(null);
    vi.mocked(trackedMessageService.resolveLatestRelevantSyncPostForClanWar).mockResolvedValue(null);
    vi.mocked(trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan).mockResolvedValue(
      makeBaseSwapTrackedMessageRow({
        messageId: "unscoped-current-active",
        createdAtIso: "2026-05-13T14:00:00.000Z",
        syncMessageId: null,
        entries: [
          {
            position: 1,
            playerTag: "#AAA",
            playerName: "Alpha",
            discordUserId: null,
            townhallLevel: 17,
            section: "base_errors",
            acknowledged: false,
          },
        ],
      }) as any,
    );
    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar: vi.fn().mockResolvedValue(null) } as any,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
    });
    expect(state.referenceId).toBeNull();
    expect(state.rows[0].compactCopyLine).toContain("Bases checked - issues found");
    expect(trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan).toHaveBeenCalledWith(
      expect.objectContaining({ syncMessageId: null, currentWar: expect.objectContaining({ warId: 1001 }) }),
    );
  });

  it("uses a current-war unscoped completed base-swap as all-good when no sync root exists", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1001,
        prepStartTime: new Date("2026-05-13T13:00:00.000Z"),
        startTime: new Date("2026-05-13T18:00:00.000Z"),
        endTime: new Date("2026-05-14T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "BL",
        inferredMatchType: null,
        outcome: null,
        state: "preparation",
      },
    ]);
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValue(null);
    vi.mocked(trackedMessageService.resolveLatestRelevantSyncPostForClanWar).mockResolvedValue(null);
    vi.mocked(trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan).mockResolvedValue(
      makeBaseSwapTrackedMessageRow({
        messageId: "unscoped-current-completed",
        createdAtIso: "2026-05-13T14:00:00.000Z",
        syncMessageId: null,
        status: "COMPLETED",
        entries: [
          {
            position: 1,
            playerTag: "#AAA",
            playerName: "Alpha",
            discordUserId: null,
            townhallLevel: 17,
            section: "war_bases",
            acknowledged: true,
          },
        ],
      }) as any,
    );
    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar: vi.fn().mockResolvedValue(null) } as any,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
    });
    expect(state.rows[0].compactCopyLine).toContain("Bases checked and all good");
  });

  it("renders an exact current-war Bases completion without a sync root", async () => {
    const currentWarStartTime = new Date("2026-05-13T18:00:00.000Z");
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1001,
        prepStartTime: new Date("2026-05-13T13:00:00.000Z"),
        startTime: currentWarStartTime,
        endTime: new Date("2026-05-14T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: null,
        outcome: null,
        state: "preparation",
      },
    ]);
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValue(null);
    vi.mocked(trackedMessageService.resolveLatestRelevantSyncPostForClanWar).mockResolvedValue(null);
    vi.mocked(trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan).mockResolvedValue(null);
    vi.mocked(trackedMessageService.findLatestFwaMatchChecklistBasesCompletionForClan).mockResolvedValue({
      id: "completion-1",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "completion-current-war",
      referenceId: null,
      clanTag: "#PYPY",
      createdAt: new Date("2026-05-13T17:00:00.000Z"),
      expiresAt: null,
      metadata: {
        kind: "bases_completion",
        createdByUserId: "user-1",
        createdAtIso: "2026-05-13T17:00:00.000Z",
        clanTag: "#PYPY",
        clanName: "Alpha",
        checked: true,
        warId: "1001",
        opponentTag: "OPP1",
        warStartTimeIso: currentWarStartTime.toISOString(),
      },
    } as any);

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar: vi.fn().mockResolvedValue(null) } as any,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
    });

    expect(state.referenceId).toBeNull();
    expect(state.rows[0].basesStatus).toBe("all_good");
    expect(state.rows[0].compactCopyLine).toContain("✅ Bases checked and all good");
    expect(trackedMessageService.findLatestFwaMatchChecklistBasesCompletionForClan).toHaveBeenCalledWith({
      guildId: "guild-1",
      clanTag: "#PYPY",
      warId: 1001,
      warStartTime: currentWarStartTime,
      opponentTag: "#OPP1",
    });
  });

  describe("FWA Bases carryover rendering", () => {
    async function render() {
      prismaMock.trackedClan.findMany.mockResolvedValue([
        { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
      ]);
      prismaMock.currentWar.findMany.mockResolvedValue([
        {
          clanTag: "#PYPY",
          warId: 1001,
          prepStartTime: new Date("2026-05-13T13:00:00.000Z"),
          startTime: new Date("2026-05-13T18:00:00.000Z"),
          endTime: new Date("2026-05-14T18:00:00.000Z"),
          opponentTag: "#OPP1",
          matchType: "FWA",
          inferredMatchType: null,
          outcome: null,
          state: "preparation",
        },
      ]);
      vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValue(null);
      vi.mocked(trackedMessageService.resolveLatestRelevantSyncPostForClanWar).mockResolvedValue(null);
      vi.mocked(trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan).mockResolvedValue(null);
      vi.mocked(trackedMessageService.findLatestFwaMatchChecklistBasesCompletionForClan).mockResolvedValue(null);
      vi.spyOn(trackedMessageService, "findLatestActiveFwaMatchChecklistBasesCompletionForClan").mockResolvedValue(null);
      return buildFwaMatchChecklistRenderStateForGuild({
        cocService: { getCurrentWar: vi.fn().mockResolvedValue(null) } as any,
        guildId: "guild-1",
        client: {} as any,
        viewType: "Bases",
      });
    }

    it("renders carried-forward status for an identical roster", async () => {
      carryoverMock.resolve.mockResolvedValue({ status: "carried_forward", originWarId: 900, carriedWarCount: 1, rosterDigest: "dig1" });
      const state = await render();
      expect(state.rows[0].basesStatus).toBe("carried_forward");
      expect(state.rows[0].compactCopyLine).toContain("Base check not required (carried forward)");
      expect(state.rows[0].compactCopyLine).not.toContain("Bases not checked");
      expect(carryoverMock.resolve).toHaveBeenCalledWith(
        expect.objectContaining({ guildId: "guild-1", clanTag: "#PYPY", warId: 1001, opponentTag: "#OPP1", matchType: "FWA" }),
        null,
      );
    });

    it("lists only incoming players for a changed roster, keeps the row unchecked and records the reviewed digest", async () => {
      carryoverMock.resolve.mockResolvedValue({
        status: "delta_required",
        incoming: [{ playerTag: "#JJJJ", position: 7, playerName: "Newbie" }],
        rosterDigest: "dig2",
        basis: "carried_baseline",
      });
      const state = await render();
      expect(state.rows[0].basesStatus).toBe("not_checked");
      expect(state.rows[0].compactCopyLine).toContain("❌ Bases not checked · Check new: #7 Newbie");
      expect(state.rows[0].detailLines).toEqual(["#7 Newbie (#JJJJ)"]);
      expect(state.rows[0].rosterDigest).toBe("dig2");
    });

    it("points at the full list (never truncating) when many players are incoming", async () => {
      const incoming = Array.from({ length: 20 }, (_, i) => ({ playerTag: `#P${i}PP`, position: i + 1, playerName: `Name${i}` }));
      carryoverMock.resolve.mockResolvedValue({ status: "delta_required", incoming, rosterDigest: "dig3", basis: "carried_baseline" });
      const state = await render();
      expect(state.rows[0].compactCopyLine).toContain("Check 20 new players (see New players)");
      expect(state.rows[0].detailLines).toHaveLength(20);
    });

    it("keeps a fresh confirmation all-good while it still covers the roster, and reopens it when players joined later", async () => {
      const completion = { messageId: "completion-1", metadata: { kind: "bases_completion", checked: true, reviewedRosterTags: ["#PPPP"] } };
      carryoverMock.resolve.mockResolvedValue({ status: "confirmed", rosterDigest: "dig4" });
      vi.mocked(trackedMessageService.findLatestFwaMatchChecklistBasesCompletionForClan).mockResolvedValue(completion as any);
      const covered = await renderWithCurrentSetup();
      expect(covered.rows[0].basesStatus).toBe("all_good");
      expect(carryoverMock.resolve).toHaveBeenCalledWith(expect.anything(), completion);
      carryoverMock.resolve.mockResolvedValue({
        status: "delta_required",
        incoming: [{ playerTag: "#YYYY", position: 3, playerName: "Late" }],
        rosterDigest: "dig5",
        basis: "reviewed_confirmation",
      });
      const reopened = await renderWithCurrentSetup();
      expect(reopened.rows[0].basesStatus).toBe("not_checked");
      expect(reopened.rows[0].compactCopyLine).toContain("Check new: #3 Late");
    });

    it("never renders a roster-bound completion all-good when roster evidence is missing, contradictory or unreadable", async () => {
      const completion = { messageId: "completion-1", metadata: { kind: "bases_completion", checked: true, reviewedRosterTags: ["#PPPP"] } };
      vi.mocked(trackedMessageService.findLatestFwaMatchChecklistBasesCompletionForClan).mockResolvedValue(completion as any);
      for (const decision of [
        { status: "not_eligible", reason: "roster_bound_evidence_unavailable", rosterDigest: null },
        { status: "evidence_error", reason: "evidence_read_failed" },
      ] as const) {
        carryoverMock.resolve.mockResolvedValue(decision);
        const state = await renderWithCurrentSetup();
        expect(state.rows[0].basesStatus).toBe("not_checked");
        expect(state.rows[0].compactCopyLine).toContain("Bases not checked · roster unverified");
      }
      // Legacy completions (no reviewed roster) keep own-war acknowledgement semantics.
      const legacy = { messageId: "completion-2", metadata: { kind: "bases_completion", checked: true } };
      vi.mocked(trackedMessageService.findLatestFwaMatchChecklistBasesCompletionForClan).mockResolvedValue(legacy as any);
      carryoverMock.resolve.mockResolvedValue({ status: "confirmed", rosterDigest: null });
      expect((await renderWithCurrentSetup()).rows[0].basesStatus).toBe("all_good");
    });

    async function renderWithCurrentSetup() {
      return buildFwaMatchChecklistRenderStateForGuild({
        cocService: { getCurrentWar: vi.fn().mockResolvedValue(null) } as any,
        guildId: "guild-1",
        client: {} as any,
        viewType: "Bases",
      });
    }
  });

  it("ignores stale current-war timing and falls back to the provided sync+48h expiry", async () => {
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1,
        prepStartTime: new Date("2026-05-10T14:00:00.000Z"),
        startTime: new Date("2026-05-10T18:00:00.000Z"),
        endTime: new Date("2026-05-11T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "BL",
        inferredMatchType: null,
        outcome: null,
      },
    ]);

    const fallbackExpiresAt = new Date("2026-05-15T16:00:00.000Z");
    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar: vi.fn().mockResolvedValue(null) } as any,
      guildId: "guild-1",
      client: {} as any,
      fallbackExpiresAt,
    });

    expect(state.expiresAt?.toISOString()).toBe(fallbackExpiresAt.toISOString());
  });

  it("uses a future current-war end time when it exists", async () => {
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1,
        prepStartTime: null,
        startTime: new Date("2026-05-13T18:00:00.000Z"),
        endTime: new Date("2026-05-14T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "BL",
        inferredMatchType: null,
        outcome: null,
        state: "preparation",
      },
    ]);

    const fallbackExpiresAt = new Date("2026-05-15T16:00:00.000Z");
    const getCurrentWar = vi.fn().mockResolvedValue(
      makeLiveWarSnapshot({
        startTimeIso: "2026-05-13T18:00:00.000Z",
        opponentTag: "#OPP1",
        state: "preparation",
      }),
    );
    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar } as any,
      guildId: "guild-1",
      client: {} as any,
      fallbackExpiresAt,
    });

    expect(state.expiresAt?.toISOString()).toBe("2026-05-14T18:00:00.000Z");
  });

  it("does not render an unscoped previous-war base-swap when a sync identity exists", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1,
        startTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "BL",
        inferredMatchType: null,
        outcome: null,
        state: "battle",
      },
    ]);
    vi.mocked(trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan).mockRestore();
    prismaMock.trackedMessage.findMany.mockResolvedValue([
      makeBaseSwapTrackedMessageRow({
        messageId: "old-base-swap-message",
        createdAtIso: "2026-05-13T15:00:00.000Z",
        entries: [
          {
            position: 12,
            playerTag: "#AAA",
            playerName: "PlayerOne",
            discordUserId: "111",
            townhallLevel: 15,
            section: "war_bases",
            acknowledged: false,
          },
        ],
      }),
    ]);
    vi.spyOn(console, "debug").mockImplementation(() => undefined);

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar: vi.fn().mockResolvedValue(null) } as any,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
      syncMessageId: "sync-message-1",
    });

    const content = buildFwaMatchBasesMessageContent({ rows: state.rows });
    expect(content).toContain("\u{274C} Bases not checked");
    expect(content).not.toContain("[base-swap post](");
    expect(content).not.toContain("old-base-swap-message");
  });

  it("renders a matching sync-scoped base-swap in the Bases checklist", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1,
        startTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "BL",
        inferredMatchType: null,
        outcome: null,
        state: "battle",
      },
    ]);
    vi.mocked(trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan).mockRestore();
    prismaMock.trackedMessage.findMany.mockResolvedValue([
      makeBaseSwapTrackedMessageRow({
        messageId: "current-base-swap-message",
        createdAtIso: "2026-05-13T17:00:00.000Z",
        syncMessageId: "sync-message-1",
        entries: [
          {
            position: 12,
            playerTag: "#AAA",
            playerName: "PlayerOne",
            discordUserId: "111",
            townhallLevel: 15,
            section: "war_bases",
            acknowledged: false,
          },
        ],
      }),
    ]);
    vi.spyOn(console, "debug").mockImplementation(() => undefined);

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar: vi.fn().mockResolvedValue(null) } as any,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
      syncMessageId: "sync-message-1",
    });

    const content = buildFwaMatchBasesMessageContent({ rows: state.rows });
    expect(content).toContain("[base-swap post](");
    expect(content).toContain("current-base-swap-message");
    expect(content).not.toContain("old-base-swap-message");
  });

  it("renders a bases checklist from an expired sync post fallback when the active sync post is missing", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1,
        prepStartTime: new Date("2026-05-13T17:00:00.000Z"),
        startTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "BL",
        inferredMatchType: null,
        outcome: null,
        state: "preparation",
      },
    ]);
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValueOnce(null);
    vi.mocked(trackedMessageService.resolveLatestRelevantSyncPostForClanWar).mockResolvedValueOnce(
      "sync-message-expired",
    );
    vi.mocked(trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan).mockImplementation(
      async ({ clanTag, syncMessageId }) => {
        if (clanTag !== "#PYPY") return null;
        if (syncMessageId !== "sync-message-expired") return null;
        return {
          id: "tracked-expired-1",
          guildId: "guild-1",
          channelId: "channel-1",
          messageId: "message-expired-1",
          referenceId: "fwa-base-swap:split-expired-1",
          clanTag: "#PYPY",
          createdAt: new Date("2026-05-13T17:00:00.000Z"),
          expiresAt: null,
          metadata: {
            clanName: "Alpha",
            createdByUserId: "user-1",
            createdAtIso: "2026-05-13T17:00:00.000Z",
            syncMessageId: "sync-message-expired",
            clanRoleId: null,
            swapReminder: true,
            entries: [
              {
                position: 12,
                playerTag: "#AAA",
                playerName: "PlayerOne",
                discordUserId: "111",
                townhallLevel: 15,
                section: "war_bases",
                acknowledged: false,
              },
            ],
          } as any,
        } as any;
      },
    );

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar: vi.fn().mockResolvedValue(null) } as any,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
    });

    expect(state.referenceId).toBe("sync-message-expired");
    expect(state.rows[0].compactCopyLine).not.toContain("\u{274C} Bases not checked");
    expect(trackedMessageService.resolveLatestRelevantSyncPostForClanWar).toHaveBeenCalledWith(
      expect.objectContaining({
        guildId: "guild-1",
        clanTag: "#PYPY",
        battleDayStart: new Date("2026-05-13T18:00:00.000Z"),
        prepStartTime: new Date("2026-05-13T17:00:00.000Z"),
      }),
    );
    expect(trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan).toHaveBeenCalledWith(
      expect.objectContaining({
        guildId: "guild-1",
        clanTag: "#PYPY",
        syncMessageId: "sync-message-expired",
      }),
    );
  });

  it("keeps MM clans visible in the bases checklist", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1,
        startTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "MM",
        inferredMatchType: null,
        outcome: null,
      },
    ]);
    vi.mocked(trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan).mockResolvedValue(
      null as any,
    );
    vi.mocked(
      trackedMessageService.findLatestFwaMatchChecklistBasesCompletionForClan,
    ).mockResolvedValue(null as any);

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar: vi.fn().mockResolvedValue(null) } as any,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
    });

    expect(state.rows).toHaveLength(1);
    expect(state.rows[0].compactCopyLine).toContain("A |");
    expect(state.rows[0].compactCopyLine).toContain("\u{274C} Bases not checked");
    expect(state.rows[0].detailLines).toBeNull();
  });

  it("renders a skipped bases row when the authoritative current war is not in war", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha Clan", shortName: "Alpha" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1,
        prepStartTime: new Date("2026-05-13T17:00:00.000Z"),
        startTime: new Date("2026-05-13T18:00:00.000Z"),
        endTime: new Date("2026-05-13T19:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "BL",
        inferredMatchType: null,
        outcome: null,
        state: "notInWar",
      },
    ]);
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValue({
      id: "sync-track-1",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "sync-message-1",
      referenceId: null,
      clanTag: null,
      createdAt: new Date("2026-05-13T16:55:00.000Z"),
      expiresAt: null,
      metadata: {} as any,
    } as any);
    const resolveRelevant = vi.spyOn(
      trackedMessageService,
      "resolveLatestRelevantSyncPostForClanWar",
    );
    const findBaseSwap = vi.spyOn(
      trackedMessageService,
      "findLatestActiveFwaBaseSwapTrackedMessageForClan",
    );
    const findCompletion = vi.spyOn(
      trackedMessageService,
      "findLatestFwaMatchChecklistBasesCompletionForClan",
    );

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar: vi.fn().mockResolvedValue(null) } as any,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
    });

    expect(state.rows).toHaveLength(1);
    expect(state.rows[0]).toMatchObject({
      compactCopyLine: "Alpha | \u{1F518} | Skipped this sync \u{1F634}",
      basesStatus: "skipped",
      matchType: "UNKNOWN",
      warId: null,
      opponentTag: null,
      warStartTimeIso: null,
      contextKey: null,
    });
    expect(resolveRelevant).not.toHaveBeenCalled();
    expect(findBaseSwap).not.toHaveBeenCalled();
    expect(findCompletion).not.toHaveBeenCalled();
  });

  it("tracks the July 15 Bases refresh path through listener and button refreshes", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue(
      makeJuly15TrackedClansForPublicationSnapshot() as any,
    );
    prismaMock.currentWar.findMany.mockResolvedValue(
      makeJuly15CurrentWarsForPublicationSnapshot() as any,
    );
    prismaMock.trackedMessage.findMany.mockResolvedValue([]);

    const initialBasesRows = makeJuly15IncidentGateBasesRows();
    const refreshedBasesRows = makeJuly15LatestRetainedRefreshedBasesRows();
    const initialEligibleClanTags = initialBasesRows
      .filter((row) => shouldApplyFwaMatchChecklistBadgeReaction(row, "Bases"))
      .map((row) => row.clanTag);
    const transitionedRows = refreshedBasesRows.filter((row) => {
      const previousRow = initialBasesRows.find(
        (candidate) => candidate.clanTag === row.clanTag,
      );
      return (
        previousRow?.basesStatus === "skipped" &&
        row.basesStatus !== "skipped" &&
        shouldApplyFwaMatchChecklistBadgeReaction(row, "Bases")
      );
    });

    expect(initialBasesRows.filter((row) => row.basesStatus === "skipped")).toHaveLength(6);
    expect(initialEligibleClanTags).toEqual(["#82YLR9Q2", "#2RYGLU2UY", "#2RVV0L0VP"]);
    expect(transitionedRows.map((row) => row.clanTag)).toEqual([
      "#2YUYLJCGV",
      "#LQQ99UV8",
      "#R80L8VYG",
      "#29PCQGUV0",
      "#C0CU2Q82",
      "#2QVGPQP0U",
    ]);

    let trackedMessageSnapshot = makeJuly15TrackedBasesChecklistSnapshot(initialBasesRows);
    prismaMock.trackedMessage.findUnique.mockImplementation(async () => trackedMessageSnapshot);
    prismaMock.trackedMessage.update.mockImplementation(async ({ data }: any) => {
      trackedMessageSnapshot = {
        ...trackedMessageSnapshot,
        ...(data?.expiresAt ? { expiresAt: data.expiresAt } : {}),
        ...(data?.status ? { status: data.status } : {}),
        ...(data?.metadata ? { metadata: data.metadata } : {}),
      } as any;
      return trackedMessageSnapshot;
    });
    prismaMock.trackedMessage.updateMany.mockImplementation(async ({ data }: any) => {
      await prismaMock.trackedMessage.update({
        where: { messageId: trackedMessageSnapshot.messageId },
        data,
      });
      return { count: 1 };
    });

    const stateServiceModule = await import("../src/services/FwaMatchChecklistStateService");
    const buildStateSpy = vi
      .spyOn(stateServiceModule, "buildFwaMatchChecklistRenderStateForGuild")
      .mockResolvedValue({
        rows: refreshedBasesRows,
        scopeKey: trackedMessageSnapshot.metadata.scopeKey,
        expiresAt: trackedMessageSnapshot.expiresAt,
      } as any);
    const setCompletionSpy = vi
      .spyOn(trackedMessageService, "setFwaMatchChecklistBasesCompletion")
      .mockResolvedValue(july15BasesCompletionTransition);
    vi.spyOn(trackedMessageService, "findLatestActiveFwaBaseSwapTrackedMessageForClan").mockResolvedValue(
      null,
    );

    const edit = vi.fn().mockResolvedValue(undefined);
    const reactionCache = makeJuly15InitialBasesReactionCache();
    const react = vi.fn().mockImplementation(async (emoji: string) => {
      const normalized = String(emoji ?? "").trim();
      const custom = /^<a?:([A-Za-z0-9_]{2,32}):(\d{1,22})>$/.exec(normalized);
      const key = custom ? `custom:${custom[2] ?? ""}` : `unicode:${normalized}`;
      reactionCache.set(key, {
        emoji: custom
          ? { id: custom[2] ?? null, name: custom[1] ?? null }
          : { id: null, name: normalized },
        count: 1,
        me: true,
      });
      return undefined;
    });
    const fetch = vi.fn().mockResolvedValue({
      reactions: {
        cache: reactionCache,
      },
    });
    const checklistMessage = {
      id: "bases-message-july-15",
      react,
      fetch,
      reactions: {
        cache: reactionCache,
      },
      edit,
    } as any;

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(checklistMessage, {
        kind: "add",
        reaction: {
          emoji: {
            id: "1463680051261341799",
            name: "Logo_SteelEmpire",
          },
          count: 1,
        },
      } as any, {
        rows: refreshedBasesRows,
        scopeKey: trackedMessageSnapshot.metadata.scopeKey,
        expiresAt: trackedMessageSnapshot.expiresAt,
      }),
    ).resolves.toBe(true);

    expect(react).toHaveBeenCalledTimes(6);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit.mock.calls.at(-1)?.[0]?.content).toContain("SE | 🟢 | ✅ Bases checked and all good");
    expect(setCompletionSpy).toHaveBeenCalledTimes(1);
    expect(setCompletionSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        clanTag: "#82YLR9Q2",
        checked: true,
      }),
    );
    expect(buildStateSpy).not.toHaveBeenCalled();
    expect(trackedMessageSnapshot.metadata.rows.map((row: any) => row.compactCopyLine)).toEqual(
      refreshedBasesRows.map((row) =>
        row.clanTag === "#82YLR9Q2"
          ? "SE | 🟢 | ✅ Bases checked and all good"
          : row.compactCopyLine,
      ),
    );
    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "bases-message-july-15" },
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            rows: expect.arrayContaining(
              refreshedBasesRows.map((row) =>
                expect.objectContaining({
                  clanTag: row.clanTag,
                  compactCopyLine:
                    row.clanTag === "#82YLR9Q2"
                      ? "SE | 🟢 | ✅ Bases checked and all good"
                      : row.compactCopyLine,
                }),
              ),
            ),
          }),
        }),
      }),
    );

    react.mockClear();
    fetch.mockClear();
    edit.mockClear();

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(
        checklistMessage,
        null,
        {
          rows: trackedMessageSnapshot.metadata.rows,
          scopeKey: trackedMessageSnapshot.metadata.scopeKey,
          expiresAt: trackedMessageSnapshot.expiresAt,
        } as any,
      ),
    ).resolves.toBe(true);

    expect(react).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit.mock.calls.at(-1)?.[0]?.content).toBe(
      buildFwaMatchBasesMessageContent({ rows: trackedMessageSnapshot.metadata.rows }),
    );
    expect(buildStateSpy).not.toHaveBeenCalled();
    expect(setCompletionSpy).toHaveBeenCalledTimes(1);
    expect(trackedMessageSnapshot.metadata.rows.filter((row: any) => row.basesStatus === "skipped")).toHaveLength(0);
  });

  it("reconciles newly eligible Bases reactions on a direct button refresh from skipped metadata", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue(
      makeJuly15TrackedClansForPublicationSnapshot() as any,
    );
    prismaMock.currentWar.findMany.mockResolvedValue(
      makeJuly15CurrentWarsForPublicationSnapshot() as any,
    );
    prismaMock.trackedMessage.findMany.mockResolvedValue([]);

    const initialBasesRows = makeJuly15IncidentGateBasesRows();
    const refreshedBasesRows = makeJuly15LatestRetainedRefreshedBasesRows();
    const transitionedRows = refreshedBasesRows.filter((row) => {
      const previousRow = initialBasesRows.find(
        (candidate) => candidate.clanTag === row.clanTag,
      );
      return (
        previousRow?.basesStatus === "skipped" &&
        row.basesStatus !== "skipped" &&
        shouldApplyFwaMatchChecklistBadgeReaction(row, "Bases")
      );
    });

    let trackedMessageSnapshot = makeJuly15TrackedBasesChecklistSnapshot(initialBasesRows);
    prismaMock.trackedMessage.findUnique.mockImplementation(async () => trackedMessageSnapshot);
    prismaMock.trackedMessage.update.mockImplementation(async ({ data }: any) => {
      trackedMessageSnapshot = {
        ...trackedMessageSnapshot,
        ...(data?.expiresAt ? { expiresAt: data.expiresAt } : {}),
        ...(data?.status ? { status: data.status } : {}),
        ...(data?.metadata ? { metadata: data.metadata } : {}),
      } as any;
      return trackedMessageSnapshot;
    });
    prismaMock.trackedMessage.updateMany.mockImplementation(async ({ data }: any) => {
      await prismaMock.trackedMessage.update({
        where: { messageId: trackedMessageSnapshot.messageId },
        data,
      });
      return { count: 1 };
    });

    const stateServiceModule = await import("../src/services/FwaMatchChecklistStateService");
    vi.spyOn(stateServiceModule, "buildFwaMatchChecklistRenderStateForGuild").mockResolvedValue({
      rows: refreshedBasesRows,
      scopeKey: trackedMessageSnapshot.metadata.scopeKey,
      expiresAt: trackedMessageSnapshot.expiresAt,
    } as any);
    vi.spyOn(trackedMessageService, "findLatestActiveFwaBaseSwapTrackedMessageForClan").mockResolvedValue(
      null,
    );

    const edit = vi.fn().mockResolvedValue(undefined);
    const reactionCache = makeJuly15InitialBasesReactionCache();
    const react = vi.fn().mockImplementation(async (emoji: string) => {
      const normalized = String(emoji ?? "").trim();
      const custom = /^<a?:([A-Za-z0-9_]{2,32}):(\d{1,22})>$/.exec(normalized);
      const key = custom ? `custom:${custom[2] ?? ""}` : `unicode:${normalized}`;
      reactionCache.set(key, {
        emoji: custom
          ? { id: custom[2] ?? null, name: custom[1] ?? null }
          : { id: null, name: normalized },
        count: 1,
        me: true,
      });
      return undefined;
    });
    const fetch = vi.fn().mockResolvedValue({
      reactions: {
        cache: reactionCache,
      },
    });
    const checklistMessage = {
      id: "bases-message-july-15",
      react,
      fetch,
      reactions: {
        cache: reactionCache,
      },
      edit,
    } as any;

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(
        checklistMessage,
        null,
        {
          rows: refreshedBasesRows,
          scopeKey: trackedMessageSnapshot.metadata.scopeKey,
          expiresAt: trackedMessageSnapshot.expiresAt,
        } as any,
      ),
    ).resolves.toBe(true);

    expect(react).toHaveBeenCalledTimes(transitionedRows.length);
    expect(react.mock.calls.map((call) => call[0])).toEqual(
      transitionedRows.map((row) => row.badgeEmojiInline),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit.mock.calls.at(-1)?.[0]?.content).toBe(
      buildFwaMatchBasesMessageContent({ rows: refreshedBasesRows }),
    );
    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "bases-message-july-15" },
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            rows: expect.arrayContaining(
              refreshedBasesRows.map((row) =>
                expect.objectContaining({
                  clanTag: row.clanTag,
                  compactCopyLine: row.compactCopyLine,
                }),
              ),
            ),
          }),
        }),
      }),
    );
  });
  it("treats fwa bases as a checklist issue for BL matches", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1,
        startTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "BL",
        inferredMatchType: null,
        outcome: null,
      },
    ]);
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValue({
      id: "sync-tracked-2",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "sync-message-2",
      referenceId: null,
      clanTag: null,
      createdAt: new Date("2026-05-13T16:55:00.000Z"),
      expiresAt: null,
      metadata: {} as any,
    } as any);
    vi.mocked(trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan).mockResolvedValue({
      id: "tracked-bl",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "message-bl",
      referenceId: "fwa-base-swap:split-2",
      clanTag: "#PYPY",
      createdAt: new Date("2026-05-13T17:00:00.000Z"),
      expiresAt: null,
      metadata: {
        clanName: "Alpha",
        createdByUserId: "user-1",
        createdAtIso: "2026-05-13T17:00:00.000Z",
        syncMessageId: "sync-message-2",
        clanRoleId: null,
        swapReminder: true,
        entries: [
          {
            position: 35,
            playerTag: "#CCC",
            playerName: "OnlyFwa",
            discordUserId: "333",
            townhallLevel: 13,
            section: "fwa_bases",
            acknowledged: false,
          },
        ],
      } as any,
    } as any);

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar: vi.fn().mockResolvedValue(null) } as any,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
    });

    expect(state.rows).toHaveLength(1);
    expect(state.rows[0].compactCopyLine).toContain("\u{26A0}\u{FE0F} Bases checked - issues found");
    expect(state.rows[0].compactCopyLine).toContain("[base-swap post](");
    expect(state.rows[0].detailLines).toBeNull();
  });

  it("does not treat fwa bases as an issue for FWA matches", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1,
        startTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: null,
        outcome: null,
      },
    ]);
    vi.mocked(trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan).mockResolvedValue({
      id: "tracked-fwa",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "message-fwa",
      referenceId: "ref-fwa",
      clanTag: "#PYPY",
      createdAt: new Date("2026-05-13T17:00:00.000Z"),
      expiresAt: null,
      metadata: {
        clanName: "Alpha",
        createdByUserId: "user-1",
        createdAtIso: "2026-05-13T17:00:00.000Z",
        clanRoleId: null,
        swapReminder: true,
        entries: [
          {
            position: 35,
            playerTag: "#CCC",
            playerName: "OnlyFwa",
            discordUserId: "333",
            townhallLevel: 13,
            section: "fwa_bases",
            acknowledged: false,
          },
        ],
      } as any,
    } as any);

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar: vi.fn().mockResolvedValue(null) } as any,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
    });

    expect(state.rows).toHaveLength(1);
    expect(state.rows[0].compactCopyLine).toContain("\u{274C} Bases not checked");
    expect(state.rows[0].compactCopyLine).not.toContain("[base-swap post](");
    expect(state.rows[0].detailLines).toBeNull();
  });

  it("does not carry bases issues into a different sync identity", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1,
        startTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "BL",
        inferredMatchType: null,
        outcome: null,
      },
    ]);
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValue({
      id: "sync-tracked-4",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "sync-message-4",
      referenceId: null,
      clanTag: null,
      createdAt: new Date("2026-05-13T21:55:00.000Z"),
      expiresAt: null,
      metadata: {} as any,
    } as any);
    vi.mocked(trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan).mockImplementation(
      async ({ clanTag, syncMessageId }) => {
        if (clanTag !== "#PYPY") return null;
        if (syncMessageId !== "sync-message-2") return null;
        return {
          id: "tracked-stale",
          guildId: "guild-1",
          channelId: "channel-1",
          messageId: "message-stale",
          referenceId: "fwa-base-swap:split-stale",
          clanTag: "#PYPY",
          createdAt: new Date("2026-05-13T17:00:00.000Z"),
          expiresAt: null,
          metadata: {
            clanName: "Alpha",
            createdByUserId: "user-1",
            createdAtIso: "2026-05-13T17:00:00.000Z",
            syncMessageId: "sync-message-2",
            clanRoleId: null,
            swapReminder: true,
            entries: [
              {
                position: 35,
                playerTag: "#CCC",
                playerName: "OnlyFwa",
                discordUserId: "333",
                townhallLevel: 13,
                section: "fwa_bases",
                acknowledged: false,
              },
            ],
          } as any,
        } as any;
      },
    );

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar: vi.fn().mockResolvedValue(null) } as any,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
    });

    expect(state.rows).toHaveLength(1);
    expect(state.rows[0].compactCopyLine).toContain("\u{274C} Bases not checked");
    expect(state.rows[0].compactCopyLine).not.toContain("[base-swap post](");
    expect(state.rows[0].detailLines).toBeNull();
  });

  it("uses the reconciled live identity for stale current-war rows with posted mail data", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1000466,
        prepStartTimeIso: "2026-06-10T13:05:00.000Z",
        startTimeIso: "2026-06-10T13:20:00.000Z",
        endTimeIso: "2026-06-10T14:20:00.000Z",
        opponentTag: "#PYPL",
        state: "preparation",
      }),
    ]);
    const getCurrentWar = vi.fn().mockResolvedValue(
      makeLiveWarSnapshot({
        startTimeIso: "2026-06-11T13:20:00.000Z",
        opponentTag: "#PYLQ",
        state: "preparation",
      }),
    );

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar } as any,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
    });

    expect(state.rows).toHaveLength(1);
    expect(state.rows[0].compactCopyLine).toContain("\u{1F4EC}");
    expect(state.rows[0].compactCopyLine).toContain("#PYLQ");
    expect(WarMailLifecycleService.prototype.resolveStatusForCurrentWar).toHaveBeenCalled();
  });

  it("renders posted mail after reconciling the live war identity", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1000481,
        prepStartTimeIso: "2026-06-11T13:05:00.000Z",
        startTimeIso: "2026-06-11T13:20:00.000Z",
        endTimeIso: "2026-06-11T14:20:00.000Z",
        opponentTag: "#PYPL",
        matchType: null,
        state: "preparation",
      }),
    ]);
    const resolveStatusForCurrentWar = vi
      .mocked(WarMailLifecycleService.prototype.resolveStatusForCurrentWar)
      .mockResolvedValue({
        status: "posted",
        mailStatusEmoji: "\u{1F4EC}",
        debug: {
          currentWarId: 1000481,
          trackedMailWarId: 1000481,
          trackedChannelId: "channel-1",
          trackedMessageId: "message-1",
          trackedMessageExists: "yes",
          currentWarConfigMatchesTrackedMessage: true,
          winningSource: "tracked",
          finalNormalizedStatus: "posted",
          reconciliationOutcome: "not_checked",
          reconciliationCertainty: "not_checked",
          debugReasonCode: "posted",
          debugReason: "Posted lifecycle row exists.",
          environmentMismatchSignal: false,
          trackingCleared: false,
        },
      } as any);
    const getCurrentWar = vi.fn().mockResolvedValue(
      makeLiveWarSnapshot({
        startTimeIso: "2026-06-11T13:20:00.000Z",
        opponentTag: "#PYPL",
        state: "preparation",
      }),
    );

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar } as any,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
    });

    expect(resolveStatusForCurrentWar).toHaveBeenCalledTimes(1);
    expect(resolveStatusForCurrentWar).toHaveBeenCalledWith(
      expect.objectContaining({
        guildId: "guild-1",
        clanTag: "#PYPY",
        warId: 1000481,
        warStartTime: new Date("2026-06-11T13:20:00.000Z"),
        opponentTag: "#PYPL",
        sentEmoji: "\u{1F4EC}",
        unsentEmoji: "\u{1F4ED}",
      }),
    );
    expect(state.rows[0].compactCopyLine).toContain("#PYPL");
    expect(state.rows[0].compactCopyLine).toContain("⚠️");
  });

  it("renders a confirmed identity with a missing opponent name using a hyphen", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1000481,
        prepStartTimeIso: "2026-06-11T13:05:00.000Z",
        startTimeIso: "2026-06-11T13:20:00.000Z",
        endTimeIso: "2026-06-11T14:20:00.000Z",
        opponentTag: "#PYPL",
        matchType: null,
        state: "preparation",
      }),
    ]);
    const resolveStatusForCurrentWar = vi
      .mocked(WarMailLifecycleService.prototype.resolveStatusForCurrentWar)
      .mockResolvedValue({
        status: "posted",
        mailStatusEmoji: "\u{1F4EC}",
        debug: {
          currentWarId: 1000481,
          trackedMailWarId: 1000481,
          trackedChannelId: "channel-1",
          trackedMessageId: "message-1",
          trackedMessageExists: "yes",
          currentWarConfigMatchesTrackedMessage: true,
          winningSource: "tracked",
          finalNormalizedStatus: "posted",
          reconciliationOutcome: "not_checked",
          reconciliationCertainty: "not_checked",
          debugReasonCode: "posted",
          debugReason: "Posted lifecycle row exists.",
          environmentMismatchSignal: false,
          trackingCleared: false,
        },
      } as any);
    const getCurrentWar = vi.fn().mockResolvedValue(
      makeLiveWarSnapshot({
        startTimeIso: "2026-06-11T13:20:00.000Z",
        opponentTag: "#PYPL",
        opponentName: "",
        state: "preparation",
      }),
    );

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar } as any,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
    });

    expect(resolveStatusForCurrentWar).toHaveBeenCalledTimes(1);
    expect(state.rows[0].compactCopyLine).toBe("\u{1F4EC} | \u{1F518} | A vs `-` (`#PYPL`)");
    expect(state.rows[0].compactCopyLine).not.toContain("Unknown Opponent");
  });

  it("reconciles a changed live-war opponent before resolving mail", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1000481,
        prepStartTimeIso: "2026-06-11T13:05:00.000Z",
        startTimeIso: "2026-06-11T13:20:00.000Z",
        endTimeIso: "2026-06-11T14:20:00.000Z",
        opponentTag: "#PYPL",
        state: "preparation",
      }),
    ]);
    const getCurrentWar = vi.fn().mockResolvedValue(
      makeLiveWarSnapshot({
        startTimeIso: "2026-06-11T13:20:00.000Z",
        opponentTag: "#PYLQ",
        state: "preparation",
      }),
    );

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar } as any,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
    });

    expect(WarMailLifecycleService.prototype.resolveStatusForCurrentWar).toHaveBeenCalled();
    expect(state.rows[0].compactCopyLine).toContain("#PYLQ");
  });

  it("reconciles a changed live-war start time before resolving mail", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1000481,
        prepStartTimeIso: "2026-06-11T13:05:00.000Z",
        startTimeIso: "2026-06-11T13:20:00.000Z",
        endTimeIso: "2026-06-11T14:20:00.000Z",
        opponentTag: "#PYPL",
        state: "preparation",
      }),
    ]);
    const getCurrentWar = vi.fn().mockResolvedValue(
      makeLiveWarSnapshot({
        startTimeIso: "2026-06-11T13:24:00.000Z",
        opponentTag: "#PYPL",
        state: "preparation",
      }),
    );

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar } as any,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
    });

    expect(WarMailLifecycleService.prototype.resolveStatusForCurrentWar).toHaveBeenCalled();
    expect(state.rows[0].compactCopyLine).toContain("#PYPL");
  });

  it("lets the reconciled live identity drive the mailbox emoji for stale rows", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
    ]);
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValue({
      id: "sync-tracked-mail",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "sync-message-checked",
      referenceId: null,
      clanTag: null,
      createdAt: new Date("2026-06-11T15:55:00.000Z"),
      expiresAt: null,
      metadata: {} as any,
    } as any);
    prismaMock.trackedMessage.findMany.mockResolvedValue([
      {
        metadata: {
          kind: "mail_checklist",
          createdByUserId: "user-1",
          createdAtIso: "2026-06-11T15:56:00.000Z",
          scopeKey: "scope-placeholder",
          referenceId: "sync-message-checked",
          checkedClanTags: ["#PYPY"],
          rows: [],
        },
        referenceId: "sync-message-checked",
      } as any,
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1000466,
        prepStartTimeIso: "2026-06-10T13:05:00.000Z",
        startTimeIso: "2026-06-10T13:20:00.000Z",
        endTimeIso: "2026-06-10T14:20:00.000Z",
        opponentTag: "#PYPL",
        state: "preparation",
      }),
    ]);
    const getCurrentWar = vi.fn().mockResolvedValue(
      makeLiveWarSnapshot({
        startTimeIso: "2026-06-11T13:20:00.000Z",
        opponentTag: "#PYLQ",
        state: "preparation",
      }),
    );

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar } as any,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
    });

    expect(state.rows[0].compactCopyLine).toContain("\u{1F4EC}");
    expect(state.rows[0].compactCopyLine).toContain("#PYLQ");
  });

  it("does not carry bases completion into a different sync identity", async () => {
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPL",
        warId: 2,
        startTime: new Date("2026-05-13T22:00:00.000Z"),
        opponentTag: "#OPP2",
        matchType: "BL",
        inferredMatchType: null,
        outcome: null,
      },
    ]);
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValue({
      id: "sync-tracked-3",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "sync-message-3",
      referenceId: null,
      clanTag: null,
      createdAt: new Date("2026-05-13T21:55:00.000Z"),
      expiresAt: null,
      metadata: {} as any,
    } as any);
    vi.mocked(trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan).mockResolvedValue(
      null as any,
    );
    vi.mocked(
      trackedMessageService.findLatestFwaMatchChecklistBasesCompletionForClan,
    ).mockImplementation(async ({ clanTag, warId, opponentTag, syncMessageId }) => {
      if (
        clanTag === "#PYPL" &&
        String(warId ?? "") === "2" &&
        opponentTag === "#OPP2" &&
        syncMessageId === "sync-message-2"
      ) {
        return {
          id: "completion-old",
          guildId: "guild-1",
          channelId: "channel-1",
          messageId:
            "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPL|war=2|opponent=OPP2|start=2026-05-13T22:00:00.000Z|sync=sync-message-2",
          referenceId: "sync-message-2",
          clanTag: "#PYPL",
          createdAt: new Date("2026-05-13T21:59:00.000Z"),
          expiresAt: null,
          metadata: {
            kind: "bases_completion",
            createdByUserId: "user-1",
            createdAtIso: "2026-05-13T21:58:00.000Z",
            syncMessageId: "sync-message-2",
            syncReferenceId: null,
            clanTag: "PYPL",
            clanName: "Bravo",
            checked: true,
            warId: "2",
            opponentTag: "OPP2",
            warStartTimeIso: "2026-05-13T22:00:00.000Z",
          },
        } as any;
      }
      return null;
    });

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: { getCurrentWar: vi.fn().mockResolvedValue(null) } as any,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
    });

    expect(state.rows[0].compactCopyLine).toContain("\u{274C} Bases not checked");
  });

  it.each([
    ["WIN", "🟢"],
    ["LOSE", "🔴"],
  ] as const)(
    "renders inferred FWA %s in Mail and Bases with a trailing warning",
    async (outcome, emoji) => {
      const startTime = new Date("2026-05-13T18:00:00.000Z");
      const currentWar = {
        clanTag: "#PYPY",
        warId: 1001,
        prepStartTime: new Date("2026-05-13T13:00:00.000Z"),
        startTime,
        endTime: new Date("2026-05-14T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: true,
        outcome: null,
        state: "preparation",
      };
      const persistedSync = {
        clanTag: "#PYPY",
        warId: "1001",
        warStartTime: startTime,
        opponentTag: "#OPP1",
        isFwa: true,
        lastKnownMatchType: "FWA",
        outcome,
        lastKnownOutcome: outcome,
        needsValidation: false,
      };
      prismaMock.trackedClan.findMany.mockResolvedValue([
        { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
      ]);
      prismaMock.currentWar.findMany.mockResolvedValue([currentWar]);
      prismaMock.clanPointsSync.findMany.mockResolvedValue([persistedSync]);
      vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValue(null);
      vi.mocked(trackedMessageService.resolveLatestRelevantSyncPostForClanWar).mockResolvedValue(
        null as any,
      );
      vi.mocked(trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan).mockResolvedValue(
        null as any,
      );
      vi.mocked(trackedMessageService.findLatestFwaMatchChecklistBasesCompletionForClan).mockResolvedValue(
        null as any,
      );
      const liveWar = makeLiveWarSnapshot({
        startTimeIso: startTime.toISOString(),
        opponentTag: "#OPP1",
        opponentName: "Opponent",
      });
      const cocService = { getCurrentWar: vi.fn().mockResolvedValue(liveWar) } as any;

      const mailState = await buildFwaMatchChecklistRenderStateForGuild({
        cocService,
        guildId: "guild-1",
        client: {} as any,
        viewType: "Mail",
      });
      expect(mailState.rows[0]).toMatchObject({
        matchStateInferred: true,
      });
      expect(mailState.rows[0].compactCopyLine).toBe(
        `📬 | ${emoji} | A vs \`Opponent\` (\`#OPP1\`) ⚠️`,
      );

      const basesState = await buildFwaMatchChecklistRenderStateForGuild({
        cocService,
        guildId: "guild-1",
        client: {} as any,
        viewType: "Bases",
      });
      expect(basesState.rows[0]).toMatchObject({
        matchType: "FWA",
        matchStateInferred: true,
      });
      expect(basesState.rows[0].compactCopyLine).toBe(
        `A | ${emoji} | ❌ Bases not checked ⚠️`,
      );
    },
  );

  it.each([
    ["BL", "⚫"],
    ["MM", "⚪"],
  ] as const)(
    "renders inferred %s in Mail with a trailing warning",
    async (matchType, emoji) => {
      const startTime = "2026-05-13T18:00:00.000Z";
      const cocService = configureSingleClanChecklistScenario({
        currentWar: makeCurrentWarRow({
          clanTag: "#PYPY",
          warId: 1001,
          startTimeIso: startTime,
          opponentTag: "#OPP1",
          matchType,
          inferredMatchType: true,
        }),
        liveWar: makeLiveWarSnapshot({ startTimeIso: startTime, opponentTag: "#OPP1" }),
      }).cocService;

      const state = await buildFwaMatchChecklistRenderStateForGuild({
        cocService,
        guildId: "guild-1",
        client: {} as any,
        viewType: "Mail",
      });

      expect(state.rows[0].matchStateInferred).toBe(true);
      expect(state.rows[0].compactCopyLine).toBe(
        `📬 | ${emoji} | A vs \`Opponent\` (\`#OPP1\`) ⚠️`,
      );

      const basesState = await buildFwaMatchChecklistRenderStateForGuild({
        cocService,
        guildId: "guild-1",
        client: {} as any,
        viewType: "Bases",
      });
      expect(basesState.rows[0].compactCopyLine).toBe(
        `A | ${emoji} | ❌ Bases not checked ⚠️`,
      );
    },
  );

  it.each([
    ["UNKNOWN", "WIN", "🟢"],
    ["LOSE", "WIN", "🟢"],
  ] as const)(
    "uses persisted projected FWA outcome when CurrentWar is inferred (%s -> %s)",
    async (currentOutcome, persistedOutcome, emoji) => {
      const startTime = "2026-05-13T18:00:00.000Z";
      const currentWar = makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: startTime,
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: true,
        outcome: currentOutcome,
      });
      const cocService = configureSingleClanChecklistScenario({
        currentWar,
        liveWar: makeLiveWarSnapshot({ startTimeIso: startTime, opponentTag: "#OPP1" }),
        persistedSyncRows: [
          makePersistedSyncRow({
            startTimeIso: startTime,
            outcome: persistedOutcome,
            lastKnownOutcome: persistedOutcome,
          }),
        ],
      }).cocService;

      const state = await buildFwaMatchChecklistRenderStateForGuild({
        cocService,
        guildId: "guild-1",
        client: {} as any,
        viewType: "Mail",
      });

      expect(state.rows[0].compactCopyLine).toBe(
        `📬 | ${emoji} | A vs \`Opponent\` (\`#OPP1\`) ⚠️`,
      );

      const basesState = await buildFwaMatchChecklistRenderStateForGuild({
        cocService,
        guildId: "guild-1",
        client: {} as any,
        viewType: "Bases",
      });
      expect(basesState.rows[0].compactCopyLine).toBe(
        `A | ${emoji} | ❌ Bases not checked ⚠️`,
      );
    },
  );

  it.each([
    ["WIN", 101, 99, "🟢"],
    ["LOSE", 99, 101, "🔴"],
  ] as const)(
    "uses a corroborated inferred CurrentWar projection in both checklist views (%s)",
    async (outcome, fwaPoints, opponentFwaPoints, emoji) => {
      const startTime = "2026-05-13T18:00:00.000Z";
      const cocService = configureSingleClanChecklistScenario({
        currentWar: makeCurrentWarRow({
          clanTag: "#PYPY",
          warId: 1001,
          startTimeIso: startTime,
          opponentTag: "#OPP1",
          matchType: "FWA",
          inferredMatchType: true,
          outcome,
          fwaPoints,
          opponentFwaPoints,
        }),
        liveWar: makeLiveWarSnapshot({ startTimeIso: startTime, opponentTag: "#OPP1" }),
      }).cocService;

      const mailState = await buildFwaMatchChecklistRenderStateForGuild({
        cocService,
        guildId: "guild-1",
        client: {} as any,
        viewType: "Mail",
      });
      const basesState = await buildFwaMatchChecklistRenderStateForGuild({
        cocService,
        guildId: "guild-1",
        client: {} as any,
        viewType: "Bases",
      });

      expect(mailState.rows[0].compactCopyLine).toBe(
        `📬 | ${emoji} | A vs \`Opponent\` (\`#OPP1\`) ⚠️`,
      );
      expect(basesState.rows[0].compactCopyLine).toBe(
        `A | ${emoji} | ❌ Bases not checked ⚠️`,
      );
    },
  );

  it("rejects a provisional Bases outcome when the live-war snapshot is unavailable", async () => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: startTime,
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: true,
        outcome: "WIN",
        fwaPoints: 101,
        opponentFwaPoints: 99,
      }),
      liveWar: null,
    }).cocService;

    const basesState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
    });

    expect(basesState.rows[0].compactCopyLine).toBe(
      "A | 🔘 | ❌ Bases not checked ⚠️",
    );
  });

  it("rejects a stale provisional Bases outcome when the live-war identity differs", async () => {
    const currentStartTime = "2026-05-13T18:00:00.000Z";
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: currentStartTime,
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: true,
        outcome: "WIN",
        fwaPoints: 101,
        opponentFwaPoints: 99,
      }),
      liveWar: makeLiveWarSnapshot({
        startTimeIso: "2026-05-14T18:00:00.000Z",
        opponentTag: "#OPP1",
      }),
    }).cocService;

    const basesState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
    });

    expect(basesState.rows[0].compactCopyLine).toBe(
      "A | 🔘 | ❌ Bases not checked",
    );
  });

  it("trusts confirmed CurrentWar LOSE over conflicting persisted WIN", async () => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: startTime,
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: false,
        outcome: "LOSE",
      }),
      liveWar: makeLiveWarSnapshot({ startTimeIso: startTime, opponentTag: "#OPP1" }),
      persistedSyncRows: [makePersistedSyncRow({ startTimeIso: startTime, outcome: "WIN" })],
    }).cocService;

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
    });

    expect(state.rows[0].compactCopyLine).toBe(
      "📬 | 🔴 | A vs `Opponent` (`#OPP1`)",
    );
    expect(state.rows[0].compactCopyLine).not.toContain("⚠️");
  });

  it("keeps validated same-war sync outcome ahead of a provisional CurrentWar projection in Mail and Bases", async () => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: startTime,
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: true,
        outcome: "LOSE",
        fwaPoints: 90,
        opponentFwaPoints: 100,
      }),
      liveWar: makeLiveWarSnapshot({ startTimeIso: startTime, opponentTag: "#OPP1" }),
      persistedSyncRows: [
        makePersistedSyncRow({ startTimeIso: startTime, outcome: "WIN" }),
      ],
    }).cocService;

    const mailState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
    });
    const basesState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
    });

    expect(mailState.rows[0].compactCopyLine).toBe(
      "📬 | 🟢 | A vs `Opponent` (`#OPP1`) ⚠️",
    );
    expect(basesState.rows[0].compactCopyLine).toBe(
      "A | 🟢 | ❌ Bases not checked ⚠️",
    );
  });

  it.each(["MM", "BL"] as const)(
    "does not adopt CurrentWar %s points when sync only supplies FWA match type",
    async (matchType) => {
      const startTime = "2026-05-13T18:00:00.000Z";
      const cocService = configureSingleClanChecklistScenario({
        currentWar: makeCurrentWarRow({
          clanTag: "#PYPY",
          warId: 1001,
          startTimeIso: startTime,
          opponentTag: "#OPP1",
          matchType,
          inferredMatchType: true,
          outcome: "WIN",
          fwaPoints: 101,
          opponentFwaPoints: 99,
        }),
        liveWar: makeLiveWarSnapshot({ startTimeIso: startTime, opponentTag: "#OPP1" }),
        persistedSyncRows: [
          makePersistedSyncRow({
            startTimeIso: startTime,
            lastKnownMatchType: "FWA",
          }),
        ],
      }).cocService;

      const mailState = await buildFwaMatchChecklistRenderStateForGuild({
        cocService,
        guildId: "guild-1",
        client: {} as any,
        viewType: "Mail",
      });
      const basesState = await buildFwaMatchChecklistRenderStateForGuild({
        cocService,
        guildId: "guild-1",
        client: {} as any,
        viewType: "Bases",
      });

      expect(mailState.rows[0].compactCopyLine).toBe(
        "📬 | 🔘 | A vs `Opponent` (`#OPP1`) ⚠️",
      );
      expect(basesState.rows[0].compactCopyLine).toBe(
        "A | 🔘 | ❌ Bases not checked ⚠️",
      );
    },
  );

  it("rejects a conflicting inferred CurrentWar outcome and points in Mail and Bases", async () => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: startTime,
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: true,
        outcome: "WIN",
        fwaPoints: 90,
        opponentFwaPoints: 100,
      }),
      liveWar: makeLiveWarSnapshot({ startTimeIso: startTime, opponentTag: "#OPP1" }),
    }).cocService;

    const mailState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
    });
    const basesState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
    });

    expect(mailState.rows[0].compactCopyLine).toBe(
      "📬 | 🔘 | A vs `Opponent` (`#OPP1`) ⚠️",
    );
    expect(basesState.rows[0].compactCopyLine).toBe(
      "A | 🔘 | ❌ Bases not checked ⚠️",
    );
  });

  it.each([
    ["rollover-cleared outcome with leftover old points", null, 101, 99],
    ["equal points without authoritative parity", "WIN", 100, 100],
  ] as const)(
    "keeps %s UNKNOWN in Mail and Bases",
    async (_reason, outcome, fwaPoints, opponentFwaPoints) => {
      const startTime = "2026-05-13T18:00:00.000Z";
      const cocService = configureSingleClanChecklistScenario({
        currentWar: makeCurrentWarRow({
          clanTag: "#PYPY",
          warId: 1001,
          startTimeIso: startTime,
          opponentTag: "#OPP1",
          matchType: "FWA",
          inferredMatchType: true,
          outcome,
          fwaPoints,
          opponentFwaPoints,
        }),
        liveWar: makeLiveWarSnapshot({ startTimeIso: startTime, opponentTag: "#OPP1" }),
      }).cocService;

      const mailState = await buildFwaMatchChecklistRenderStateForGuild({
        cocService,
        guildId: "guild-1",
        client: {} as any,
        viewType: "Mail",
      });
      const basesState = await buildFwaMatchChecklistRenderStateForGuild({
        cocService,
        guildId: "guild-1",
        client: {} as any,
        viewType: "Bases",
      });

      expect(mailState.rows[0].compactCopyLine).toBe(
        "📬 | 🔘 | A vs `Opponent` (`#OPP1`) ⚠️",
      );
      expect(basesState.rows[0].compactCopyLine).toBe(
        "A | 🔘 | ❌ Bases not checked ⚠️",
      );
    },
  );

  it("renders unresolved inferred FWA as neutral instead of fabricating an outcome", async () => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: startTime,
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: true,
        outcome: "LOSE",
      }),
      liveWar: makeLiveWarSnapshot({ startTimeIso: startTime, opponentTag: "#OPP1" }),
      persistedSyncRows: [makePersistedSyncRow({ startTimeIso: startTime })],
    }).cocService;

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
    });

    expect(state.rows[0].compactCopyLine).toBe(
      "📬 | 🔘 | A vs `Opponent` (`#OPP1`) ⚠️",
    );

    const basesState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
    });
    expect(basesState.rows[0].compactCopyLine).toBe(
      "A | 🔘 | ❌ Bases not checked ⚠️",
    );
  });

  // `true` is what the poller persists when only registry membership classified the war.
  it.each([false, true])("shows an inferred tiebreak outcome in Mail and Bases from war logs while the site is stale (inferred match type: %s)", async (inferredMatchType) => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: startTime,
        prepStartTimeIso: "2026-05-12T18:00:00.000Z",
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType,
        outcome: null,
      }),
      liveWar: makeLiveWarSnapshot({ startTimeIso: startTime, opponentTag: "#OPP1", warId: 1001 }),
    }).cocService;
    configureActiveChecklistChronology();
    // One sync ago: our clan won (10 -> 9), the external opponent lost (8 -> 9).
    const rows = (byTag: Record<string, unknown>) =>
      vi.fn(async (args: any) => (byTag[args.where.clanTag] ? [byTag[args.where.clanTag]] : []));
    const war = (result: "win" | "lose") => ({
      opponentTag: "#RVL",
      endTime: new Date("2026-05-12T18:00:00.000Z"),
      result,
      teamSize: 50,
      clanStars: result === "win" ? 101 : 90,
      opponentStars: result === "win" ? 90 : 101,
      clanDestructionPercentage: 75,
      opponentDestructionPercentage: 75,
      opponentInfo: "FWA",
    });
    const baseline = (balance: number) => ({
      opponentTag: "#RVL",
      syncNumber: 101,
      balance,
      observedAt: new Date("2026-05-11T19:00:00.000Z"),
    });
    const resolver = new PointsEstimateResolverService({
      clanPointsSync: { findMany: vi.fn().mockResolvedValue([]) },
      clanWarHistory: { findMany: vi.fn().mockResolvedValue([]) },
      fwaClanPointsBaseline: { findMany: rows({ "#PYPY": baseline(10), "#0PP1": baseline(8) }) },
      fwaClanWarLogCurrent: { findMany: rows({ "#PYPY": war("win"), "#0PP1": war("lose") }) },
    });
    const expected = deriveFwaProjectedOutcomeFromPreparedSync({
      clanTag: "#PYPY",
      opponentTag: "#OPP1",
      clanPoints: 9,
      opponentPoints: 9,
      syncNum: 102,
    });

    for (const viewType of ["Mail", "Bases"] as const) {
      const state = await buildFwaMatchChecklistRenderStateForGuild({
        cocService,
        guildId: "guild-1",
        client: {} as any,
        viewType,
        pointsEstimateResolver: resolver,
      });
      expect(expected).not.toBeNull();
      expect(state.rows[0].outcome).toBe(expected);
      expect(state.rows[0].compactCopyLine.endsWith("⚠️")).toBe(true);
    }
  });

  it("uses a safe current-sync projection in Mail and Bases without persisting it", async () => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const currentWar = {
      ...makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: startTime,
        prepStartTimeIso: "2026-05-12T18:00:00.000Z",
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: false,
        outcome: null,
      }),
    };
    const cocService = configureSingleClanChecklistScenario({
      currentWar,
      liveWar: makeLiveWarSnapshot({
        startTimeIso: startTime,
        opponentTag: "#OPP1",
        warId: 1001,
      }),
      persistedSyncRows: [
        makePersistedSyncRow({
          startTimeIso: startTime,
          warId: 1001,
          opponentTag: "#OPP1",
          syncNum: 102,
          outcome: "LOSE",
          lastKnownOutcome: "LOSE",
        }),
      ],
    }).cocService;
    prismaMock.syncCycle.findMany.mockResolvedValue([
      {
        guildId: "guild-1",
        syncNumber: 101,
        syncTime: new Date("2026-05-11T18:00:00.000Z"),
        resolutionSource: "ACTIVE_WAR_CONFIRMED",
      },
    ] as any);
    prismaMock.scheduledSyncPost.findMany.mockResolvedValue([
      {
        id: "sync-102",
        syncTime: new Date("2026-05-12T18:00:00.000Z"),
        status: "POSTED",
      },
    ]);
    const projectionResolver = {
      resolveMatchup: vi.fn().mockResolvedValue({
        clan: {
          balance: 101,
          source: "validated_same_war",
          provenance: null,
          baseline: null,
          isEstimate: false,
          isValidatedCurrentMatchupEvidence: true,
          coverage: "complete_reconstruction",
          projectionSafe: true,
          syncNumber: 102,
          syncNumberSource: "caller_context",
          appliedWarIds: [],
          reason: "validated_same_war_points_sync",
        },
        opponent: {
          balance: 99,
          source: "validated_same_war",
          provenance: null,
          baseline: null,
          isEstimate: false,
          isValidatedCurrentMatchupEvidence: true,
          coverage: "complete_reconstruction",
          projectionSafe: true,
          syncNumber: 102,
          syncNumberSource: "caller_context",
          appliedWarIds: [],
          reason: "validated_same_war_points_sync",
        },
      }),
    };

    const mailState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
      pointsEstimateResolver: projectionResolver,
    });
    const basesState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
      pointsEstimateResolver: projectionResolver,
    });

    expect(mailState.rows[0].compactCopyLine).toBe(
      "📬 | 🟢 | A vs `Opponent` (`#OPP1`) ⚠️",
    );
    expect(basesState.rows[0].compactCopyLine).toBe(
      "A | 🟢 | ❌ Bases not checked ⚠️",
    );
    expect(mailState.rows[0].outcome).toBe("WIN");
    expect(basesState.rows[0].outcome).toBe("WIN");
    expect(mailState.rows[0].matchStateInferred).toBe(false);
    expect(basesState.rows[0].matchStateInferred).toBe(false);
    expect(
      prismaMock.currentWar.upsert.mock.calls.every(
        ([args]) => args.update?.outcome === null && args.update?.fwaPoints === undefined,
      ),
    ).toBe(true);
    expect(
      prismaMock.currentWar.findMany.mock.calls.every(
        ([args]) => !("syncNumber" in args.select) && !("syncNum" in args.select),
      ),
    ).toBe(true);
    expect(prismaMock.syncCycle.findMany).toHaveBeenCalled();
    expect(prismaMock.scheduledSyncPost.findMany).toHaveBeenCalled();
    expect(projectionResolver.resolveMatchup).toHaveBeenCalledTimes(2);
  });

  it("uses the reconciled war identity for the first Mail and Bases projection render", async () => {
    const oldStartTime = "2026-05-12T18:00:00.000Z";
    const liveStartTime = "2026-05-13T18:00:00.000Z";
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: oldStartTime,
        prepStartTimeIso: "2026-05-11T18:00:00.000Z",
        opponentTag: "#OLDOPP",
        matchType: "FWA",
        inferredMatchType: false,
      }),
      liveWar: makeLiveWarSnapshot({
        startTimeIso: liveStartTime,
        opponentTag: "#NEWOPP",
        warId: 2002,
      }),
      persistedSyncRows: [
        makePersistedSyncRow({
          startTimeIso: liveStartTime,
          warId: 2002,
          opponentTag: "#NEWOPP",
          syncNum: 102,
          outcome: "LOSE",
          lastKnownOutcome: "LOSE",
        }),
      ],
    }).cocService;
    configureActiveChecklistChronology();
    const projectionResolver = makeSafeChecklistProjectionResolver();

    const mailState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
      pointsEstimateResolver: projectionResolver,
    });
    const basesState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
      pointsEstimateResolver: projectionResolver,
    });

    expect(mailState.rows[0].compactCopyLine).toBe(
      "📬 | 🟢 | A vs `Opponent` (`#NEWOPP`) ⚠️",
    );
    expect(basesState.rows[0].compactCopyLine).toBe(
      "A | 🟢 | ❌ Bases not checked ⚠️",
    );
    expect(projectionResolver.resolveMatchup).toHaveBeenCalledTimes(2);
    expect(prismaMock.currentWar.upsert).not.toHaveBeenCalled();
  });

  it("projects a newly created reconciled CurrentWar without a prior row", async () => {
    const liveStartTime = "2026-05-13T18:00:00.000Z";
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: "2026-05-12T18:00:00.000Z",
        opponentTag: "#OLDOPP",
        matchType: "FWA",
        inferredMatchType: false,
      }),
      liveWar: makeLiveWarSnapshot({
        startTimeIso: liveStartTime,
        opponentTag: "#NEWOPP",
        warId: 2002,
      }),
      persistedSyncRows: [
        makePersistedSyncRow({
          startTimeIso: liveStartTime,
          warId: 2002,
          opponentTag: "#NEWOPP",
          syncNum: 102,
          outcome: "LOSE",
          lastKnownOutcome: "LOSE",
        }),
      ],
    }).cocService;
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    configureActiveChecklistChronology();
    const projectionResolver = makeSafeChecklistProjectionResolver();

    const mailState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
      pointsEstimateResolver: projectionResolver,
    });
    const basesState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
      pointsEstimateResolver: projectionResolver,
    });

    expect(mailState.rows[0].compactCopyLine).toBe(
      "📬 | 🟢 | A vs `Opponent` (`#NEWOPP`) ⚠️",
    );
    expect(basesState.rows[0].compactCopyLine).toBe(
      "A | 🟢 | ❌ Bases not checked ⚠️",
    );
    expect(projectionResolver.resolveMatchup).toHaveBeenCalledTimes(2);
    expect(prismaMock.currentWar.createMany).toHaveBeenCalled();
  });

  it("does not project Bases when reconciliation is unavailable for a different live war", async () => {
    const persistedStart = "2026-05-13T18:00:00.000Z";
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: persistedStart,
        prepStartTimeIso: "2026-05-12T18:00:00.000Z",
        opponentTag: "#OLDOPP",
        matchType: "FWA",
        inferredMatchType: false,
      }),
      liveWar: {
        startTime: toClashApiTime("2026-05-14T18:00:00.000Z"),
        warId: 2002,
        opponent: { tag: "#NEWOPP" },
        state: "preparation",
      },
    }).cocService;
    configureActiveChecklistChronology();
    const projectionResolver = makeSafeChecklistProjectionResolver();

    const basesState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
      pointsEstimateResolver: projectionResolver,
    });

    expect(basesState.rows[0].compactCopyLine).toBe(
      "A | 🔘 | ❌ Bases not checked",
    );
    expect(projectionResolver.resolveMatchup).not.toHaveBeenCalled();
  });

  it("fails closed when the live war has the same start but a different opponent", async () => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: startTime,
        prepStartTimeIso: "2026-05-12T18:00:00.000Z",
        opponentTag: "#OLDOPP",
        matchType: "FWA",
        inferredMatchType: false,
      }),
      liveWar: {
        startTime: toClashApiTime(startTime),
        warId: 1001,
        opponent: { tag: "#NEWOPP" },
        state: "preparation",
      },
    }).cocService;
    configureActiveChecklistChronology();
    const projectionResolver = makeSafeChecklistProjectionResolver();

    const basesState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
      pointsEstimateResolver: projectionResolver,
    });

    expect(basesState.rows[0].compactCopyLine).toBe(
      "A | 🔘 | ❌ Bases not checked",
    );
    expect(projectionResolver.resolveMatchup).not.toHaveBeenCalled();
  });

  it("fails closed when start and opponent match but persisted and live war IDs conflict", async () => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: startTime,
        prepStartTimeIso: "2026-05-12T18:00:00.000Z",
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: false,
      }),
      liveWar: {
        startTime: toClashApiTime(startTime),
        warId: 2002,
        opponent: { tag: "#OPP1" },
        state: "preparation",
      },
    }).cocService;
    configureActiveChecklistChronology();
    const projectionResolver = makeSafeChecklistProjectionResolver();

    const basesState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
      pointsEstimateResolver: projectionResolver,
    });

    expect(basesState.rows[0].compactCopyLine).toBe(
      "A | 🔘 | ❌ Bases not checked",
    );
    expect(projectionResolver.resolveMatchup).not.toHaveBeenCalled();
  });

  it("does not resolve sync or points projection after a confirmed outcome", async () => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: startTime,
        prepStartTimeIso: "2026-05-12T18:00:00.000Z",
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: false,
        outcome: "WIN",
      }),
      liveWar: makeLiveWarSnapshot({
        startTimeIso: startTime,
        opponentTag: "#OPP1",
        warId: 1001,
      }),
    }).cocService;
    configureActiveChecklistChronology();
    const projectionResolver = makeSafeChecklistProjectionResolver();
    const activeSyncResolver = {
      resolveActiveWarSyncFromCanonicalCycle: vi.fn(),
    };

    const basesState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
      pointsEstimateResolver: projectionResolver,
      activeWarSyncResolution: activeSyncResolver,
    });

    expect(basesState.rows[0].compactCopyLine).toBe(
      "A | 🟢 | ❌ Bases not checked",
    );
    expect(activeSyncResolver.resolveActiveWarSyncFromCanonicalCycle).not.toHaveBeenCalled();
    expect(projectionResolver.resolveMatchup).not.toHaveBeenCalled();
  });

  it("fails closed when active chronology cannot resolve a checklist sync", async () => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        prepStartTimeIso: "2026-05-12T18:00:00.000Z",
        startTimeIso: startTime,
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: false,
      }),
      liveWar: makeLiveWarSnapshot({
        startTimeIso: startTime,
        opponentTag: "#OPP1",
        warId: 1001,
      }),
    }).cocService;
    prismaMock.scheduledSyncPost.findMany.mockResolvedValue([
      {
        id: "sync-102",
        syncTime: new Date("2026-05-12T18:00:00.000Z"),
        status: "POSTED",
      },
    ]);

    const projectionResolver = { resolveMatchup: vi.fn() };
    const mailState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
      pointsEstimateResolver: projectionResolver,
    });
    const basesState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
      pointsEstimateResolver: projectionResolver,
    });

    expect(mailState.rows[0].compactCopyLine).toMatch(
      / \| 🔘 \| A vs `Opponent` \(`#OPP1`\)$/,
    );
    expect(mailState.rows[0].outcome).toBe("UNKNOWN");
    expect(basesState.rows[0].compactCopyLine).toBe(
      "A | 🔘 | ❌ Bases not checked",
    );
    expect(projectionResolver.resolveMatchup).not.toHaveBeenCalled();
  });

  it("rejects a same-war points sync that conflicts with active chronology", async () => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        prepStartTimeIso: "2026-05-12T18:00:00.000Z",
        startTimeIso: startTime,
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: false,
      }),
      liveWar: makeLiveWarSnapshot({
        startTimeIso: startTime,
        opponentTag: "#OPP1",
        warId: 1001,
      }),
      persistedSyncRows: [
        makePersistedSyncRow({
          startTimeIso: startTime,
          warId: 1001,
          opponentTag: "#OPP1",
          syncNum: 101,
        }),
      ],
    }).cocService;
    prismaMock.syncCycle.findMany.mockResolvedValue([
      {
        guildId: "guild-1",
        syncNumber: 101,
        syncTime: new Date("2026-05-11T18:00:00.000Z"),
        resolutionSource: "ACTIVE_WAR_CONFIRMED",
      },
    ] as any);
    prismaMock.scheduledSyncPost.findMany.mockResolvedValue([
      {
        id: "sync-102",
        syncTime: new Date("2026-05-12T18:00:00.000Z"),
        status: "POSTED",
      },
    ]);

    const projectionResolver = { resolveMatchup: vi.fn() };
    const mailState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
      pointsEstimateResolver: projectionResolver,
    });
    const basesState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
      pointsEstimateResolver: projectionResolver,
    });

    expect(mailState.rows[0].compactCopyLine).toMatch(
      / \| 🔘 \| A vs `Opponent` \(`#OPP1`\)$/,
    );
    expect(mailState.rows[0].outcome).toBe("UNKNOWN");
    expect(basesState.rows[0].compactCopyLine).toBe(
      "A | 🔘 | ❌ Bases not checked",
    );
    expect(projectionResolver.resolveMatchup).not.toHaveBeenCalled();
  });

  it.each([
    ["FWA", "WIN", "🟢"],
    ["BL", null, "⚫"],
    ["MM", null, "⚪"],
  ] as const)(
    "keeps confirmed %s emoji-only without an inference warning in Mail and Bases",
    async (matchType, outcome, emoji) => {
      const startTime = "2026-05-13T18:00:00.000Z";
      const cocService = configureSingleClanChecklistScenario({
        currentWar: makeCurrentWarRow({
          clanTag: "#PYPY",
          warId: 1001,
          startTimeIso: startTime,
          opponentTag: "#OPP1",
          matchType,
          inferredMatchType: false,
          outcome,
        }),
        liveWar: makeLiveWarSnapshot({ startTimeIso: startTime, opponentTag: "#OPP1" }),
      }).cocService;

      const mailState = await buildFwaMatchChecklistRenderStateForGuild({
        cocService,
        guildId: "guild-1",
        client: {} as any,
        viewType: "Mail",
      });
      const basesState = await buildFwaMatchChecklistRenderStateForGuild({
        cocService,
        guildId: "guild-1",
        client: {} as any,
        viewType: "Bases",
      });

      expect(mailState.rows[0].compactCopyLine).toBe(
        `📬 | ${emoji} | A vs \`Opponent\` (\`#OPP1\`)`,
      );
      expect(basesState.rows[0].compactCopyLine).toBe(
        `A | ${emoji} | ❌ Bases not checked`,
      );
      expect(mailState.rows[0].matchStateInferred).toBe(false);
      expect(basesState.rows[0].matchStateInferred).toBe(false);
    },
  );

  it("uses exact-war mail confirmation to remove stale inferred checklist warnings", async () => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: startTime,
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: true,
        outcome: "WIN",
      }),
      liveWar: makeLiveWarSnapshot({
        startTimeIso: startTime,
        opponentTag: "#OPP1",
      }),
      persistedSyncRows: [
        makePersistedSyncRow({
          startTimeIso: startTime,
          opponentTag: "#OPP1",
          lastKnownMatchType: "FWA",
          lastKnownOutcome: "WIN",
          outcome: "WIN",
          confirmedByClanMail: true,
        }),
      ],
    }).cocService;

    const mailState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
    });
    const basesState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
    });

    expect(mailState.rows[0].compactCopyLine).toBe(
      "📬 | 🟢 | A vs `Opponent` (`#OPP1`)",
    );
    expect(basesState.rows[0].compactCopyLine).toBe(
      "A | 🟢 | ❌ Bases not checked",
    );
    expect(mailState.rows[0].matchStateInferred).toBe(false);
    expect(basesState.rows[0].matchStateInferred).toBe(false);
  });

  it("rejects prior-war or prior-opponent persisted projection evidence", async () => {
    const currentStartTime = "2026-05-13T18:00:00.000Z";
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: currentStartTime,
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: true,
      }),
      liveWar: makeLiveWarSnapshot({ startTimeIso: currentStartTime, opponentTag: "#OPP1" }),
      persistedSyncRows: [
        makePersistedSyncRow({
          startTimeIso: "2026-05-12T18:00:00.000Z",
          opponentTag: "#OLDOPP",
          outcome: "WIN",
          confirmedByClanMail: true,
        }),
      ],
    }).cocService;

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
    });

    expect(state.rows[0].compactCopyLine).toBe(
      "📬 | 🔘 | A vs `Opponent` (`#OPP1`) ⚠️",
    );

    const basesState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
    });
    expect(basesState.rows[0].compactCopyLine).toBe(
      "A | 🔘 | ❌ Bases not checked ⚠️",
    );
  });

  it("uses exact live-war identity to recover a stale notInWar row in Mail and Bases", async () => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: startTime,
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: true,
        state: "notInWar",
      }),
      liveWar: makeLiveWarSnapshot({
        startTimeIso: startTime,
        opponentTag: "#OPP1",
        opponentName: "Opponent",
        state: "preparation",
      }),
      persistedSyncRows: [
        makePersistedSyncRow({
          startTimeIso: startTime,
          outcome: "WIN",
          lastKnownOutcome: "WIN",
        }),
      ],
    }).cocService;

    const mailState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
    });
    const basesState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
    });

    expect(mailState.rows[0].compactCopyLine).toBe(
      "📬 | 🟢 | A vs `Opponent` (`#OPP1`) ⚠️",
    );
    expect(basesState.rows[0].compactCopyLine).toBe(
      "A | 🟢 | ❌ Bases not checked ⚠️",
    );
    expect(basesState.rows[0].basesStatus).toBe("not_checked");
  });

  it("loads sync evidence for the projected live identity in both checklist views", async () => {
    const oldStartTime = new Date("2026-09-08T18:00:00.000Z");
    const newStartTime = "2026-09-09T18:00:00.000Z";
    const staleCurrentWar = {
      clanTag: "#PYPY",
      warId: 1000,
      prepStartTime: new Date("2026-09-07T18:00:00.000Z"),
      startTime: oldStartTime,
      endTime: new Date("2026-09-09T18:00:00.000Z"),
      opponentTag: "#OLDOPP",
      opponentName: "Old Opponent",
      clanName: "Alpha",
      matchType: "BL",
      inferredMatchType: false,
      outcome: null,
      state: "notInWar",
    };
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([staleCurrentWar]);
    prismaMock.clanPointsSync.findMany.mockResolvedValue([
      makePersistedSyncRow({
        startTimeIso: newStartTime,
        opponentTag: "#NEWOPP",
        warId: 1001,
        outcome: "WIN",
        lastKnownOutcome: "WIN",
      }),
    ]);
    const cocService = {
      getCurrentWar: vi.fn().mockResolvedValue(
        makeLiveWarSnapshot({
          startTimeIso: newStartTime,
          opponentTag: "#NEWOPP",
          opponentName: "New Opponent",
          state: "preparation",
          warId: 1001,
        }),
      ),
    } as any;

    const mailState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
    });
    const basesState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
    });

    expect(mailState.rows[0].compactCopyLine).toContain("#NEWOPP");
    expect(mailState.rows[0].compactCopyLine).toContain("⚠️");
    expect(basesState.rows[0].matchType).toBe("FWA");
    expect(prismaMock.currentWar.upsert).not.toHaveBeenCalled();
    expect(prismaMock.clanPointsSync.findMany).toHaveBeenCalledTimes(2);
  });

  it("does not upsert CurrentWar when persisted and live identity metadata are identical", async () => {
    const startTime = new Date("2026-09-09T18:00:00.000Z");
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:rr:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1001,
        prepStartTime: new Date("2026-09-08T18:00:00.000Z"),
        startTime,
        endTime: new Date("2026-09-10T18:00:00.000Z"),
        opponentTag: "#OPP1",
        opponentName: "Opponent",
        clanName: "Alpha",
        matchType: "FWA",
        inferredMatchType: true,
        outcome: "WIN",
        state: "preparation",
      },
    ]);
    const cocService = {
      getCurrentWar: vi.fn().mockResolvedValue(
        makeLiveWarSnapshot({
          startTimeIso: startTime.toISOString(),
          opponentTag: "#OPP1",
          opponentName: "Opponent",
          state: "preparation",
        }),
      ),
    } as any;

    await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
    });

    expect(prismaMock.currentWar.upsert).not.toHaveBeenCalled();
  });

  it("keeps a genuinely inactive notInWar clan skipped", async () => {
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: "2026-05-13T18:00:00.000Z",
        opponentTag: "#OPP1",
        state: "notInWar",
      }),
      liveWar: makeLiveWarSnapshot({
        startTimeIso: "2026-05-13T18:00:00.000Z",
        opponentTag: "#OPP1",
        state: "notInWar",
      }),
    }).cocService;

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Bases",
    });

    expect(state.rows[0].compactCopyLine).toBe("A | 🔘 | Skipped this sync 😴");
    expect(state.rows[0].basesStatus).toBe("skipped");
  });

  it("removes the inferred warning after CurrentWar confirmation", async () => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const currentWar = makeCurrentWarRow({
      clanTag: "#PYPY",
      warId: 1001,
      startTimeIso: startTime,
      opponentTag: "#OPP1",
      matchType: "FWA",
      inferredMatchType: true,
      outcome: null,
    });
    const cocService = configureSingleClanChecklistScenario({
      currentWar,
      liveWar: makeLiveWarSnapshot({ startTimeIso: startTime, opponentTag: "#OPP1" }),
      persistedSyncRows: [makePersistedSyncRow({ startTimeIso: startTime, outcome: "WIN" })],
    }).cocService;

    const inferredState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
    });
    expect(inferredState.rows[0].compactCopyLine).toContain("⚠️");

    currentWar.inferredMatchType = false;
    currentWar.outcome = "WIN";
    const confirmedState = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
    });
    expect(confirmedState.rows[0].compactCopyLine).toBe(
      "📬 | 🟢 | A vs `Opponent` (`#OPP1`)",
    );
  });

  it("preserves only the null Mail lookup among eight active clans", async () => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const clanTags = ["#PYPY", "#PYPL", "#PYLQ", "#PYLG", "#PYLR", "#PYLJ", "#PYLU", "#PYLV"];
    const trackedClans = clanTags.map((tag, index) => ({
      tag,
      clanBadge: `<:rr:111${index}>`,
      name: `Clan ${index}`,
      shortName: `C${index}`,
    }));
    const currentWars = trackedClans.map((clan, index) =>
      makeCurrentWarRow({
        clanTag: clan.tag,
        warId: 1000 + index,
        startTimeIso: startTime,
        opponentTag: `#OPP${index}`,
        matchType: "FWA",
        inferredMatchType: true,
      }),
    );
    const previousRows = currentWars.map((war, index) =>
      makePreviousMailChecklistRow({
        clanTag: war.clanTag,
        warId: war.warId,
        startTimeIso: startTime,
        opponentTag: war.opponentTag,
        badgeEmojiId: `111${index}`,
      }),
    );
    prismaMock.trackedClan.findMany.mockResolvedValue(trackedClans);
    prismaMock.currentWar.findMany.mockResolvedValue(currentWars);
    prismaMock.clanPointsSync.findMany.mockResolvedValue([]);
    const failedTag = trackedClans[3].tag;
    const cocService = {
      getCurrentWar: vi.fn().mockImplementation(async (clanTag: string) => {
        if (clanTag === failedTag) return null;
        const index = trackedClans.findIndex((clan) => clan.tag === clanTag);
        return makeLiveWarSnapshot({
          startTimeIso: startTime,
          opponentTag: `#OPP${index}`,
          warId: 1000 + index,
        });
      }),
    } as any;

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
      syncMessageId: "sync-1",
      previousRows,
      previousSyncIdentity: "sync-1",
    });

    expect(cocService.getCurrentWar).toHaveBeenCalledTimes(8);
    expect(state.rows[3]).toEqual(previousRows[3]);
    expect(state.rows.slice(0, 3).concat(state.rows.slice(4)).every((row) => row.opponentTag !== "-")).toBe(true);
  });

  it("retains all known Mail rows when every live lookup returns null", async () => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const clanTags = ["#PQPQ", "#PQPL", "#PQLQ", "#PQLG", "#PQLR", "#PQLJ", "#PQLU", "#PQLV"];
    const trackedClans = clanTags.map((tag, index) => ({
      tag,
      clanBadge: `<:rr:222${index}>`,
      name: `Clan ${index}`,
      shortName: `C${index}`,
    }));
    const currentWars = trackedClans.map((clan, index) =>
      makeCurrentWarRow({
        clanTag: clan.tag,
        warId: 2000 + index,
        startTimeIso: startTime,
        opponentTag: `#OPP${index}`,
        matchType: "FWA",
        inferredMatchType: true,
      }),
    );
    const previousRows = currentWars.map((war, index) =>
      makePreviousMailChecklistRow({
        clanTag: war.clanTag,
        warId: war.warId,
        startTimeIso: startTime,
        opponentTag: war.opponentTag,
        badgeEmojiId: `222${index}`,
      }),
    );
    prismaMock.trackedClan.findMany.mockResolvedValue(trackedClans);
    prismaMock.currentWar.findMany.mockResolvedValue(currentWars);
    prismaMock.clanPointsSync.findMany.mockResolvedValue([]);
    const cocService = {
      getCurrentWar: vi.fn().mockResolvedValue(null),
    } as any;

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
      syncMessageId: "sync-1",
      previousRows,
      previousSyncIdentity: "sync-1",
    });

    expect(cocService.getCurrentWar).toHaveBeenCalledTimes(8);
    expect(state.rows).toEqual(previousRows);
  });

  it("does not preserve a Mail row when CurrentWar has moved to a different war", async () => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const currentWar = makeCurrentWarRow({
      clanTag: "#PYPY",
      warId: 2002,
      startTimeIso: startTime,
      opponentTag: "#OPP2",
      matchType: "FWA",
      inferredMatchType: true,
    });
    const cocService = configureSingleClanChecklistScenario({
      currentWar,
      liveWar: null,
    }).cocService;
    cocService.getCurrentWar.mockResolvedValue(null);
    const previousRow = makePreviousMailChecklistRow({
      clanTag: "#PYPY",
      warId: 1001,
      startTimeIso: startTime,
      opponentTag: "#OPP1",
    });

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
      syncMessageId: "sync-1",
      previousRows: [previousRow],
      previousSyncIdentity: "sync-1",
    });

    expect(state.rows[0]).not.toEqual(previousRow);
    expect(state.rows[0].compactCopyLine).toContain("-");
  });

  it("preserves a Mail baseline when the live lookup rejects for the same active war and sync", async () => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const currentWar = makeCurrentWarRow({
      clanTag: "#PYPY",
      warId: 1001,
      startTimeIso: startTime,
      opponentTag: "#OPP1",
      matchType: "FWA",
      inferredMatchType: true,
      outcome: null,
    });
    const cocService = configureSingleClanChecklistScenario({
      currentWar,
      liveWar: null,
    }).cocService;
    cocService.getCurrentWar.mockRejectedValue(new Error("temporary CoC failure"));
    const previousRow = {
      clanTag: "#PYPY",
      compactCopyLine: "📭 | 🟢 | A vs `Opponent` (`#OPP1`) ⚠️",
      badgeEmojiId: "111",
      badgeEmojiName: "rr",
      badgeEmojiInline: "<:rr:111>",
      matchType: "FWA",
      matchStateInferred: true,
      outcome: "UNKNOWN",
      contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
      warId: 1001,
      opponentTag: "#OPP1",
      warStartTimeIso: startTime,
    } as any;

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
      syncMessageId: "sync-1",
      previousRows: [previousRow],
      previousSyncIdentity: "sync-1",
    });

    expect(state.rows[0]).toEqual(previousRow);
  });

  it("treats a cached null lookup as unavailable without refetching", async () => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: startTime,
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: true,
      }),
      liveWar: null,
    }).cocService;
    const previousRow = makePreviousMailChecklistRow({
      clanTag: "#PYPY",
      warId: 1001,
      startTimeIso: startTime,
      opponentTag: "#OPP1",
    });

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
      warLookupCache: new Map([["#PYPY", null]]),
      syncMessageId: "sync-1",
      previousRows: [previousRow],
      previousSyncIdentity: "sync-1",
    });

    expect(cocService.getCurrentWar).not.toHaveBeenCalled();
    expect(state.rows[0]).toEqual(previousRow);
  });

  it("preserves a legacy Mail row using exact context and sync identity only", async () => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: startTime,
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: true,
      }),
      liveWar: null,
    }).cocService;
    cocService.getCurrentWar.mockResolvedValue(null);
    const typedRow = makePreviousMailChecklistRow({
      clanTag: "#PYPY",
      warId: 1001,
      startTimeIso: startTime,
      opponentTag: "#OPP1",
    });
    const previousRow: any = { ...typedRow };
    delete previousRow.warId;
    delete previousRow.opponentTag;
    delete previousRow.warStartTimeIso;

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
      syncMessageId: "sync-1",
      previousRows: [previousRow],
      previousSyncIdentity: "sync-1",
    });

    expect(state.rows[0]).toEqual(previousRow);
  });

  it("rejects an unavailable lookup when the typed war start time differs", async () => {
    const currentStartTime = "2026-05-13T18:00:00.000Z";
    const previousRow = makePreviousMailChecklistRow({
      clanTag: "#PYPY",
      warId: 1001,
      startTimeIso: "2026-05-13T19:00:00.000Z",
      opponentTag: "#OPP1",
    });
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: currentStartTime,
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: true,
      }),
      liveWar: null,
    }).cocService;
    cocService.getCurrentWar.mockResolvedValue(null);

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
      syncMessageId: "sync-1",
      previousRows: [previousRow],
      previousSyncIdentity: "sync-1",
    });

    expect(state.rows[0]).not.toEqual(previousRow);
    expect(state.rows[0].opponentTag).not.toBe("#OPP1");
  });

  it("preserves an unavailable lookup when the typed war start time matches", async () => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const previousRow = makePreviousMailChecklistRow({
      clanTag: "#PYPY",
      warId: 1001,
      startTimeIso: startTime,
      opponentTag: "#OPP1",
    });
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: startTime,
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: true,
      }),
      liveWar: null,
    }).cocService;
    cocService.getCurrentWar.mockResolvedValue(null);

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
      syncMessageId: "sync-1",
      previousRows: [previousRow],
      previousSyncIdentity: "sync-1",
    });

    expect(state.rows[0]).toEqual(previousRow);
  });

  it("rejects an invalid typed war start time during unavailable lookup preservation", async () => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const previousRow = makePreviousMailChecklistRow({
      clanTag: "#PYPY",
      warId: 1001,
      startTimeIso: "not-a-timestamp",
      opponentTag: "#OPP1",
    });
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: startTime,
        opponentTag: "#OPP1",
        matchType: "FWA",
        inferredMatchType: true,
      }),
      liveWar: null,
    }).cocService;
    cocService.getCurrentWar.mockResolvedValue(null);

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
      syncMessageId: "sync-1",
      previousRows: [previousRow],
      previousSyncIdentity: "sync-1",
    });

    expect(state.rows[0]).not.toEqual(previousRow);
    expect(state.rows[0].opponentTag).not.toBe("#OPP1");
  });

  it("does not preserve a Mail baseline for an explicit successful notInWar response", async () => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: startTime,
        opponentTag: "#OPP1",
        state: "preparation",
      }),
      liveWar: makeLiveWarSnapshot({
        startTimeIso: startTime,
        opponentTag: "#OPP1",
        state: "notInWar",
      }),
    }).cocService;
    const previousRow = {
      clanTag: "#PYPY",
      compactCopyLine: "📭 | 🟢 | A vs `Opponent` (`#OPP1`)",
      badgeEmojiId: "111",
      badgeEmojiName: "rr",
      badgeEmojiInline: "<:rr:111>",
      contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
    } as any;

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
      syncMessageId: "sync-1",
      previousRows: [previousRow],
      previousSyncIdentity: "sync-1",
    });

    expect(state.rows[0]).not.toEqual(previousRow);
    expect(state.rows[0].compactCopyLine).toContain("-");
  });

  it("persists typed identity on a newly resolved Mail row", async () => {
    const startTime = "2026-05-13T18:00:00.000Z";
    const cocService = configureSingleClanChecklistScenario({
      currentWar: makeCurrentWarRow({
        clanTag: "#PYPY",
        warId: 1001,
        startTimeIso: startTime,
        opponentTag: "#OPP1",
        matchType: "FWA",
      }),
      liveWar: makeLiveWarSnapshot({
        startTimeIso: startTime,
        opponentTag: "#OPP1",
        warId: 1001,
      }),
    }).cocService;

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
    });

    expect(state.rows[0]).toMatchObject({
      warId: 1001,
      opponentTag: "OPP1",
      warStartTimeIso: startTime,
      matchType: "FWA",
    });
  });
});

describe("FWA checklist sync number identity", () => {
  const syncTime = new Date("2026-06-13T18:00:00.000Z");
  const schedule = { id: "schedule-1", syncTime };
  const cycle = { syncNumber: 604, syncTime };
  const root = {
    guildId: "guild-1",
    featureType: "SYNC_TIME_POST",
    referenceId: null,
    metadata: {
      syncTimeIso: syncTime.toISOString(),
      syncEpochSeconds: syncTime.getTime() / 1000,
      roleId: "role-1",
      clans: [{
        code: "rr",
        clanTag: "#PYPY",
        clanName: "Rocky Road",
        emojiId: "111",
        emojiName: "rr",
        emojiInline: "<:rr:111>",
      }],
      dashboardClaimsOnly: true,
    },
  };

  beforeEach(() => {
    prismaMock.scheduledSyncPost.findMany.mockReset();
    prismaMock.syncCycle.findMany.mockReset();
    prismaMock.trackedMessage.findUnique.mockReset().mockResolvedValue(null);
  });

  it("resolves the legacy exact published message and linked cycle", async () => {
    prismaMock.scheduledSyncPost.findMany.mockResolvedValue([schedule]);
    prismaMock.syncCycle.findMany.mockResolvedValue([cycle]);

    await expect(resolveFwaChecklistSyncNumberByMessageId("guild-1", "discord-message-1"))
      .resolves.toBe(604);
    expect(prismaMock.scheduledSyncPost.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { guildId: "guild-1", publishedMessageId: "discord-message-1" },
      take: 2,
    }));
    expect(prismaMock.syncCycle.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { guildId: "guild-1", scheduledSyncPostId: "schedule-1" },
      take: 2,
    }));
  });

  it("renders Mail from a persisted announcement root without a timed readiness post", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.trackedMessage.findUnique.mockResolvedValue(root);
    prismaMock.scheduledSyncPost.findMany.mockImplementation(async ({ where }) =>
      where.guildId === "guild-1" && where.syncTime?.getTime() === syncTime.getTime()
        ? [schedule] : [],
    );
    prismaMock.syncCycle.findMany.mockImplementation(async ({ where }) =>
      where.guildId === "guild-1" && where.scheduledSyncPostId === schedule.id
        ? [cycle] : [],
    );

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: {} as any,
      guildId: "guild-1",
      client: {} as any,
      viewType: "Mail",
      syncMessageId: "announcement-root",
    });
    expect(state).toMatchObject({ referenceId: "announcement-root", syncNumber: 604 });

    const send = vi.fn().mockResolvedValue({ id: "mail-message", react: vi.fn() });
    const persist = vi.spyOn(trackedMessageService, "createFwaMatchChecklistTrackedMessage")
      .mockResolvedValue();
    const applyRefresh = vi.spyOn(trackedMessageService, "refreshFwaMatchChecklistMessage")
      .mockResolvedValue(true);
    try {
      await publishFwaMatchChecklistMessageToChannel({
        guildId: "guild-1", channelId: "checklist-channel", channel: { send },
        viewType: "Mail", rows: state.rows, scopeKey: state.scopeKey,
        checkedClanTags: state.checkedClanTags, referenceId: state.referenceId,
        syncNumber: state.syncNumber, createdByUserId: "system",
      });
      expect(send).toHaveBeenCalledWith(expect.objectContaining({
        content: expect.stringContaining("# Clan Mail Checklist"),
      }));
      expect(persist).toHaveBeenCalledWith(expect.objectContaining({ referenceId: "announcement-root" }));

      prismaMock.trackedMessage.findUnique.mockImplementation(async ({ where }) =>
        where.messageId === "mail-message"
          ? { status: "ACTIVE", referenceId: "announcement-root", metadata: { kind: "mail_checklist" } }
          : where.messageId === "announcement-root" ? root : null,
      );
      const message = { id: "mail-message" };
      await handleFwaMatchChecklistRefreshButton({
        customId: "fwa-match-checklist-refresh", guildId: "guild-1", message,
        client: {}, deferUpdate: vi.fn(), followUp: vi.fn(),
      } as any);
      expect(applyRefresh).toHaveBeenCalledWith(
        message, null, expect.objectContaining({ syncNumber: 604 }),
      );
    } finally {
      applyRefresh.mockRestore();
      persist.mockRestore();
    }
  });

  it("omits missing, conflicting, non-root, foreign-guild, and invalid sync links", async () => {
    prismaMock.scheduledSyncPost.findMany.mockResolvedValue([]);
    await expect(resolveFwaChecklistSyncNumberByMessageId("guild-1", "missing")).resolves.toBeNull();

    prismaMock.scheduledSyncPost.findMany.mockResolvedValue([schedule]);
    prismaMock.syncCycle.findMany.mockResolvedValue([cycle, { ...cycle, syncNumber: 605 }]);
    await expect(resolveFwaChecklistSyncNumberByMessageId("guild-1", "ambiguous")).resolves.toBeNull();

    prismaMock.syncCycle.findMany.mockResolvedValue([cycle]);
    prismaMock.trackedMessage.findUnique.mockResolvedValue({ ...root, guildId: "guild-2" });
    await expect(resolveFwaChecklistSyncNumberByMessageId("guild-1", "foreign")).resolves.toBeNull();

    prismaMock.scheduledSyncPost.findMany.mockResolvedValue([]);
    prismaMock.trackedMessage.findUnique.mockResolvedValue({ ...root, referenceId: "announcement-root" });
    await expect(resolveFwaChecklistSyncNumberByMessageId("guild-1", "spin-status")).resolves.toBeNull();

    prismaMock.trackedMessage.findUnique.mockResolvedValue({
      ...root, metadata: { ...root.metadata, syncEpochSeconds: root.metadata.syncEpochSeconds + 1 },
    });
    await expect(resolveFwaChecklistSyncNumberByMessageId("guild-1", "invalid-root")).resolves.toBeNull();

    prismaMock.trackedMessage.findUnique.mockResolvedValue(root);
    prismaMock.scheduledSyncPost.findMany
      .mockResolvedValueOnce([{ ...schedule, id: "conflicting-legacy-schedule" }])
      .mockResolvedValueOnce([schedule]);
    await expect(resolveFwaChecklistSyncNumberByMessageId("guild-1", "link-conflict")).resolves.toBeNull();

    prismaMock.scheduledSyncPost.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([schedule]);
    prismaMock.syncCycle.findMany.mockResolvedValueOnce([
      { ...cycle, syncTime: new Date(syncTime.getTime() + 1000) },
    ]);
    await expect(resolveFwaChecklistSyncNumberByMessageId("guild-1", "boundary-conflict")).resolves.toBeNull();
  });
});
