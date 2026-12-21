import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  $transaction: vi.fn(),
    $executeRaw: vi.fn(),
  trackedMessage: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    findFirst: vi.fn(),
    upsert: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    create: vi.fn(),
  },
  trackedClan: {
    findMany: vi.fn(),
  },
  currentWar: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
  },
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

function matchesTrackedMessageCasMetadata(args: any, currentMetadata: unknown): boolean {
  const metadataFilter = args?.where?.metadata;
  if (
    !metadataFilter ||
    !Object.prototype.hasOwnProperty.call(metadataFilter, "equals")
  ) {
    throw new Error("CAS mock requires where.metadata.equals");
  }
  return JSON.stringify(metadataFilter.equals) === JSON.stringify(currentMetadata);
}

import messageReactionAdd from "../src/listeners/messageReactionAdd";
import messageReactionRemove from "../src/listeners/messageReactionRemove";
import {
  TRACKED_MESSAGE_FEATURE_TYPE,
  TRACKED_MESSAGE_STATUS,
  buildFwaMatchCompactCopyLine,
  buildFwaMatchChecklistContent,
  buildFwaMatchChecklistPublicationClaimKey,
  buildFwaMatchChecklistMessageContent,
  findLatestFwaMatchChecklistCheckedClanTags,
  normalizeFwaMatchChecklistKind,
  trackedMessageService,
} from "../src/services/TrackedMessageService";
import { repWorkActivityService } from "../src/services/RepWorkActivityService";
import { fwaAccountabilityNotificationService } from "../src/services/FwaAccountabilityNotificationService";
import {
  addFwaMatchChecklistReactionsForTest,
  buildFwaMatchChecklistRowsFromCopyView,
  buildFwaMatchChecklistTrackedMessageInput,
} from "../src/commands/Fwa";

function mockBasesCompletionTransition(params: { checked?: boolean; completionActorUserId?: string | null }) {
  return {
    persisted: true,
    messageId: "completion-test",
    transition: params.checked ? "COMMITTED" : "CLEARED",
    committedByUserId: params.checked ? params.completionActorUserId ?? null : null,
  } as const;
}

function mockBasesCompletionFailure() {
  return {
    persisted: false,
    messageId: "completion-test",
    transition: "FAILED",
    committedByUserId: null,
  } as const;
}

function makeTrackedChecklistRow() {
  const rows = buildFwaMatchChecklistRowsFromCopyView({
    orderedTags: ["RR", "TWC"],
    copyText:
      "📬 | 🟢 | ☐ | RR vs `Bravo` (`#B1`)\n📭 | 🔴 | ☐ | TWC vs `Delta` (`#D2`)",
    badgeByTag: new Map([
      ["RR", "<:rr:111>"],
      ["TWC", "<:twc:222>"],
    ]),
  });
  return {
    id: "tracked-1",
    guildId: "guild-1",
    channelId: "channel-1",
    messageId: "checklist-message-1",
    featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
    status: TRACKED_MESSAGE_STATUS.ACTIVE,
    referenceId: null,
    clanTag: null,
    expiresAt: null,
    metadata: {
      createdByUserId: "user-1",
      createdAtIso: "2026-05-13T00:00:00.000Z",
      scopeKey: "fwa_match_checklist|guild=guild-1|clan=all|rows=rr|twc",
      checkedClanTags: [],
      rows,
    },
  };
}

function makeTrackedChecklistRowWithState(checkedClanTags: string[]) {
  const row = makeTrackedChecklistRow();
  return {
    ...row,
    metadata: {
      ...row.metadata,
      checkedClanTags,
    },
  };
}

function makeDegradedMailChecklistRowWithState(checkedClanTags: string[]) {
  const row = makeTrackedChecklistRow();
  return {
    ...row,
    referenceId: "old-sync",
    metadata: {
      ...row.metadata,
      kind: "mail_checklist",
      referenceId: "old-sync",
      checkedClanTags,
      rows: [
        {
          clanTag: "#PYPY",
          compactCopyLine: "📭 | 🟢 | ☐ | A vs `Opponent` (`#OPP1`) ⚠️",
          badgeEmojiId: "111",
          badgeEmojiName: "rr",
          badgeEmojiInline: "<:rr:111>",
          matchType: "FWA",
          matchStateInferred: true,
          outcome: "UNKNOWN",
          contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
          warId: 1001,
          opponentTag: "#OPP1",
          warStartTimeIso: "2026-05-13T18:00:00.000Z",
        },
      ],
    },
  };
}

async function runConcurrentBasesCompletionRace(actors: string[]) {
  let row: any = null;
  let createCalls = 0;
  let releaseCreateBarrier!: () => void;
  const createBarrier = new Promise<void>((resolve) => {
    releaseCreateBarrier = resolve;
  });
  prismaMock.trackedMessage.findUnique.mockImplementation(async () => row);
  prismaMock.trackedMessage.create.mockImplementation(async ({ data }: any) => {
    createCalls += 1;
    if (createCalls === 2) releaseCreateBarrier();
    await createBarrier;
    if (row) throw Object.assign(new Error("unique completion"), { code: "P2002" });
    row = {
      id: "bases-completion-race-1",
      ...data,
      createdAt: new Date("2026-06-13T18:00:00.000Z"),
      expiresAt: null,
    };
    return row;
  });
  const input = (actorUserId: string) => ({
    guildId: "guild-1",
    channelId: "channel-1",
    createdByUserId: actorUserId,
    completionActorUserId: actorUserId,
    clanTag: "#PYPY",
    checked: true,
    warId: 1001,
    warStartTime: new Date("2026-06-13T18:00:00.000Z"),
    opponentTag: "#0PPY",
  });
  const results = await Promise.all(
    actors.map((actorUserId) =>
      trackedMessageService.setFwaMatchChecklistBasesCompletion(input(actorUserId)),
    ),
  );
  return { results, row };
}

function makeBasesTrackedChecklistRow() {
  return {
    id: "tracked-bases-1",
    guildId: "guild-1",
    channelId: "channel-1",
    messageId: "bases-message-1",
    featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
    status: TRACKED_MESSAGE_STATUS.ACTIVE,
    referenceId: "sync-message-1",
    clanTag: "#PYPY",
    expiresAt: new Date("2030-06-13T22:00:00.000Z"),
    createdAt: new Date("2026-06-13T17:00:00.000Z"),
    metadata: {
      kind: "bases_checklist",
      createdByUserId: "user-1",
      createdAtIso: "2026-06-13T17:00:00.000Z",
      scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=alpha",
      checkedClanTags: [],
      rows: [
        {
          clanTag: "#PYPY",
          compactCopyLine: "Alpha | ⚫ | ❌ Bases not checked",
          badgeEmojiId: "111",
          badgeEmojiName: "alpha",
          badgeEmojiInline: "<:alpha:111>",
          warId: 1001,
          opponentTag: "#OPP1",
          warStartTimeIso: "2026-06-13T18:00:00.000Z",
          detailLines: null,
        },
      ],
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "bases-message-1",
      clanTag: "#PYPY",
      warId: 1001,
      opponentTag: "#OPP1",
      warStartTimeIso: "2026-06-13T18:00:00.000Z",
    },
  };
}

function makeManualBasesTrackedChecklistRow() {
  const tracked = makeBasesTrackedChecklistRow();
  return {
    ...tracked,
    referenceId: null,
    metadata: {
      ...tracked.metadata,
      referenceId: null,
      rows: tracked.metadata.rows.map((row) => ({
        ...row,
        warId: null,
        opponentTag: null,
        warStartTimeIso: null,
      })),
      warId: null,
      opponentTag: null,
      warStartTimeIso: null,
    },
  };
}

function makeSkippedThenActiveBasesTrackedChecklistRow() {
  const active = makeBasesTrackedChecklistRow();
  return {
    ...active,
    metadata: {
      ...active.metadata,
      rows: [
        {
          ...active.metadata.rows[0],
          basesStatus: "skipped",
          compactCopyLine: "Alpha | 🔘 | Skipped this sync 😴",
          matchType: "UNKNOWN",
          warId: null,
          opponentTag: null,
          warStartTimeIso: null,
          contextKey: null,
        },
      ],
    },
  };
}

function makeUnscopedBaseSwapRow(params: {
  id: string;
  messageId: string;
  clanTag: string;
  createdAtIso: string;
}) {
  return {
    id: params.id,
    guildId: "guild-1",
    channelId: "channel-1",
    messageId: params.messageId,
    featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_BASE_SWAP,
    status: TRACKED_MESSAGE_STATUS.ACTIVE,
    referenceId: null,
    clanTag: params.clanTag,
    createdAt: new Date(params.createdAtIso),
    expiresAt: new Date("2026-06-30T00:00:00.000Z"),
    metadata: {
      clanName: "Alpha",
      createdByUserId: "user-1",
      createdAtIso: params.createdAtIso,
      swapReminder: false,
      entries: [
        {
          position: 1,
          playerTag: "#AAA111",
          playerName: "Alpha",
          discordUserId: null,
          townhallLevel: 17,
          section: "war_bases",
          acknowledged: false,
        },
      ],
      layoutLinks: [],
    },
  } as any;
}

describe("fwa checklist tracked messages", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    prismaMock.trackedMessage.findUnique.mockResolvedValue(null);
    prismaMock.$transaction.mockImplementation(async (callback: any) => callback({
      trackedMessage: {
        findMany: prismaMock.trackedMessage.findMany,
        updateMany: prismaMock.trackedMessage.updateMany,
        upsert: prismaMock.trackedMessage.upsert,
      },
      $executeRaw: prismaMock.$executeRaw,
    }));
    prismaMock.trackedMessage.findMany.mockResolvedValue([]);
    prismaMock.trackedMessage.findFirst.mockResolvedValue(null);
    prismaMock.trackedMessage.upsert.mockResolvedValue(undefined);
    prismaMock.trackedMessage.update.mockResolvedValue(undefined);
    prismaMock.trackedMessage.updateMany.mockImplementation(async (args: any) => {
      if (args?.where?.metadata) {
        matchesTrackedMessageCasMetadata(args, undefined);
      }
      if (args?.where?.metadata && args?.data?.metadata?.messageId) {
        await prismaMock.trackedMessage.update({
          where: { messageId: args.data.metadata.messageId },
          data: args.data,
        });
      }
      return { count: 1 };
    });
    prismaMock.trackedMessage.create.mockResolvedValue(undefined);
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.currentWar.findUnique.mockResolvedValue(null);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    vi.spyOn(trackedMessageService, "resolveLatestActiveSyncPost").mockResolvedValue({
      id: "sync-tracked-1",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "sync-message-1",
      referenceId: null,
      clanTag: null,
      createdAt: new Date("2026-05-13T16:55:00.000Z"),
      expiresAt: null,
      metadata: {} as any,
    } as any);
    vi.spyOn(trackedMessageService, "resolveLatestRelevantSyncPostForClanWar").mockResolvedValue(
      null as any,
    );
  });

  it("renders the deliberate unknown opponent sentinel without tag parentheses", () => {
    expect(
      buildFwaMatchCompactCopyLine({
        mailStatusEmoji: "\u{1F4ED}",
        checklist: true,
        checklistChecked: false,
        clanShortName: "A",
        clanName: "Alpha",
        opponentName: "-",
        opponentTag: "-",
        matchType: "UNKNOWN",
        outcome: null,
      }),
    ).toBe("\u{1F4ED} | \u{1F518} | \u{2610} | A vs `-`");
  });

  it("renders a known opponent tag with a missing name as a hyphen", () => {
    expect(
      buildFwaMatchCompactCopyLine({
        mailStatusEmoji: "\u{1F4ED}",
        clanShortName: "A",
        clanName: "Alpha",
        opponentName: "",
        opponentTag: "#OPP1",
        matchType: "FWA",
        outcome: "WIN",
      }),
    ).toBe("\u{1F4ED} | \u{1F7E2} | A vs `-` (`#OPP1`)");
  });

  it.each([
    ["FWA", null, "🔘"],
    ["BL", null, "⚫"],
    ["MM", null, "⚪"],
    ["UNKNOWN", null, "🔘"],
  ] as const)("renders match state as emoji-only compact copy", (matchType, outcome, emoji) => {
    expect(
      buildFwaMatchCompactCopyLine({
        mailStatusEmoji: "📭",
        checklist: true,
        clanShortName: "A",
        clanName: "Alpha",
        opponentName: "Opponent",
        opponentTag: "#OPP1",
        matchType,
        outcome,
      }),
    ).toBe(`📭 | ${emoji} | ☐ | A vs \`Opponent\` (\`#OPP1\`)`);
  });

  it("keeps confirmed FWA compact copy emoji-only", () => {
    expect(
      buildFwaMatchCompactCopyLine({
        mailStatusEmoji: "📬",
        clanShortName: "A",
        clanName: "Alpha",
        opponentName: "Opponent",
        opponentTag: "#OPP1",
        matchType: "FWA",
        outcome: "WIN",
      }),
    ).toBe("📬 | 🟢 | A vs `Opponent` (`#OPP1`)");
  });

  it("normalizes checklist kinds and keeps mail and bases claim keys separate", () => {
    expect(normalizeFwaMatchChecklistKind("mail")).toBe("mail_checklist");
    expect(normalizeFwaMatchChecklistKind("mail_checklist")).toBe("mail_checklist");
    expect(normalizeFwaMatchChecklistKind("bases")).toBe("bases_checklist");
    expect(normalizeFwaMatchChecklistKind("bases_checklist")).toBe("bases_checklist");

    const mailKey = buildFwaMatchChecklistPublicationClaimKey({
      guildId: "guild-1",
      syncMessageId: "sync-message-1",
      viewType: "Mail",
    });
    const basesKey = buildFwaMatchChecklistPublicationClaimKey({
      guildId: "guild-1",
      syncMessageId: "sync-message-1",
      viewType: "Bases",
    });

    expect(mailKey).toContain("kind=mail_checklist");
    expect(basesKey).toContain("kind=bases_checklist");
    expect(mailKey).not.toEqual(basesKey);
  });

  it("resolves the active sync post before falling back to the expired sync history", async () => {
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValueOnce({
      id: "active-sync-tracked",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "active-sync-message",
      referenceId: null,
      clanTag: null,
      createdAt: new Date("2026-06-10T00:00:00.000Z"),
      expiresAt: null,
      metadata: {} as any,
    } as any);

    await expect(
      trackedMessageService.resolveFwaBaseSwapSyncIdentityForClanWar({
        guildId: "guild-1",
        clanTag: "#PYPY",
        battleDayStart: new Date("2026-06-10T00:00:00.000Z"),
        prepStartTime: new Date("2026-06-09T18:00:00.000Z"),
      }),
    ).resolves.toEqual({
      syncMessageId: "active-sync-message",
      source: "active_sync_post",
    });
  });

  it("falls back to the expired sync post when no active sync exists", async () => {
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValueOnce(null);
    vi.mocked(
      trackedMessageService.resolveLatestRelevantSyncPostForClanWar,
    ).mockResolvedValueOnce("expired-sync-message");

    await expect(
      trackedMessageService.resolveFwaBaseSwapSyncIdentityForClanWar({
        guildId: "guild-1",
        clanTag: "#PYPY",
        battleDayStart: new Date("2026-06-10T00:00:00.000Z"),
        prepStartTime: new Date("2026-06-09T18:00:00.000Z"),
      }),
    ).resolves.toEqual({
      syncMessageId: "expired-sync-message",
      source: "expired_sync_post_fallback",
    });
  });

  it("repairs eligible unscoped base-swap rows by backfilling the resolved sync identity", async () => {
    prismaMock.trackedMessage.findMany.mockResolvedValueOnce([
      makeUnscopedBaseSwapRow({
        id: "tracked-base-swap-1",
        messageId: "base-swap-message-1",
        clanTag: "#PYPY",
        createdAtIso: "2026-06-10T00:30:00.000Z",
      }),
    ]);
    prismaMock.currentWar.findMany.mockResolvedValueOnce([
      {
        clanTag: "#PYPY",
        state: "battle",
        prepStartTime: new Date("2026-06-09T18:00:00.000Z"),
        startTime: new Date("2026-06-10T00:00:00.000Z"),
        endTime: new Date("2026-06-10T01:00:00.000Z"),
        updatedAt: new Date("2026-06-10T00:05:00.000Z"),
      },
    ]);
    prismaMock.trackedMessage.findUnique.mockResolvedValueOnce({
      id: "sync-row-1",
      messageId: "expired-sync-message",
      createdAt: new Date("2026-06-10T00:00:00.000Z"),
    });
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValueOnce(null);
    vi.mocked(
      trackedMessageService.resolveLatestRelevantSyncPostForClanWar,
    ).mockResolvedValueOnce("expired-sync-message");

    const summary = await trackedMessageService.repairUnscopedFwaBaseSwapSyncIdentity({
      guildId: "guild-1",
      apply: true,
      now: new Date("2026-06-10T02:00:00.000Z"),
    });

    expect(summary).toEqual(
      expect.objectContaining({
        guildId: "guild-1",
        scannedRows: 1,
        eligibleRows: 1,
        repairedRows: 1,
        skippedNoCurrentWar: 0,
        skippedNoSyncIdentity: 0,
        skippedInvalidMetadata: 0,
        skippedOutsideWindow: 0,
      }),
    );
    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "tracked-base-swap-1" },
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            syncMessageId: "expired-sync-message",
          }),
        }),
      }),
    );
  });

  it("checklist post gets clan badge reactions", async () => {
    const react = vi.fn().mockResolvedValue(undefined);
    await addFwaMatchChecklistReactionsForTest(
      { id: "message-1", react },
      makeTrackedChecklistRow().metadata.rows,
    );

    expect(react).toHaveBeenCalledWith("<:rr:111>");
    expect(react).toHaveBeenCalledWith("<:twc:222>");
  });

  it("builds checklist tracked message input with a non-null expiresAt", () => {
    const input = buildFwaMatchChecklistTrackedMessageInput({
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "message-1",
      clanTag: null,
      createdByUserId: "user-1",
      rows: makeTrackedChecklistRow().metadata.rows,
      createdAtIso: "2026-05-13T00:00:00.000Z",
    });

    expect(input.expiresAt).toBeInstanceOf(Date);
    expect(input.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(input.metadata.rows).toHaveLength(2);
  });

  it("marks an expired checklist as expired and does not mutate the content", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue({
      ...makeTrackedChecklistRow(),
      expiresAt: new Date("2020-01-01T00:00:00.000Z"),
    });

    const edit = vi.fn().mockResolvedValue(undefined);
    const message = {
      id: "checklist-message-1",
      reactions: {
        cache: new Map(),
      },
      edit,
    };

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any),
    ).resolves.toBe(false);

    expect(edit).not.toHaveBeenCalled();
    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "checklist-message-1" },
        data: expect.objectContaining({
          status: TRACKED_MESSAGE_STATUS.EXPIRED,
        }),
      }),
    );
  });

  it("extends checklist expiry when refresh computes a later prep-day expiry", async () => {
    const currentExpiresAt = new Date(Date.now() + 30 * 60 * 1000);
    const refreshedExpiresAt = new Date(Date.now() + 18 * 60 * 60 * 1000);
    prismaMock.trackedMessage.findUnique.mockResolvedValue({
      ...makeTrackedChecklistRow(),
      expiresAt: currentExpiresAt,
    });

    const edit = vi.fn().mockResolvedValue(undefined);
    const message = {
      id: "checklist-message-1",
      reactions: {
        cache: new Map(),
      },
      edit,
    };
    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
        expiresAt: refreshedExpiresAt,
      }),
    ).resolves.toBe(true);

    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "checklist-message-1" },
        data: expect.objectContaining({
          expiresAt: refreshedExpiresAt,
          metadata: expect.objectContaining({
            rows: expect.any(Array),
          }),
        }),
      }),
    );
  });

  it("extends checklist expiry from a sync-based fallback to the known war end", async () => {
    const currentExpiresAt = new Date(Date.now() + 48 * 60 * 60 * 1000);
    const refreshedExpiresAt = new Date(Date.now() + 49 * 60 * 60 * 1000);
    prismaMock.trackedMessage.findUnique.mockResolvedValue({
      ...makeTrackedChecklistRow(),
      expiresAt: currentExpiresAt,
    });

    const edit = vi.fn().mockResolvedValue(undefined);
    const message = {
      id: "checklist-message-1",
      reactions: {
        cache: new Map(),
      },
      edit,
    };
    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
        expiresAt: refreshedExpiresAt,
      }),
    ).resolves.toBe(true);

    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "checklist-message-1" },
        data: expect.objectContaining({
          expiresAt: refreshedExpiresAt,
        }),
      }),
    );
  });

  it("keeps the current expiry when stale current-war timing would otherwise suggest an older expiry", async () => {
    const currentExpiresAt = new Date(Date.now() + 48 * 60 * 60 * 1000);
    const staleRefreshedExpiresAt = new Date(Date.now() - 60 * 60 * 1000);
    prismaMock.trackedMessage.findUnique.mockResolvedValue({
      ...makeBasesTrackedChecklistRow(),
      expiresAt: currentExpiresAt,
    });
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1001,
        prepStartTime: new Date("2026-05-10T14:00:00.000Z"),
        startTime: new Date("2026-05-10T18:00:00.000Z"),
        endTime: new Date("2026-05-11T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "BL",
        inferredMatchType: null,
        outcome: null,
        state: "battle",
      },
    ]);

    const edit = vi.fn().mockResolvedValue(undefined);
    const message = {
      id: "bases-message-1",
      reactions: {
        cache: new Map(),
      },
      edit,
    };

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
        expiresAt: staleRefreshedExpiresAt,
      }),
    ).resolves.toBe(true);

    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "bases-message-1" },
        data: expect.objectContaining({
          expiresAt: currentExpiresAt,
        }),
      }),
    );
    expect(prismaMock.trackedMessage.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "bases-message-1" },
        data: expect.objectContaining({
          expiresAt: staleRefreshedExpiresAt,
        }),
      }),
    );
    expect(edit).toHaveBeenCalled();
  });

  it("bulk-loads CurrentWar once for a no-sync multi-row Bases reconciliation", async () => {
    const tracked = makeBasesTrackedChecklistRow();
    tracked.referenceId = null;
    tracked.metadata.rows = [
      tracked.metadata.rows[0],
      {
        ...tracked.metadata.rows[0],
        clanTag: "#PYPL",
        warId: 1002,
        opponentTag: "#OPP2",
      },
    ];
    prismaMock.trackedMessage.findUnique.mockResolvedValue(tracked);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1001,
        opponentTag: "#OPP1",
        prepStartTime: new Date("2026-05-13T13:00:00.000Z"),
        startTime: new Date("2026-05-13T18:00:00.000Z"),
        endTime: new Date("2026-05-14T18:00:00.000Z"),
      },
      {
        clanTag: "#PYPL",
        warId: 1002,
        opponentTag: "#OPP2",
        prepStartTime: new Date("2026-05-13T13:00:00.000Z"),
        startTime: new Date("2026-05-13T18:00:00.000Z"),
        endTime: new Date("2026-05-14T18:00:00.000Z"),
      },
    ]);
    vi.spyOn(trackedMessageService, "findLatestActiveFwaBaseSwapTrackedMessageForClan").mockResolvedValue(null);
    vi.spyOn(trackedMessageService, "findLatestFwaMatchChecklistBasesCompletionForClan").mockResolvedValue(null);

    const edit = vi.fn().mockResolvedValue(undefined);
    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage({
        id: "bases-message-1",
        reactions: { cache: new Map() },
        edit,
      } as any),
    ).resolves.toBe(true);

    expect(prismaMock.currentWar.findMany).toHaveBeenCalledTimes(1);
  });

  it("stores and resolves bases completion for the current war identity", async () => {
    const currentWarStartTime = new Date("2026-05-13T18:00:00.000Z");
    await trackedMessageService.setFwaMatchChecklistBasesCompletion({
      guildId: "guild-1",
      channelId: "channel-1",
      createdByUserId: "user-1",
      clanTag: "#PYPY",
      clanName: "Alpha",
      warId: 1001,
      warStartTime: currentWarStartTime,
      opponentTag: "#OPP1",
      checked: true,
    });

    expect(prismaMock.trackedMessage.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          messageId:
            "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=1001|opponent=OPP1|start=2026-05-13T18:00:00.000Z",
          featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
          status: TRACKED_MESSAGE_STATUS.ACTIVE,
        }),
      }),
    );

    prismaMock.trackedMessage.findUnique.mockResolvedValueOnce({
      id: "tracked-1",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId:
        "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=1001|opponent=OPP1|start=2026-05-13T18:00:00.000Z",
      featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
      status: TRACKED_MESSAGE_STATUS.ACTIVE,
      referenceId: null,
      clanTag: "#PYPY",
      expiresAt: null,
      createdAt: new Date("2026-05-13T18:00:01.000Z"),
      metadata: {
        kind: "bases_completion",
        createdByUserId: "user-1",
        createdAtIso: "2026-05-13T18:00:00.000Z",
        clanTag: "#PYPY",
        clanName: "Alpha",
        checked: true,
        warId: "1001",
        opponentTag: "OPP1",
        warStartTimeIso: "2026-05-13T18:00:00.000Z",
      },
    });

    await expect(
      trackedMessageService.findLatestFwaMatchChecklistBasesCompletionForClan({
        guildId: "guild-1",
        clanTag: "#PYPY",
        warId: 1001,
        warStartTime: currentWarStartTime,
        opponentTag: "OPP1",
      }),
    ).resolves.toMatchObject({
      messageId:
        "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=1001|opponent=OPP1|start=2026-05-13T18:00:00.000Z",
      metadata: expect.objectContaining({
        kind: "bases_completion",
        checked: true,
        clanTag: "#PYPY",
      }),
    });
  });

  it.each([
    ["two simultaneous command acknowledgments", ["command-1", "command-2"]],
    ["two simultaneous reaction acknowledgments", ["reaction-1", "reaction-2"]],
    ["a concurrent command and reaction acknowledgment", ["command-1", "reaction-1"]],
  ])("returns one atomic false-to-true winner for %s", async (_label, actors) => {
    const { results, row } = await runConcurrentBasesCompletionRace(actors);

    expect(results.map((result) => result.transition).sort()).toEqual([
      "ALREADY_COMPLETED",
      "COMMITTED",
    ]);
    expect(results.filter((result) => result.transition === "COMMITTED")).toHaveLength(1);
    expect(results.find((result) => result.transition === "COMMITTED")?.committedByUserId).toBe(
      actors[0],
    );
    expect(results.find((result) => result.transition === "ALREADY_COMPLETED")?.committedByUserId).toBe(
      actors[0],
    );
    expect(row.metadata.checkedByUserId).toBe(actors[0]);
  });

  async function runCommandReactionIdentityRace(
    inputs: Array<{ actor: string; syncMessageId?: string }>,
    concurrent: boolean,
  ) {
    let row: any = null;
    let createCalls = 0;
    let releaseCreateBarrier!: () => void;
    const createBarrier = new Promise<void>((resolve) => {
      releaseCreateBarrier = resolve;
    });
    prismaMock.trackedMessage.findUnique.mockImplementation(async ({ where }: any) =>
      row && where?.messageId === row.messageId ? row : null,
    );
    prismaMock.trackedMessage.findMany.mockImplementation(async () => (row ? [row] : []));
    prismaMock.trackedMessage.create.mockImplementation(async ({ data }: any) => {
      createCalls += 1;
      if (concurrent) {
        if (createCalls === 2) releaseCreateBarrier();
        await createBarrier;
      }
      if (row) throw Object.assign(new Error("unique completion"), { code: "P2002" });
      row = {
        id: "cross-entry-completion-1",
        ...data,
        createdAt: new Date("2026-06-13T18:00:00.000Z"),
        expiresAt: null,
      };
      return row;
    });
    prismaMock.trackedMessage.updateMany.mockImplementation(async ({ data }: any) => {
      row = { ...row, ...data };
      return { count: 1 };
    });

    const makeInput = (input: { actor: string; syncMessageId?: string }) => ({
      guildId: "guild-1",
      channelId: "channel-1",
      createdByUserId: input.actor,
      completionActorUserId: input.actor,
      clanTag: "#PYPY",
      checked: true,
      warId: 1001,
      warStartTime: new Date("2026-06-13T18:00:00.000Z"),
      opponentTag: "#0PPY",
      ...(input.syncMessageId ? { syncMessageId: input.syncMessageId } : {}),
    });
    const results = concurrent
      ? await Promise.all(inputs.map((input) =>
          trackedMessageService.setFwaMatchChecklistBasesCompletion(makeInput(input)),
        ))
      : await inputs.reduce<Promise<any[]>>(
          async (pending, input) => [
            ...(await pending),
            await trackedMessageService.setFwaMatchChecklistBasesCompletion(makeInput(input)),
          ],
          Promise.resolve([]),
        );
    return { results, row };
  }

  it.each([
    ["command first, reaction second", false, [
      { actor: "command-user", syncMessageId: "sync-command" },
      { actor: "reaction-user" },
    ]],
    ["reaction first, command second", false, [
      { actor: "reaction-user" },
      { actor: "command-user", syncMessageId: "sync-command" },
    ]],
    ["simultaneous command and reaction", true, [
      { actor: "command-user", syncMessageId: "sync-command" },
      { actor: "reaction-user" },
    ]],
  ])("uses one canonical completion identity for %s", async (_label, concurrent, inputs) => {
    const { results, row } = await runCommandReactionIdentityRace(inputs, concurrent);

    expect(results.filter((result) => result.transition === "COMMITTED")).toHaveLength(1);
    expect(results.filter((result) => result.transition === "ALREADY_COMPLETED")).toHaveLength(1);
    expect(new Set(results.map((result) => result.messageId))).toEqual(new Set([
      "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=1001|opponent=#0PPY|start=2026-06-13T18:00:00.000Z",
    ]));
    const winner = results.find((result) => result.transition === "COMMITTED");
    expect(results.find((result) => result.transition === "ALREADY_COMPLETED")?.committedByUserId)
      .toBe(winner?.committedByUserId);
    expect(row.metadata.checkedByUserId).toBe(winner?.committedByUserId);
  });

  it.each([
    [
      "legacy war-scoped",
      {
        messageId:
          "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=1001|opponent=0PPY|start=2026-06-13T18:00:00.000Z",
        referenceId: null,
        metadata: {
          kind: "bases_completion",
          createdByUserId: "legacy-user",
          createdAtIso: "2026-06-13T18:00:00.000Z",
          checkedByUserId: "legacy-user",
          checkedAtIso: "2026-06-13T18:00:00.000Z",
          clanTag: "#PYPY",
          checked: true,
          warId: "1001",
          opponentTag: "0PPY",
          warStartTimeIso: "2026-06-13T18:00:00.000Z",
        },
      },
      { actor: "reaction-user" },
    ],
    [
      "legacy sync-scoped",
      {
        messageId:
          "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=none|opponent=none|start=none|sync=sync-command",
        referenceId: "sync-command",
        metadata: {
          kind: "bases_completion",
          createdByUserId: "legacy-user",
          createdAtIso: "2026-06-13T18:00:00.000Z",
          checkedByUserId: "legacy-user",
          checkedAtIso: "2026-06-13T18:00:00.000Z",
          syncMessageId: "sync-command",
          clanTag: "#PYPY",
          checked: true,
          warId: null,
          opponentTag: null,
          warStartTimeIso: null,
        },
      },
      { actor: "command-user", syncMessageId: "sync-command" },
    ],
  ])("reconciles %s completion without a second transition", async (_label, legacy, input) => {
    const row = {
      id: "legacy-completion-1",
      guildId: "guild-1",
      channelId: "channel-1",
      clanTag: "#PYPY",
      status: TRACKED_MESSAGE_STATUS.ACTIVE,
      featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
      expiresAt: null,
      createdAt: new Date("2026-06-13T18:00:00.000Z"),
      ...legacy,
    };
    prismaMock.trackedMessage.findUnique.mockImplementation(async ({ where }: any) =>
      where?.messageId === row.messageId ? row : null,
    );
    prismaMock.trackedMessage.findMany.mockResolvedValue([row] as any);

    await expect(
      trackedMessageService.setFwaMatchChecklistBasesCompletion({
        guildId: "guild-1",
        channelId: "channel-1",
        createdByUserId: input.actor,
        completionActorUserId: input.actor,
        clanTag: "#PYPY",
        checked: true,
        warId: 1001,
        warStartTime: new Date("2026-06-13T18:00:00.000Z"),
        opponentTag: "#0PPY",
        syncMessageId: input.syncMessageId,
      }),
    ).resolves.toMatchObject({
      transition: "ALREADY_COMPLETED",
      committedByUserId: "legacy-user",
      messageId: row.messageId,
    });
    expect(prismaMock.trackedMessage.create).not.toHaveBeenCalled();
  });

  it.each([
    [
      "command uncheck, reaction recheck",
      { completionActorUserId: "command-user", syncMessageId: "sync-command" },
      { completionActorUserId: "reaction-user" },
    ],
    [
      "reaction uncheck, command recheck",
      { completionActorUserId: "reaction-user" },
      { completionActorUserId: "command-user", syncMessageId: "sync-command" },
    ],
  ])("clears equivalent canonical and legacy rows through %s", async (
    _label,
    uncheckInput,
    recheckInput,
  ) => {
    const canonicalMessageId =
      "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=1001|opponent=#0PPY|start=2026-06-13T18:00:00.000Z";
    const legacyMessageId =
      "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=1001|opponent=#0PPY|start=2026-06-13T18:00:00.000Z|sync=sync-command";
    const makeMetadata = (actor: string, syncMessageId: string | null, warId: number, opponentTag: string) => ({
      kind: "bases_completion",
      createdByUserId: actor,
      createdAtIso: "2026-06-13T18:00:00.000Z",
      checkedByUserId: actor,
      checkedAtIso: "2026-06-13T18:00:00.000Z",
      syncMessageId,
      syncReferenceId: null,
      clanTag: "#PYPY",
      clanName: "Alpha",
      checked: true,
      warId: String(warId),
      opponentTag,
      warStartTimeIso: "2026-06-13T18:00:00.000Z",
    });
    const rows: any[] = [
      {
        id: "canonical-active",
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: canonicalMessageId,
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
        referenceId: null,
        clanTag: "#PYPY",
        metadata: makeMetadata("canonical-user", null, 1001, "#0PPY"),
      },
      {
        id: "legacy-active",
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: legacyMessageId,
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
        referenceId: "sync-command",
        clanTag: "#PYPY",
        metadata: makeMetadata("legacy-user", "sync-command", 1001, "#0PPY"),
      },
      {
        id: "stale-active",
        guildId: "guild-1",
        channelId: "channel-1",
        messageId:
          "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=999|opponent=#0PPY|start=2026-06-13T18:00:00.000Z",
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
        referenceId: "sync-command",
        clanTag: "#PYPY",
        metadata: makeMetadata("stale-user", "sync-command", 999, "#0PPY"),
      },
      {
        id: "other-clan-active",
        guildId: "guild-1",
        channelId: "channel-1",
        messageId:
          "fwa_match_checklist_bases_completion|guild=guild-1|clan=#TWC|war=1001|opponent=#0PPY|start=2026-06-13T18:00:00.000Z",
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
        referenceId: null,
        clanTag: "#TWC",
        metadata: { ...makeMetadata("other-user", null, 1001, "#0PPY"), clanTag: "#TWC" },
      },
    ];
    prismaMock.trackedMessage.findUnique.mockImplementation(async ({ where }: any) =>
      rows.find((row) => row.messageId === where?.messageId) ?? null,
    );
    prismaMock.trackedMessage.findMany.mockImplementation(async ({ where }: any) =>
      rows.filter((row) => !where?.status || row.status === where.status),
    );
    prismaMock.trackedMessage.updateMany.mockImplementation(async ({ where, data }: any) => {
      const row = rows.find((candidate) => candidate.messageId === where?.messageId);
      if (!row || row.status !== where?.status) return { count: 0 };
      row.status = data.status;
      row.metadata = data.metadata;
      row.referenceId = data.referenceId;
      return { count: 1 };
    });

    const baseInput = {
      guildId: "guild-1",
      channelId: "channel-1",
      createdByUserId: "requesting-user",
      clanTag: "#PYPY",
      warId: 1001,
      warStartTime: new Date("2026-06-13T18:00:00.000Z"),
      opponentTag: "#0PPY",
    };
    const uncheck = await trackedMessageService.setFwaMatchChecklistBasesCompletion({
      ...baseInput,
      ...uncheckInput,
      checked: false,
    });
    expect(uncheck.transition).toBe("CLEARED");
    expect(rows.find((row) => row.messageId === canonicalMessageId)?.status).toBe(
      TRACKED_MESSAGE_STATUS.REPLACED,
    );
    expect(rows.find((row) => row.messageId === legacyMessageId)?.status).toBe(
      TRACKED_MESSAGE_STATUS.REPLACED,
    );
    expect(rows.find((row) => row.id === "stale-active")?.status).toBe(
      TRACKED_MESSAGE_STATUS.ACTIVE,
    );
    expect(rows.find((row) => row.id === "other-clan-active")?.status).toBe(
      TRACKED_MESSAGE_STATUS.ACTIVE,
    );

    const aliasLookup = prismaMock.trackedMessage.findMany.mock.calls
      .map(([args]) => args)
      .find((args) =>
        args?.where?.messageId?.startsWith === "fwa_match_checklist_bases_completion|",
      );
    expect(aliasLookup?.where?.OR).toEqual(expect.arrayContaining([
      { clanTag: { equals: "#PYPY", mode: "insensitive" } },
    ]));

    await expect(
      trackedMessageService.findLatestActiveFwaMatchChecklistBasesCompletionForClan({
        guildId: "guild-1",
        clanTag: "#PYPY",
        warId: 1001,
        warStartTime: baseInput.warStartTime,
        opponentTag: "#0PPY",
        syncMessageId: uncheckInput.syncMessageId,
      }),
    ).resolves.toBeNull();

    const recheck = await trackedMessageService.setFwaMatchChecklistBasesCompletion({
      ...baseInput,
      ...recheckInput,
      checked: true,
    });
    expect(recheck.transition).toBe("COMMITTED");
    expect(recheck.committedByUserId).toBe(recheckInput.completionActorUserId);
    expect(rows.filter((row) =>
      row.status === TRACKED_MESSAGE_STATUS.ACTIVE &&
      (row.id === "canonical-active" || row.id === "legacy-active"),
    )).toHaveLength(1);
    expect(rows.find((row) => row.id === "stale-active")?.status).toBe(
      TRACKED_MESSAGE_STATUS.ACTIVE,
    );
  });

  it("does not replace a previously completed Bases transition actor", async () => {
    const row = {
      id: "bases-completion-existing",
      messageId:
        "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=1001|opponent=0PPY|start=2026-06-13T18:00:00.000Z",
      status: TRACKED_MESSAGE_STATUS.ACTIVE,
      metadata: {
        kind: "bases_completion",
        createdByUserId: "original-user",
        createdAtIso: "2026-06-13T18:00:00.000Z",
        checkedByUserId: "original-user",
        checkedAtIso: "2026-06-13T18:00:00.000Z",
        clanTag: "#PYPY",
        clanName: "Alpha",
        checked: true,
        warId: "1001",
        opponentTag: "0PPY",
        warStartTimeIso: "2026-06-13T18:00:00.000Z",
      },
    };
    prismaMock.trackedMessage.findUnique.mockResolvedValue(row as any);

    await expect(
      trackedMessageService.setFwaMatchChecklistBasesCompletion({
        guildId: "guild-1",
        channelId: "channel-1",
        createdByUserId: "new-user",
        completionActorUserId: "new-user",
        clanTag: "#PYPY",
        checked: true,
        warId: 1001,
        warStartTime: new Date("2026-06-13T18:00:00.000Z"),
        opponentTag: "#0PPY",
      }),
    ).resolves.toMatchObject({
      transition: "ALREADY_COMPLETED",
      committedByUserId: "original-user",
    });
    expect(prismaMock.trackedMessage.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.trackedMessage.create).not.toHaveBeenCalled();
  });

  it("allows an uncheck followed by a new committed recheck actor", async () => {
    let row: any = {
      id: "bases-completion-recheck",
      messageId:
        "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=1001|opponent=0PPY|start=2026-06-13T18:00:00.000Z",
      status: TRACKED_MESSAGE_STATUS.ACTIVE,
      metadata: {
        kind: "bases_completion",
        createdByUserId: "first-user",
        createdAtIso: "2026-06-13T18:00:00.000Z",
        checkedByUserId: "first-user",
        checkedAtIso: "2026-06-13T18:00:00.000Z",
        clanTag: "#PYPY",
        clanName: "Alpha",
        checked: true,
        warId: "1001",
        opponentTag: "0PPY",
        warStartTimeIso: "2026-06-13T18:00:00.000Z",
      },
    };
    prismaMock.trackedMessage.findUnique.mockImplementation(async () => row);
    prismaMock.trackedMessage.updateMany.mockImplementation(async ({ data }: any) => {
      row = { ...row, ...data };
      return { count: 1 };
    });

    await expect(
      trackedMessageService.setFwaMatchChecklistBasesCompletion({
        guildId: "guild-1",
        channelId: "channel-1",
        createdByUserId: "second-user",
        completionActorUserId: "second-user",
        clanTag: "#PYPY",
        checked: false,
        warId: 1001,
        warStartTime: new Date("2026-06-13T18:00:00.000Z"),
        opponentTag: "#0PPY",
      }),
    ).resolves.toMatchObject({ transition: "CLEARED" });
    await expect(
      trackedMessageService.setFwaMatchChecklistBasesCompletion({
        guildId: "guild-1",
        channelId: "channel-1",
        createdByUserId: "second-user",
        completionActorUserId: "second-user",
        clanTag: "#PYPY",
        checked: true,
        warId: 1001,
        warStartTime: new Date("2026-06-13T18:00:00.000Z"),
        opponentTag: "#0PPY",
      }),
    ).resolves.toMatchObject({
      transition: "COMMITTED",
      committedByUserId: "second-user",
    });
    expect(row.metadata.checkedByUserId).toBe("second-user");
  });

  it("clears bases completion for the current war identity", async () => {
    await trackedMessageService.setFwaMatchChecklistBasesCompletion({
      guildId: "guild-1",
      channelId: "channel-1",
      createdByUserId: "user-1",
      clanTag: "#PYPY",
      clanName: "Alpha",
      warId: 1001,
      warStartTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "OPP1",
      checked: false,
    });

    expect(prismaMock.trackedMessage.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: TRACKED_MESSAGE_STATUS.REPLACED,
        }),
      }),
    );
  });

  it("clears sync-scoped bases completion when a known-war unchecked action is saved", async () => {
    const syncScopedMessageId =
      "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=none|opponent=none|start=none|sync=sync-message-1";
    const syncScopedRow: any = {
      id: "sync-scoped-completion",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: syncScopedMessageId,
      featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
      status: TRACKED_MESSAGE_STATUS.ACTIVE,
      referenceId: "sync-message-1",
      clanTag: "#PYPY",
      metadata: {
        kind: "bases_completion",
        createdByUserId: "user-1",
        createdAtIso: "2026-05-13T18:00:00.000Z",
        checkedByUserId: "user-1",
        checkedAtIso: "2026-05-13T18:00:00.000Z",
        syncMessageId: "sync-message-1",
        syncReferenceId: null,
        clanTag: "#PYPY",
        clanName: "Alpha",
        checked: true,
        warId: null,
        opponentTag: null,
        warStartTimeIso: null,
      },
    };
    prismaMock.trackedMessage.findUnique.mockImplementation(async ({ where }: any) =>
      where?.messageId === syncScopedMessageId ? syncScopedRow : null,
    );
    prismaMock.trackedMessage.findMany.mockResolvedValue([]);
    prismaMock.trackedMessage.updateMany.mockImplementation(async ({ where, data }: any) => {
      if (where?.messageId !== syncScopedMessageId || syncScopedRow.status !== where?.status) {
        return { count: 0 };
      }
      Object.assign(syncScopedRow, data);
      return { count: 1 };
    });

    await trackedMessageService.setFwaMatchChecklistBasesCompletion({
      guildId: "guild-1",
      channelId: "channel-1",
      createdByUserId: "user-1",
      clanTag: "#PYPY",
      clanName: "Alpha",
      warId: 1001,
      warStartTime: new Date("2026-05-13T18:00:00.000Z"),
      opponentTag: "OPP1",
      checked: false,
      syncMessageId: "sync-message-1",
    });

    expect(prismaMock.trackedMessage.updateMany).toHaveBeenCalledWith({
      where: {
        messageId: syncScopedMessageId,
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
      },
      data: expect.objectContaining({
        status: TRACKED_MESSAGE_STATUS.REPLACED,
        metadata: expect.objectContaining({
          checked: false,
          warId: "1001",
        }),
      }),
    });

    await expect(
      trackedMessageService.findLatestActiveFwaMatchChecklistBasesCompletionForClan({
        guildId: "guild-1",
        clanTag: "#PYPY",
        warId: 1001,
        warStartTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "OPP1",
        syncMessageId: "sync-message-1",
      }),
    ).resolves.toBeNull();
  });

  it("persists bases completion with sync identity when war identity is not known yet", async () => {
    await trackedMessageService.setFwaMatchChecklistBasesCompletion({
      guildId: "guild-1",
      channelId: "channel-1",
      createdByUserId: "user-1",
      clanTag: "#PYPY",
      clanName: "Alpha",
      checked: true,
      syncMessageId: "sync-message-1",
    });

    expect(prismaMock.trackedMessage.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          messageId:
            "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=none|opponent=none|start=none|sync=sync-message-1",
          referenceId: "sync-message-1",
          status: TRACKED_MESSAGE_STATUS.ACTIVE,
        }),
      }),
    );
  });

  it("returns false without creating a completion when no war or sync identity is usable", async () => {
    await expect(
      trackedMessageService.setFwaMatchChecklistBasesCompletion({
        guildId: "guild-1",
        channelId: "channel-1",
        createdByUserId: "user-1",
        clanTag: "#PYPY",
        clanName: "Alpha",
        checked: true,
      }),
    ).resolves.toMatchObject({ persisted: false, transition: "FAILED" });
    expect(prismaMock.trackedMessage.create).not.toHaveBeenCalled();
  });

  it("persists and rerenders a manual no-sync Bases reaction against the active CurrentWar", async () => {
    const tracked = makeManualBasesTrackedChecklistRow();
    const currentWarStartTime = new Date("2026-06-13T18:00:00.000Z");
    let completionRow: any = null;
    prismaMock.trackedMessage.findUnique.mockImplementation(async ({ where }: any) => {
      if (where?.messageId === tracked.messageId) return tracked;
      if (where?.messageId === completionRow?.messageId) return completionRow;
      return null;
    });
    prismaMock.trackedMessage.upsert.mockImplementation(async ({ create, update, where }: any) => {
      completionRow = {
        id: "manual-completion-1",
        ...create,
        ...update,
        messageId: where.messageId,
        referenceId: create.referenceId ?? update.referenceId ?? null,
        createdAt: new Date("2026-06-13T17:30:00.000Z"),
        expiresAt: null,
      };
      return completionRow;
    });
    prismaMock.trackedMessage.create.mockImplementation(async ({ data }: any) => {
      completionRow = {
        id: "manual-completion-1",
        ...data,
        createdAt: new Date("2026-06-13T17:30:00.000Z"),
        expiresAt: null,
      };
      return completionRow;
    });
    prismaMock.trackedMessage.update.mockResolvedValue(tracked as any);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:alpha:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1001,
        prepStartTime: new Date("2026-06-13T13:00:00.000Z"),
        startTime: currentWarStartTime,
        endTime: new Date("2026-06-14T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "fwa",
        inferredMatchType: "fwa",
        outcome: null,
        state: "preparation",
      },
    ]);
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValue(null);
    vi.spyOn(trackedMessageService, "findLatestActiveFwaBaseSwapTrackedMessageForClan").mockResolvedValue(null);
    const edit = vi.fn().mockResolvedValue(undefined);
    const accountabilitySpy = vi
      .spyOn(fwaAccountabilityNotificationService, "notifyBasesChecked")
      .mockResolvedValue(true);

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(
        {
          id: tracked.messageId,
          client: {} as any,
          reactions: {
            cache: new Map([
              ["alpha", { emoji: { id: "111", name: "alpha" }, count: 2, me: true }],
            ]),
          },
          edit,
        } as any,
        {
          kind: "add",
          reactorUserId: "user-2",
          reaction: { emoji: { id: "111", name: "alpha" }, count: 2 },
        },
        { client: {} as any },
      ),
    ).resolves.toBe(true);

    expect(completionRow).toMatchObject({
      referenceId: null,
      messageId:
        "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=1001|opponent=OPP1|start=2026-06-13T18:00:00.000Z",
      metadata: expect.objectContaining({
        checked: true,
        warId: "1001",
        opponentTag: "OPP1",
        warStartTimeIso: currentWarStartTime.toISOString(),
      }),
    });
    await expect(
      trackedMessageService.findLatestFwaMatchChecklistBasesCompletionForClan({
        guildId: "guild-1",
        clanTag: "#PYPY",
        warId: 1001,
        warStartTime: currentWarStartTime,
        opponentTag: "#OPP1",
      }),
    ).resolves.toMatchObject({ messageId: completionRow.messageId });
    expect(edit.mock.calls.at(-1)?.[0]?.content).toContain("✅ Bases checked and all good");
    expect(accountabilitySpy).not.toHaveBeenCalled();
  });

  it("does not notify a reaction retry when another actor already committed Bases", async () => {
    const tracked = makeManualBasesTrackedChecklistRow();
    prismaMock.trackedMessage.findUnique.mockResolvedValue(tracked);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1001,
        prepStartTime: new Date("2026-06-13T13:00:00.000Z"),
        startTime: new Date("2026-06-13T18:00:00.000Z"),
        endTime: new Date("2026-06-14T18:00:00.000Z"),
        opponentTag: "#0PPY",
        state: "battle",
      },
    ]);
    vi.spyOn(trackedMessageService, "findLatestActiveFwaBaseSwapTrackedMessageForClan").mockResolvedValue(null);
    vi.spyOn(trackedMessageService, "setFwaMatchChecklistBasesCompletion").mockResolvedValue({
      persisted: true,
      messageId: "completion-1",
      transition: "ALREADY_COMPLETED",
      committedByUserId: "original-actor",
    });
    const accountabilitySpy = vi
      .spyOn(fwaAccountabilityNotificationService, "notifyBasesChecked")
      .mockResolvedValue(true);
    const edit = vi.fn().mockResolvedValue(undefined);

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(
        {
          id: tracked.messageId,
          reactions: { cache: new Map([["alpha", { emoji: { id: "111", name: "alpha" }, count: 2, me: true }]]) },
          edit,
        } as any,
        {
          kind: "add",
          reactorUserId: "new-actor",
          reaction: { emoji: { id: "111", name: "alpha" }, count: 2 },
        },
        { client: {} as any },
      ),
    ).resolves.toBe(true);
    expect(accountabilitySpy).not.toHaveBeenCalled();
  });

  it("persists a sync-only reaction acknowledgment without notifying incomplete identity", async () => {
    const tracked = makeBasesTrackedChecklistRow();
    tracked.metadata.rows = tracked.metadata.rows.map((row) => ({
      ...row,
      warId: null,
      opponentTag: null,
      warStartTimeIso: null,
    }));
    prismaMock.trackedMessage.findUnique.mockResolvedValue(tracked);
    vi.spyOn(trackedMessageService, "findLatestActiveFwaBaseSwapTrackedMessageForClan").mockResolvedValue(null);
    const setCompletion = vi
      .spyOn(trackedMessageService, "setFwaMatchChecklistBasesCompletion")
      .mockResolvedValue({
        persisted: true,
        messageId: "completion-sync-only",
        transition: "COMMITTED",
        committedByUserId: "reaction-actor",
      });
    const accountabilitySpy = vi
      .spyOn(fwaAccountabilityNotificationService, "notifyBasesChecked")
      .mockResolvedValue(true);
    const edit = vi.fn().mockResolvedValue(undefined);

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(
        {
          id: tracked.messageId,
          reactions: { cache: new Map([["alpha", { emoji: { id: "111", name: "alpha" }, count: 2, me: true }]]) },
          edit,
        } as any,
        {
          kind: "add",
          reactorUserId: "reaction-actor",
          reaction: { emoji: { id: "111", name: "alpha" }, count: 2 },
        },
        { client: {} as any },
      ),
    ).resolves.toBe(true);
    expect(setCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ syncReferenceId: "sync-message-1", checked: true }),
    );
    expect(accountabilitySpy).not.toHaveBeenCalled();
  });

  it("falls back to sync-scoped bases completion after war identity becomes known", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValueOnce(null);
    prismaMock.trackedMessage.findMany.mockResolvedValueOnce([
      {
        id: "tracked-sync-1",
        guildId: "guild-1",
        channelId: "channel-1",
        messageId:
          "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=none|opponent=none|start=none|sync=sync-message-1",
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
        referenceId: "sync-message-1",
        clanTag: "#PYPY",
        expiresAt: null,
        createdAt: new Date("2026-05-13T17:00:00.000Z"),
        metadata: {
          kind: "bases_completion",
          createdByUserId: "user-1",
          createdAtIso: "2026-05-13T17:00:00.000Z",
          clanTag: "#PYPY",
          clanName: "Alpha",
          checked: true,
          warId: null,
          opponentTag: null,
          warStartTimeIso: null,
          syncMessageId: "sync-message-1",
          syncReferenceId: null,
        },
      },
    ] as any);

    await expect(
      trackedMessageService.findLatestActiveFwaMatchChecklistBasesCompletionForClan({
        guildId: "guild-1",
        clanTag: "#PYPY",
        warId: 1001,
        warStartTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "OPP1",
        syncMessageId: "sync-message-1",
      }),
    ).resolves.toMatchObject({
      referenceId: "sync-message-1",
      metadata: expect.objectContaining({
        checked: true,
        syncMessageId: "sync-message-1",
      }),
    });
  });

  it("does not reuse a completion from a previous sync in the same war", async () => {
    const previousSyncRow = {
      id: "tracked-previous-sync",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId:
        "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=1001|opponent=OPP1|start=2026-05-13T18:00:00.000Z|sync=sync-old",
      featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
      status: TRACKED_MESSAGE_STATUS.ACTIVE,
      referenceId: "sync-old",
      clanTag: "#PYPY",
      expiresAt: null,
      createdAt: new Date("2026-05-13T17:00:00.000Z"),
      metadata: {
        kind: "bases_completion",
        createdByUserId: "user-1",
        createdAtIso: "2026-05-13T17:00:00.000Z",
        clanTag: "#PYPY",
        clanName: "Alpha",
        checked: true,
        warId: "1001",
        opponentTag: "OPP1",
        warStartTimeIso: "2026-05-13T18:00:00.000Z",
        syncMessageId: "sync-old",
        syncReferenceId: null,
      },
    };
    prismaMock.trackedMessage.findUnique.mockResolvedValueOnce(null);
    prismaMock.trackedMessage.findMany.mockResolvedValueOnce([previousSyncRow] as any);

    await expect(
      trackedMessageService.findLatestActiveFwaMatchChecklistBasesCompletionForClan({
        guildId: "guild-1",
        clanTag: "#PYPY",
        warId: 1001,
        warStartTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        syncMessageId: "sync-current",
      }),
    ).resolves.toBeNull();
  });

  it("rejects completion metadata that conflicts with the current war even when sync matches", async () => {
    const conflictingRow = {
      id: "tracked-conflicting-identity",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId:
        "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=1001|opponent=OPP1|start=2026-05-13T18:00:00.000Z|sync=sync-current",
      featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
      status: TRACKED_MESSAGE_STATUS.ACTIVE,
      referenceId: "sync-current",
      clanTag: "#PYPY",
      expiresAt: null,
      createdAt: new Date("2026-05-13T17:00:00.000Z"),
      metadata: {
        kind: "bases_completion",
        createdByUserId: "user-1",
        createdAtIso: "2026-05-13T17:00:00.000Z",
        clanTag: "#PYPY",
        clanName: "Alpha",
        checked: true,
        warId: "9999",
        opponentTag: "OLDOPP",
        warStartTimeIso: "2026-05-12T18:00:00.000Z",
        syncMessageId: "sync-current",
        syncReferenceId: null,
      },
    };
    prismaMock.trackedMessage.findUnique.mockResolvedValueOnce(conflictingRow as any);

    await expect(
      trackedMessageService.findLatestFwaMatchChecklistBasesCompletionForClan({
        guildId: "guild-1",
        clanTag: "#PYPY",
        warId: 1001,
        warStartTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        syncMessageId: "sync-current",
      }),
    ).resolves.toBeNull();
  });

  it("rejects exact completion rows with contradictory sync identities", async () => {
    const conflictingSyncRow = {
      id: "tracked-conflicting-sync",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId:
        "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=1001|opponent=OPP1|start=2026-05-13T18:00:00.000Z|sync=sync-current",
      featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
      status: TRACKED_MESSAGE_STATUS.ACTIVE,
      referenceId: "sync-old",
      clanTag: "#PYPY",
      expiresAt: null,
      createdAt: new Date("2026-05-13T17:00:00.000Z"),
      metadata: {
        kind: "bases_completion",
        createdByUserId: "user-1",
        createdAtIso: "2026-05-13T17:00:00.000Z",
        clanTag: "#PYPY",
        clanName: "Alpha",
        checked: true,
        warId: "1001",
        opponentTag: "OPP1",
        warStartTimeIso: "2026-05-13T18:00:00.000Z",
        syncMessageId: "sync-current",
        syncReferenceId: "sync-old",
      },
    };
    prismaMock.trackedMessage.findUnique.mockResolvedValueOnce(conflictingSyncRow as any);

    await expect(
      trackedMessageService.findLatestFwaMatchChecklistBasesCompletionForClan({
        guildId: "guild-1",
        clanTag: "#PYPY",
        warId: 1001,
        warStartTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        syncMessageId: "sync-current",
      }),
    ).resolves.toBeNull();
  });

  it("rejects fallback completion rows when tracked-message and metadata sync IDs disagree", async () => {
    const conflictingSyncRow = {
      id: "tracked-conflicting-fallback-sync",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId:
        "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=none|opponent=none|start=none|sync=sync-current",
      featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
      status: TRACKED_MESSAGE_STATUS.ACTIVE,
      referenceId: "sync-current",
      clanTag: "#PYPY",
      expiresAt: null,
      createdAt: new Date("2026-05-13T17:00:00.000Z"),
      metadata: {
        kind: "bases_completion",
        createdByUserId: "user-1",
        createdAtIso: "2026-05-13T17:00:00.000Z",
        clanTag: "#PYPY",
        clanName: "Alpha",
        checked: true,
        warId: null,
        opponentTag: null,
        warStartTimeIso: null,
        syncMessageId: "sync-old",
        syncReferenceId: null,
      },
    };
    prismaMock.trackedMessage.findUnique.mockResolvedValueOnce(null);
    prismaMock.trackedMessage.findMany.mockResolvedValueOnce([conflictingSyncRow] as any);

    await expect(
      trackedMessageService.findLatestActiveFwaMatchChecklistBasesCompletionForClan({
        guildId: "guild-1",
        clanTag: "#PYPY",
        warId: 1001,
        warStartTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        syncMessageId: "sync-current",
      }),
    ).resolves.toBeNull();
  });

  it("fails closed when an exact completion row is missing war identity", async () => {
    const missingIdentityRow = {
      id: "tracked-missing-identity",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId:
        "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=1001|opponent=OPP1|start=2026-05-13T18:00:00.000Z",
      featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
      status: TRACKED_MESSAGE_STATUS.ACTIVE,
      referenceId: null,
      clanTag: "#PYPY",
      expiresAt: null,
      createdAt: new Date("2026-05-13T17:00:00.000Z"),
      metadata: {
        kind: "bases_completion",
        createdByUserId: "user-1",
        createdAtIso: "2026-05-13T17:00:00.000Z",
        clanTag: "#PYPY",
        clanName: "Alpha",
        checked: true,
        warId: null,
        opponentTag: null,
        warStartTimeIso: null,
        syncMessageId: null,
        syncReferenceId: null,
      },
    };
    prismaMock.trackedMessage.findUnique.mockResolvedValueOnce(missingIdentityRow as any);
    prismaMock.trackedMessage.findMany.mockResolvedValueOnce([missingIdentityRow] as any);

    await expect(
      trackedMessageService.findLatestActiveFwaMatchChecklistBasesCompletionForClan({
        guildId: "guild-1",
        clanTag: "#PYPY",
        warId: 1001,
        warStartTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
      }),
    ).resolves.toBeNull();
  });

  it("falls back to sync-scoped mail checked tags when the refreshed scope has no state", async () => {
    prismaMock.trackedMessage.findMany.mockResolvedValueOnce([
      {
        referenceId: "sync-message-1",
        metadata: {
          kind: "mail_checklist",
          createdByUserId: "user-1",
          createdAtIso: "2026-05-13T17:00:00.000Z",
          scopeKey: "old-prematch-scope",
          checkedClanTags: ["#PYPY"],
          rows: [
            {
              clanTag: "#PYPY",
              compactCopyLine: "📭 | ❔ | Alpha vs `Unknown`",
              badgeEmojiInline: "<:rr:111>",
            },
          ],
        },
      },
    ] as any);

    await expect(
      findLatestFwaMatchChecklistCheckedClanTags({
        guildId: "guild-1",
        clanTag: null,
        scopeKey: "new-matched-scope",
        syncMessageId: "sync-message-1",
      }),
    ).resolves.toEqual(["#PYPY"]);
  });

  it("does not resurrect sync-scoped mail checked tags when an exact empty scope exists", async () => {
    prismaMock.trackedMessage.findMany.mockResolvedValueOnce([
      {
        referenceId: "sync-message-1",
        metadata: {
          kind: "mail_checklist",
          createdByUserId: "user-2",
          createdAtIso: "2026-05-13T18:00:00.000Z",
          scopeKey: "new-matched-scope",
          checkedClanTags: [],
          rows: [
            {
              clanTag: "#PYPY",
              compactCopyLine: "📭 | 🟢 | Alpha vs `Bravo` (`#B1`)",
              badgeEmojiInline: "<:rr:111>",
            },
          ],
        },
      },
      {
        referenceId: "sync-message-1",
        metadata: {
          kind: "mail_checklist",
          createdByUserId: "user-1",
          createdAtIso: "2026-05-13T17:00:00.000Z",
          scopeKey: "old-prematch-scope",
          checkedClanTags: ["#PYPY"],
          rows: [
            {
              clanTag: "#PYPY",
              compactCopyLine: "📭 | ❔ | Alpha vs `Unknown`",
              badgeEmojiInline: "<:rr:111>",
            },
          ],
        },
      },
    ] as any);

    await expect(
      findLatestFwaMatchChecklistCheckedClanTags({
        guildId: "guild-1",
        clanTag: null,
        scopeKey: "new-matched-scope",
        syncMessageId: "sync-message-1",
      }),
    ).resolves.toEqual([]);
  });

  it("does not reuse an exact-scope Mail completion from a different sync", async () => {
    prismaMock.trackedMessage.findMany.mockResolvedValueOnce([
      {
        referenceId: "sync-b",
        metadata: {
          kind: "mail_checklist",
          createdByUserId: "user-2",
          createdAtIso: "2026-05-13T18:00:00.000Z",
          scopeKey: "same-scope",
          checkedClanTags: ["#PYPY"],
          rows: [
            {
              clanTag: "#PYPY",
              compactCopyLine: "📭 | 🟢 | Alpha vs `Bravo` (`#B1`)",
              badgeEmojiInline: "<:rr:111>",
            },
          ],
        },
      },
    ] as any);

    await expect(
      findLatestFwaMatchChecklistCheckedClanTags({
        guildId: "guild-1",
        clanTag: null,
        scopeKey: "same-scope",
        syncMessageId: "sync-a",
      }),
    ).resolves.toEqual([]);
  });

  it("ignores bases completion rows for a different war identity", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValueOnce(null);

    await expect(
      trackedMessageService.findLatestFwaMatchChecklistBasesCompletionForClan({
        guildId: "guild-1",
        clanTag: "#PYPY",
        warId: 2002,
        warStartTime: new Date("2026-05-14T18:00:00.000Z"),
        opponentTag: "#OPP2",
      }),
    ).resolves.toBeNull();
  });

  it("does not treat a legacy active completion as current when the war identity does not match", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValueOnce(null);
    prismaMock.trackedMessage.findMany.mockResolvedValueOnce([
      {
        id: "tracked-legacy-1",
        guildId: "guild-1",
        channelId: "channel-1",
        messageId:
          "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=1001|opponent=OPP1|start=2026-05-13T18:00:00.000Z",
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
        referenceId: null,
        clanTag: "#PYPY",
        expiresAt: null,
        createdAt: new Date("2026-05-13T18:00:01.000Z"),
        metadata: {
          kind: "bases_completion",
          createdByUserId: "user-1",
          createdAtIso: "2026-05-13T18:00:00.000Z",
          clanTag: "#PYPY",
          clanName: "Alpha",
          checked: true,
          warId: "1001",
          opponentTag: "OPP1",
          warStartTimeIso: "2026-05-13T18:00:00.000Z",
          syncMessageId: null,
          syncReferenceId: null,
        },
      },
    ] as any);

    await expect(
      trackedMessageService.findLatestActiveFwaMatchChecklistBasesCompletionForClan({
        guildId: "guild-1",
        clanTag: "#PYPY",
        warId: 1001,
        warStartTime: new Date("2026-05-14T18:00:00.000Z"),
        opponentTag: "OPP2",
      }),
    ).resolves.toBeNull();
  });

  it("backfills the New players button on refreshed Bases posts that predate it", async () => {
    const service = trackedMessageService as any;
    const checklistService = await import("../src/services/FwaMatchChecklistService");
    const rows = [{ detailLines: ["#7 Newbie (#JJJJ)"] }];
    const edit = vi.fn().mockResolvedValue(undefined);
    await service.ensureFwaBasesNewPlayersComponent(
      { id: "m1", components: [{ components: [{ custom_id: "fwa-match-checklist-refresh" }] }], edit },
      rows,
      checklistService,
    );
    expect(edit).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(edit.mock.calls[0][0].components)).toContain("fwa-match-checklist-new-players");
    // Already present, no delta, or unknown component state: no edit.
    const noEdit = vi.fn();
    await service.ensureFwaBasesNewPlayersComponent(
      { id: "m2", components: [{ components: [{ custom_id: "fwa-match-checklist-new-players" }] }], edit: noEdit },
      rows,
      checklistService,
    );
    await service.ensureFwaBasesNewPlayersComponent(
      { id: "m3", components: [], edit: noEdit },
      [{ detailLines: null }],
      checklistService,
    );
    await service.ensureFwaBasesNewPlayersComponent({ id: "m4", edit: noEdit }, rows, checklistService);
    expect(noEdit).not.toHaveBeenCalled();
    // Edit failures never fail the refresh.
    const failing = vi.fn().mockRejectedValue(new Error("403"));
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(
      service.ensureFwaBasesNewPlayersComponent({ id: "m5", components: [], edit: failing }, rows, checklistService),
    ).resolves.toBeUndefined();
  });

  it("replaces older public bases checklist rows and unpins pinned messages", async () => {
    const oldUnpin = vi.fn().mockResolvedValue(undefined);
    const resolveMessageForCleanup = vi.fn().mockResolvedValue({
      pinned: true,
      unpin: oldUnpin,
    });
    prismaMock.trackedMessage.findMany.mockResolvedValue([
      {
        id: "tracked-old-1",
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: "old-bases-message-1",
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
        referenceId: null,
        clanTag: "#PYPY",
        expiresAt: new Date("2026-06-13T22:00:00.000Z"),
        createdAt: new Date("2026-06-13T17:00:00.000Z"),
        metadata: {
          kind: "bases_checklist",
          createdByUserId: "user-1",
          createdAtIso: "2026-06-13T17:00:00.000Z",
          scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=alpha",
          checkedClanTags: [],
          rows: [
            {
              clanTag: "#PYPY",
              compactCopyLine: "Alpha | ⚫ | ❌ Bases not checked",
              badgeEmojiId: "111",
              badgeEmojiName: "alpha",
              badgeEmojiInline: "<:alpha:111>",
              warId: "1001",
              opponentTag: "#OPP1",
              warStartTimeIso: "2026-06-13T18:00:00.000Z",
              detailLines: null,
            },
          ],
        },
      },
    ] as any);

    await expect(
      trackedMessageService.replaceOlderFwaMatchChecklistMessages({
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: "new-bases-message-1",
        resolveMessageForCleanup,
      }),
    ).resolves.toBe(1);

    expect(resolveMessageForCleanup).toHaveBeenCalledWith({
      channelId: "channel-1",
      messageId: "old-bases-message-1",
    });
    expect(oldUnpin).toHaveBeenCalledTimes(1);
    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "old-bases-message-1" },
        data: expect.objectContaining({
          status: TRACKED_MESSAGE_STATUS.REPLACED,
        }),
      }),
    );
  });

  it("continues replacing older public bases checklist rows when an old message is missing", async () => {
    const resolveMessageForCleanup = vi.fn().mockResolvedValue(null);
    prismaMock.trackedMessage.findMany.mockResolvedValue([
      {
        id: "tracked-old-2",
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: "missing-bases-message-1",
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
        referenceId: null,
        clanTag: "#PYPY",
        expiresAt: new Date("2026-06-13T22:00:00.000Z"),
        createdAt: new Date("2026-06-13T17:00:00.000Z"),
        metadata: {
          kind: "bases_checklist",
          createdByUserId: "user-1",
          createdAtIso: "2026-06-13T17:00:00.000Z",
          scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=alpha",
          checkedClanTags: [],
          rows: [
            {
              clanTag: "#PYPY",
              compactCopyLine: "Alpha | ⚫ | ❌ Bases not checked",
              badgeEmojiId: "111",
              badgeEmojiName: "alpha",
              badgeEmojiInline: "<:alpha:111>",
              warId: "1001",
              opponentTag: "#OPP1",
              warStartTimeIso: "2026-06-13T18:00:00.000Z",
              detailLines: null,
            },
          ],
        },
      },
    ] as any);

    await expect(
      trackedMessageService.replaceOlderFwaMatchChecklistMessages({
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: "new-bases-message-1",
        resolveMessageForCleanup,
      }),
    ).resolves.toBe(1);

    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "missing-bases-message-1" },
        data: expect.objectContaining({
          status: TRACKED_MESSAGE_STATUS.REPLACED,
        }),
      }),
    );
  });

  it("does not replace older mail checklist rows when cleaning up bases checklists", async () => {
    const resolveMessageForCleanup = vi.fn().mockResolvedValue({
      pinned: true,
      unpin: vi.fn().mockResolvedValue(undefined),
    });
    prismaMock.trackedMessage.findMany.mockResolvedValue([
      {
        id: "tracked-mail-1",
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: "old-mail-message-1",
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
        referenceId: null,
        clanTag: "#PYPY",
        expiresAt: new Date("2026-06-13T22:00:00.000Z"),
        createdAt: new Date("2026-06-13T17:00:00.000Z"),
        metadata: {
          createdByUserId: "user-1",
          createdAtIso: "2026-06-13T17:00:00.000Z",
          scopeKey: "fwa_match_mail|guild=guild-1|clan=all|rows=alpha",
          checkedClanTags: [],
          rows: [
            {
              clanTag: "#PYPY",
              compactCopyLine: "📬 | 🟢 | ✅ | Alpha vs `Opp` (`#OPP1`)",
              badgeEmojiId: "111",
              badgeEmojiName: "alpha",
              badgeEmojiInline: "<:alpha:111>",
              contextKey: null,
            },
          ],
        },
      },
      {
        id: "tracked-bases-1",
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: "old-bases-message-1",
        featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
        status: TRACKED_MESSAGE_STATUS.ACTIVE,
        referenceId: null,
        clanTag: "#PYPY",
        expiresAt: new Date("2026-06-13T22:00:00.000Z"),
        createdAt: new Date("2026-06-13T17:00:00.000Z"),
        metadata: {
          kind: "bases_checklist",
          createdByUserId: "user-1",
          createdAtIso: "2026-06-13T17:00:00.000Z",
          scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=alpha",
          checkedClanTags: [],
          rows: [
            {
              clanTag: "#PYPY",
              compactCopyLine: "Alpha | ⚫ | ❌ Bases not checked",
              badgeEmojiId: "111",
              badgeEmojiName: "alpha",
              badgeEmojiInline: "<:alpha:111>",
              warId: "1001",
              opponentTag: "#OPP1",
              warStartTimeIso: "2026-06-13T18:00:00.000Z",
              detailLines: null,
            },
          ],
        },
      },
    ] as any);

    await expect(
      trackedMessageService.replaceOlderFwaMatchChecklistMessages({
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: "new-bases-message-1",
        resolveMessageForCleanup,
      }),
    ).resolves.toBe(1);

    expect(prismaMock.trackedMessage.update).toHaveBeenCalledTimes(1);
    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "old-bases-message-1" },
        data: expect.objectContaining({
          status: TRACKED_MESSAGE_STATUS.REPLACED,
        }),
      }),
    );
  });

  it("ignores expired base-swap rows when resolving the latest active tracked message", async () => {
    prismaMock.trackedMessage.findMany.mockResolvedValue([]);

    const found = await trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan({
      guildId: "guild-1",
      clanTag: "#PYPY",
    });

    expect(found).toBeNull();
    expect(prismaMock.trackedMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          expiresAt: expect.objectContaining({
            gt: expect.any(Date),
          }),
        }),
      }),
    );
  });

  it("resolves current-sync base-swap rows using explicit sync metadata", async () => {
    prismaMock.trackedMessage.findMany.mockResolvedValue([
      {
        id: "swap-unscoped",
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: "swap-message-unscoped",
        referenceId: null,
        clanTag: "#PYPY",
        createdAt: new Date("2026-05-13T16:30:00.000Z"),
        expiresAt: new Date("2026-05-13T18:30:00.000Z"),
        metadata: {
          clanKind: "FWA",
          clanName: "Alpha",
          createdByUserId: "user-1",
          createdAtIso: "2026-05-13T16:30:00.000Z",
          clanRoleId: null,
          swapReminder: true,
          entries: [],
        },
      } as any,
      {
        id: "swap-1",
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: "swap-message-1",
        referenceId: "fwa-base-swap:split-1",
        clanTag: "#PYPY",
        createdAt: new Date("2026-05-13T17:00:00.000Z"),
        expiresAt: new Date("2026-05-13T19:00:00.000Z"),
        metadata: {
          clanKind: "FWA",
          clanName: "Alpha",
          createdByUserId: "user-1",
          createdAtIso: "2026-05-13T17:00:00.000Z",
          syncMessageId: "sync-message-1",
          clanRoleId: null,
          swapReminder: false,
          renderVariant: "single",
          phaseTimingLine: null,
          alertEmoji: null,
          fwaAlertEmoji: null,
          layoutBulletEmoji: null,
          entries: [
            {
              position: 12,
              playerTag: "#P1",
              playerName: "PlayerOne",
              discordUserId: "discord-1",
              townhallLevel: 15,
              section: "base_errors",
              acknowledged: false,
            },
          ],
          layoutLinks: [],
        },
      } as any,
    ]);

    const found = await trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan({
      guildId: "guild-1",
      clanTag: "#PYPY",
      syncMessageId: "sync-message-1",
    });

    expect(found).toMatchObject({
      messageId: "swap-message-1",
      referenceId: "fwa-base-swap:split-1",
      metadata: expect.objectContaining({
        syncMessageId: "sync-message-1",
      }),
    });
  });

  it("resolves the newest successful primary base-swap message when split parts share createdAt", async () => {
    const createdAt = "2026-05-13T17:00:00.000Z";
    const makeCandidate = (messageId: string, renderVariant: string | null, persistedAt = createdAt) => {
      const row = makeUnscopedBaseSwapRow({
        id: `tracked-${messageId}`,
        messageId,
        clanTag: "#PYPY",
        createdAtIso: persistedAt,
      });
      row.metadata.syncMessageId = "sync-message-1";
      if (renderVariant) row.metadata.renderVariant = renderVariant;
      row.referenceId = "fwa-base-swap:publication";
      return row;
    };
    prismaMock.trackedMessage.findMany.mockResolvedValue([
      // A late database completion cannot make an older successful post current.
      makeCandidate("200000000000000101", null, "2026-05-13T17:05:00.000Z"),
      makeCandidate("200000000000000202", "split_part_2"),
      makeCandidate("200000000000000201", "split_part_1"),
    ]);

    const found = await trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan({
      guildId: "guild-1",
      clanTag: "#PYPY",
      syncMessageId: "sync-message-1",
    });

    expect(found?.messageId).toBe("200000000000000201");
  });

  it("does not let a late older base-swap persistence replace a newer Discord post", async () => {
    const existing = makeUnscopedBaseSwapRow({
      id: "tracked-newer",
      messageId: "200000000000000201",
      clanTag: "#PYPY",
      createdAtIso: "2026-05-13T17:00:00.000Z",
    });
    existing.expiresAt = new Date("2030-05-13T19:00:00.000Z");
    existing.metadata.renderVariant = "single";
    prismaMock.trackedMessage.findMany.mockResolvedValue([existing]);

    await trackedMessageService.createFwaBaseSwapTrackedMessages({
      guildId: "guild-1",
      clanTag: "#PYPY",
      expiresAt: new Date("2026-05-13T19:00:00.000Z"),
      syncMessageId: "sync-message-1",
      messages: [{
        channelId: "channel-1",
        messageId: "200000000000000101",
        metadata: {
          clanKind: "FWA",
          clanName: "Alpha",
          createdByUserId: "user-1",
          createdAtIso: "2026-05-13T17:00:00.000Z",
          entries: [{
            position: 1,
            playerTag: "#AAA111",
            playerName: "Alpha",
            discordUserId: null,
            townhallLevel: 17,
            section: "war_bases",
            acknowledged: false,
          }],
          renderVariant: "single",
          swapReminder: false,
        } as any,
      }],
    });

    expect(prismaMock.$executeRaw).toHaveBeenCalledOnce();

    expect(prismaMock.trackedMessage.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.trackedMessage.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { messageId: "200000000000000101" },
      create: expect.objectContaining({ status: TRACKED_MESSAGE_STATUS.REPLACED }),
      update: expect.objectContaining({ status: TRACKED_MESSAGE_STATUS.REPLACED }),
    }));

    prismaMock.trackedMessage.updateMany.mockClear();
    await trackedMessageService.createFwaBaseSwapTrackedMessages({
      guildId: "guild-1",
      clanTag: "#PYPY",
      expiresAt: new Date("2026-05-13T19:00:00.000Z"),
      syncMessageId: "sync-message-1",
      messages: [{
        channelId: "channel-1",
        messageId: "200000000000000202",
        metadata: {
          clanKind: "FWA",
          clanName: "Alpha",
          createdByUserId: "user-1",
          createdAtIso: "2026-05-13T17:00:00.000Z",
          entries: [{
            position: 1,
            playerTag: "#AAA111",
            playerName: "Alpha",
            discordUserId: null,
            townhallLevel: 17,
            section: "war_bases",
            acknowledged: false,
          }],
          renderVariant: "single",
          swapReminder: false,
        } as any,
      }],
    });

    expect(prismaMock.trackedMessage.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: TRACKED_MESSAGE_STATUS.REPLACED },
    }));
    expect(prismaMock.trackedMessage.upsert).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { messageId: "200000000000000202" },
      create: expect.objectContaining({ status: TRACKED_MESSAGE_STATUS.ACTIVE }),
      update: expect.objectContaining({ status: TRACKED_MESSAGE_STATUS.ACTIVE }),
    }));

    existing.status = TRACKED_MESSAGE_STATUS.COMPLETED;
    prismaMock.trackedMessage.updateMany.mockClear();
    await trackedMessageService.createFwaBaseSwapTrackedMessages({
      guildId: "guild-1",
      clanTag: "#PYPY",
      expiresAt: new Date("2026-05-13T19:00:00.000Z"),
      syncMessageId: "sync-message-1",
      messages: [{
        channelId: "channel-1",
        messageId: "200000000000000151",
        metadata: {
          clanKind: "FWA",
          clanName: "Alpha",
          createdByUserId: "user-1",
          createdAtIso: "2026-05-13T17:00:00.000Z",
          entries: [{
            position: 1,
            playerTag: "#AAA111",
            playerName: "Alpha",
            discordUserId: null,
            townhallLevel: 17,
            section: "war_bases",
            acknowledged: false,
          }],
          renderVariant: "single",
          swapReminder: false,
        } as any,
      }],
    });

    expect(prismaMock.trackedMessage.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.trackedMessage.upsert).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { messageId: "200000000000000151" },
      create: expect.objectContaining({ status: TRACKED_MESSAGE_STATUS.REPLACED }),
      update: expect.objectContaining({ status: TRACKED_MESSAGE_STATUS.REPLACED }),
    }));
  });

  it("carries a same-war base-swap link only while its exact primary remains current", async () => {
    const tracked = makeBasesTrackedChecklistRow() as any;
    tracked.metadata.rows[0].baseSwapJumpUrl =
      "https://discord.com/channels/guild-1/channel-1/200000000000000101";
    prismaMock.trackedMessage.findUnique.mockResolvedValue(tracked);
    const currentPrimary = makeUnscopedBaseSwapRow({
      id: "tracked-current-base-swap",
      messageId: "200000000000000202",
      clanTag: "#PYPY",
      createdAtIso: "2026-06-13T18:00:00.000Z",
    });
    currentPrimary.expiresAt = new Date("2030-06-13T22:00:00.000Z");
    currentPrimary.metadata.syncMessageId = "sync-message-1";
    currentPrimary.metadata.renderVariant = "single";
    prismaMock.trackedMessage.findMany.mockResolvedValue([currentPrimary]);
    prismaMock.trackedMessage.updateMany.mockResolvedValue({ count: 1 });

    const edit = vi.fn().mockResolvedValue(undefined);
    await expect(trackedMessageService.refreshFwaMatchChecklistMessage({
      id: tracked.messageId,
      reactions: { cache: new Map() },
      edit,
    } as any, null, {
      expectedReferenceId: "sync-message-1",
      updateRows: (rows) => rows,
    })).resolves.toBe(true);

    expect(prismaMock.trackedMessage.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        metadata: expect.objectContaining({
          rows: [expect.not.objectContaining({ baseSwapJumpUrl: expect.any(String) })],
        }),
      }),
    }));
  });

  it("resolves completed current-sync base-swap rows using explicit sync metadata", async () => {
    prismaMock.trackedMessage.findMany.mockResolvedValue([
      {
        id: "swap-completed-1",
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: "swap-message-completed-1",
        referenceId: "fwa-base-swap:split-1",
        clanTag: "#PYPY",
        createdAt: new Date("2026-05-13T17:10:00.000Z"),
        expiresAt: new Date("2026-05-13T19:10:00.000Z"),
        status: TRACKED_MESSAGE_STATUS.COMPLETED,
        metadata: {
          clanKind: "FWA",
          clanName: "Alpha",
          createdByUserId: "user-1",
          createdAtIso: "2026-05-13T17:10:00.000Z",
          syncMessageId: "sync-message-1",
          clanRoleId: null,
          swapReminder: false,
          renderVariant: "single",
          phaseTimingLine: null,
          alertEmoji: null,
          fwaAlertEmoji: null,
          layoutBulletEmoji: null,
          entries: [
            {
              position: 12,
              playerTag: "#P1",
              playerName: "PlayerOne",
              discordUserId: "discord-1",
              townhallLevel: 15,
              section: "base_errors",
              acknowledged: true,
            },
          ],
          layoutLinks: [],
        },
      } as any,
    ]);

    const found = await trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan({
      guildId: "guild-1",
      clanTag: "#PYPY",
      syncMessageId: "sync-message-1",
    });

    expect(found).toMatchObject({
      messageId: "swap-message-completed-1",
      status: TRACKED_MESSAGE_STATUS.COMPLETED,
      metadata: expect.objectContaining({
        syncMessageId: "sync-message-1",
      }),
    });
  });

  it("does not fall back to an unscoped active base-swap row when a sync identity is supplied", async () => {
    prismaMock.trackedMessage.findMany.mockResolvedValue([
      {
        id: "swap-sync-other",
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: "swap-message-sync-other",
        referenceId: "fwa-base-swap:split-2",
        clanTag: "#PYPY",
        createdAt: new Date("2026-05-13T18:00:00.000Z"),
        expiresAt: new Date("2026-05-13T20:00:00.000Z"),
        metadata: {
          clanKind: "FWA",
          clanName: "Alpha",
          createdByUserId: "user-1",
          createdAtIso: "2026-05-13T18:00:00.000Z",
          syncMessageId: "sync-message-2",
          clanRoleId: null,
          swapReminder: false,
          renderVariant: "single",
          phaseTimingLine: null,
          alertEmoji: null,
          fwaAlertEmoji: null,
          layoutBulletEmoji: null,
          entries: [],
          layoutLinks: [],
        },
      } as any,
      {
        id: "swap-unscoped",
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: "swap-message-unscoped",
        referenceId: null,
        clanTag: "#PYPY",
        createdAt: new Date("2026-05-13T17:30:00.000Z"),
        expiresAt: new Date("2026-05-13T19:30:00.000Z"),
        metadata: {
          clanKind: "FWA",
          clanName: "Alpha",
          createdByUserId: "user-1",
          createdAtIso: "2026-05-13T17:30:00.000Z",
          clanRoleId: null,
          swapReminder: true,
          entries: [
            {
              position: 1,
              playerTag: "#AAA",
              playerName: "Alpha",
              discordUserId: null,
              townhallLevel: 15,
              section: "fwa_bases",
              acknowledged: false,
            },
          ],
        },
      } as any,
    ]);
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);

    const found = await trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan({
      guildId: "guild-1",
      clanTag: "#PYPY",
      syncMessageId: "sync-message-1",
    });

    expect(found).toBeNull();
    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringContaining("selection=rejected_stale_unscoped"),
    );
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining("selection=no_match"));
  });

  it("matches a current-war unscoped active row when the sync root is absent", async () => {
    const row = makeUnscopedBaseSwapRow({
      id: "swap-current-active",
      messageId: "swap-current-active-message",
      clanTag: "#PYPY",
      createdAtIso: "2026-06-13T14:00:00.000Z",
    });
    prismaMock.trackedMessage.findMany.mockResolvedValue([row]);
    await expect(
      trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan({
        guildId: "guild-1",
        clanTag: "#PYPY",
        syncMessageId: null,
        currentWar: {
          warId: 1001,
          opponentTag: "#OPP1",
          prepStartTime: new Date("2026-06-13T13:00:00.000Z"),
          startTime: new Date("2026-06-13T18:00:00.000Z"),
          endTime: new Date("2026-06-14T18:00:00.000Z"),
        },
      }),
    ).resolves.toMatchObject({ messageId: "swap-current-active-message", status: "ACTIVE" });
  });

  it("matches a current-war unscoped completed row when the sync root is absent", async () => {
    const row = makeUnscopedBaseSwapRow({
      id: "swap-current-completed",
      messageId: "swap-current-completed-message",
      clanTag: "#PYPY",
      createdAtIso: "2026-06-13T14:00:00.000Z",
    });
    row.status = TRACKED_MESSAGE_STATUS.COMPLETED;
    prismaMock.trackedMessage.findMany.mockResolvedValue([row]);
    await expect(
      trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan({
        guildId: "guild-1",
        clanTag: "#PYPY",
        currentWar: {
          warId: 1001,
          opponentTag: "#OPP1",
          prepStartTime: new Date("2026-06-13T13:00:00.000Z"),
          startTime: new Date("2026-06-13T18:00:00.000Z"),
          endTime: new Date("2026-06-14T18:00:00.000Z"),
        },
      }),
    ).resolves.toMatchObject({ messageId: "swap-current-completed-message", status: "COMPLETED" });
  });

  it("rejects an unscoped row created before the current war prep window", async () => {
    prismaMock.trackedMessage.findMany.mockResolvedValue([
      makeUnscopedBaseSwapRow({
        id: "swap-previous-war",
        messageId: "swap-previous-war-message",
        clanTag: "#PYPY",
        createdAtIso: "2026-06-13T12:59:59.000Z",
      }),
    ]);
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    await expect(
      trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan({
        guildId: "guild-1",
        clanTag: "#PYPY",
        currentWar: {
          warId: 1001,
          opponentTag: "#OPP1",
          prepStartTime: new Date("2026-06-13T13:00:00.000Z"),
          startTime: new Date("2026-06-13T18:00:00.000Z"),
          endTime: new Date("2026-06-14T18:00:00.000Z"),
        },
      }),
    ).resolves.toBeNull();
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining("selection=rejected_previous_war_unscoped"));
  });

  it("fails closed for a legacy unscoped row when no safe current-war boundary exists", async () => {
    prismaMock.trackedMessage.findMany.mockResolvedValue([
      makeUnscopedBaseSwapRow({
        id: "swap-ambiguous",
        messageId: "swap-ambiguous-message",
        clanTag: "#PYPY",
        createdAtIso: "2026-06-13T14:00:00.000Z",
      }),
    ]);
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    await expect(
      trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan({
        guildId: "guild-1",
        clanTag: "#PYPY",
        syncMessageId: null,
      }),
    ).resolves.toBeNull();
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining("selection=no_safe_current_war_candidate"));
  });

  it("rejects persisted unscoped war identity from a different war", async () => {
    const row = makeUnscopedBaseSwapRow({
      id: "swap-stale-identity",
      messageId: "swap-stale-identity-message",
      clanTag: "#PYPY",
      createdAtIso: "2026-06-13T14:00:00.000Z",
    });
    row.metadata.warId = 999;
    row.metadata.warStartTimeIso = "2026-06-13T18:00:00.000Z";
    row.metadata.opponentTag = "#OLDOPP";
    prismaMock.trackedMessage.findMany.mockResolvedValue([row]);
    await expect(
      trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan({
        guildId: "guild-1",
        clanTag: "#PYPY",
        currentWar: {
          warId: 1001,
          opponentTag: "#OPP1",
          prepStartTime: new Date("2026-06-13T13:00:00.000Z"),
          startTime: new Date("2026-06-13T18:00:00.000Z"),
          endTime: new Date("2026-06-14T18:00:00.000Z"),
        },
      }),
    ).resolves.toBeNull();
  });

  it("resolves the latest relevant expired sync post for a clan war in the real 24h prep-window case", async () => {
    vi.mocked(trackedMessageService.resolveLatestRelevantSyncPostForClanWar).mockRestore();
    prismaMock.trackedMessage.findMany.mockResolvedValue([
      {
        id: "sync-old-1",
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: "sync-message-old",
        referenceId: null,
        createdAt: new Date("2026-05-12T12:00:00.000Z"),
        expiresAt: new Date("2026-05-12T13:00:00.000Z"),
        metadata: {
          syncTimeIso: "2026-05-12T12:00:00.000Z",
          syncEpochSeconds: 1778587200,
          roleId: "role-1",
          clans: [
            {
              code: "RR",
              clanTag: "#PYPY",
              clanName: "Alpha",
              emojiId: "111",
              emojiName: "rr",
              emojiInline: "<:rr:111>",
            },
          ],
        },
      } as any,
      {
        id: "sync-relevant-1",
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: "sync-message-relevant",
        referenceId: null,
        createdAt: new Date("2026-06-05T11:20:00.000Z"),
        expiresAt: new Date("2026-06-05T12:20:00.000Z"),
        metadata: {
          syncTimeIso: "2026-06-05T11:20:00.000Z",
          syncEpochSeconds: Math.floor(new Date("2026-06-05T11:20:00.000Z").getTime() / 1000),
          roleId: "role-1",
          clans: [
            {
              code: "RR",
              clanTag: "#PYPY",
              clanName: "Alpha",
              emojiId: "111",
              emojiName: "rr",
              emojiInline: "<:rr:111>",
            },
          ],
        },
      } as any,
      {
        id: "sync-irrelevant-1",
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: "sync-message-irrelevant",
        referenceId: null,
        createdAt: new Date("2026-06-05T10:30:00.000Z"),
        expiresAt: new Date("2026-06-05T11:30:00.000Z"),
        metadata: {
          syncTimeIso: "2026-06-05T10:30:00.000Z",
          syncEpochSeconds: Math.floor(new Date("2026-06-05T10:30:00.000Z").getTime() / 1000),
          roleId: "role-1",
          clans: [
            {
              code: "TWC",
              clanTag: "#ZZZZ",
              clanName: "Other",
              emojiId: "222",
              emojiName: "twc",
              emojiInline: "<:twc:222>",
            },
          ],
        },
      } as any,
    ]);

    await expect(
      trackedMessageService.resolveLatestRelevantSyncPostForClanWar({
        guildId: "guild-1",
        clanTag: "#PYPY",
        battleDayStart: new Date("2026-06-06T11:20:00.000Z"),
        prepStartTime: new Date("2026-06-05T11:20:00.000Z"),
        now: new Date("2026-06-06T12:00:00.000Z"),
      }),
    ).resolves.toBe("sync-message-relevant");
  });

  it("rejects stale prior-sync rows that are too old for the current battle day", async () => {
    vi.mocked(trackedMessageService.resolveLatestRelevantSyncPostForClanWar).mockRestore();
    prismaMock.trackedMessage.findMany.mockResolvedValue([
      {
        id: "sync-stale-1",
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: "sync-message-stale",
        referenceId: null,
        createdAt: new Date("2026-06-03T11:20:00.000Z"),
        expiresAt: new Date("2026-06-03T12:20:00.000Z"),
        metadata: {
          syncTimeIso: "2026-06-03T11:20:00.000Z",
          syncEpochSeconds: Math.floor(new Date("2026-06-03T11:20:00.000Z").getTime() / 1000),
          roleId: "role-1",
          clans: [
            {
              code: "RR",
              clanTag: "#PYPY",
              clanName: "Alpha",
              emojiId: "111",
              emojiName: "rr",
              emojiInline: "<:rr:111>",
            },
          ],
        },
      } as any,
    ]);

    await expect(
      trackedMessageService.resolveLatestRelevantSyncPostForClanWar({
        guildId: "guild-1",
        clanTag: "#PYPY",
        battleDayStart: new Date("2026-06-06T11:20:00.000Z"),
        prepStartTime: new Date("2026-06-05T11:20:00.000Z"),
        now: new Date("2026-06-06T12:00:00.000Z"),
      }),
    ).resolves.toBeNull();
  });

  it("rejects sync posts that do not include the clan in metadata", async () => {
    vi.mocked(trackedMessageService.resolveLatestRelevantSyncPostForClanWar).mockRestore();
    prismaMock.trackedMessage.findMany.mockResolvedValue([
      {
        id: "sync-mismatch-1",
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: "sync-message-mismatch",
        referenceId: null,
        createdAt: new Date("2026-06-05T11:20:00.000Z"),
        expiresAt: new Date("2026-06-05T12:20:00.000Z"),
        metadata: {
          syncTimeIso: "2026-06-05T11:20:00.000Z",
          syncEpochSeconds: Math.floor(new Date("2026-06-05T11:20:00.000Z").getTime() / 1000),
          roleId: "role-1",
          clans: [
            {
              code: "RR",
              clanTag: "#AAAA",
              clanName: "Other",
              emojiId: "111",
              emojiName: "rr",
              emojiInline: "<:rr:111>",
            },
          ],
        },
      } as any,
    ]);

    await expect(
      trackedMessageService.resolveLatestRelevantSyncPostForClanWar({
        guildId: "guild-1",
        clanTag: "#PYPY",
        battleDayStart: new Date("2026-06-06T11:20:00.000Z"),
        prepStartTime: new Date("2026-06-05T11:20:00.000Z"),
        now: new Date("2026-06-06T12:00:00.000Z"),
      }),
    ).resolves.toBeNull();
  });

  it("repairs stale legacy bases checklist markers without touching current-sync base-swap rows", async () => {
    vi.spyOn(trackedMessageService, "resolveLatestSyncPost").mockResolvedValue({
      id: "sync-tracked-2",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "sync-message-2",
      referenceId: null,
      clanTag: null,
      createdAt: new Date("2026-06-13T18:00:00.000Z"),
      expiresAt: null,
      metadata: {} as any,
    } as any);

    prismaMock.trackedMessage.findMany.mockImplementation(async ({ where }: any) => {
      if (
        where?.featureType === TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST &&
        where?.status === TRACKED_MESSAGE_STATUS.ACTIVE
      ) {
        return [
          {
            id: "legacy-bases-1",
            messageId:
              "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=1001|opponent=OPP1|start=2026-06-13T18:00:00.000Z",
            referenceId: null,
            createdAt: new Date("2026-06-13T17:59:00.000Z"),
            metadata: {
              kind: "bases_completion",
              createdByUserId: "user-1",
              createdAtIso: "2026-06-13T17:59:00.000Z",
              clanTag: "#PYPY",
              clanName: "Alpha",
              checked: true,
              warId: "1001",
              opponentTag: "#OPP1",
              warStartTimeIso: "2026-06-13T18:00:00.000Z",
            },
          },
        ];
      }
      if (
        where?.featureType === TRACKED_MESSAGE_FEATURE_TYPE.FWA_BASE_SWAP &&
        where?.status === TRACKED_MESSAGE_STATUS.ACTIVE
      ) {
        return [
          {
            id: "base-swap-old-1",
            createdAt: new Date("2026-06-13T17:30:00.000Z"),
            expiresAt: new Date("2026-06-13T19:00:00.000Z"),
            metadata: {
              clanKind: "FWA",
              clanName: "Alpha",
              createdByUserId: "user-1",
              createdAtIso: "2026-06-13T17:30:00.000Z",
              clanRoleId: null,
              swapReminder: true,
              entries: [
                {
                  position: 1,
                  playerTag: "#AAA",
                  playerName: "Alpha",
                  discordUserId: null,
                  townhallLevel: 15,
                  section: "fwa_bases",
                  acknowledged: false,
                },
              ],
            },
          },
          {
            id: "base-swap-expired-1",
            createdAt: new Date("2026-06-13T18:30:00.000Z"),
            expiresAt: new Date("2026-06-13T17:45:00.000Z"),
            metadata: {
              clanKind: "FWA",
              clanName: "Alpha",
              createdByUserId: "user-1",
              createdAtIso: "2026-06-13T18:30:00.000Z",
              clanRoleId: null,
              swapReminder: true,
              entries: [
                {
                  position: 1,
                  playerTag: "#BBB",
                  playerName: "Bravo",
                  discordUserId: null,
                  townhallLevel: 15,
                  section: "fwa_bases",
                  acknowledged: false,
                },
              ],
            },
          },
          {
            id: "base-swap-current-1",
            createdAt: new Date("2026-06-13T18:15:00.000Z"),
            expiresAt: new Date("2026-06-13T20:00:00.000Z"),
            metadata: {
              clanKind: "FWA",
              clanName: "Alpha",
              createdByUserId: "user-1",
              createdAtIso: "2026-06-13T18:15:00.000Z",
              syncMessageId: "sync-message-2",
              clanRoleId: null,
              swapReminder: true,
              entries: [
                {
                  position: 1,
                  playerTag: "#CCC",
                  playerName: "Charlie",
                  discordUserId: null,
                  townhallLevel: 15,
                  section: "fwa_bases",
                  acknowledged: false,
                },
              ],
            },
          },
          {
            id: "base-swap-future-1",
            createdAt: new Date("2026-06-13T19:30:00.000Z"),
            expiresAt: new Date("2026-06-13T20:00:00.000Z"),
            metadata: {
              clanKind: "FWA",
              clanName: "Alpha",
              createdByUserId: "user-1",
              createdAtIso: "2026-06-13T19:30:00.000Z",
              clanRoleId: null,
              swapReminder: true,
              entries: [
                {
                  position: 1,
                  playerTag: "#DDD",
                  playerName: "Delta",
                  discordUserId: null,
                  townhallLevel: 15,
                  section: "fwa_bases",
                  acknowledged: false,
                },
              ],
            },
          },
        ];
      }
      return [];
    });

    const summary = await trackedMessageService.repairStaleFwaBasesChecklistState({
      guildId: "guild-1",
      apply: true,
      now: new Date("2026-06-13T18:45:00.000Z"),
    });

    expect(summary).toMatchObject({
      guildId: "guild-1",
      currentSyncMessageId: "sync-message-2",
      dryRun: false,
      basesCompletionCandidates: 1,
      basesCompletionReplaced: 1,
      baseSwapCandidates: 2,
      baseSwapExpiredCandidates: 1,
      baseSwapOlderThanCurrentSyncCandidates: 1,
      baseSwapReplaced: 2,
    });
    expect(prismaMock.trackedMessage.updateMany).toHaveBeenCalledTimes(2);
    expect(prismaMock.trackedMessage.updateMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: expect.objectContaining({
          id: { in: ["legacy-bases-1"] },
          featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
          status: TRACKED_MESSAGE_STATUS.ACTIVE,
        }),
        data: expect.objectContaining({
          status: TRACKED_MESSAGE_STATUS.REPLACED,
        }),
      }),
    );
    expect(prismaMock.trackedMessage.updateMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: expect.objectContaining({
          guildId: "guild-1",
          id: {
            in: expect.arrayContaining([
              "base-swap-old-1",
              "base-swap-expired-1",
            ]),
          },
          featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_BASE_SWAP,
          status: TRACKED_MESSAGE_STATUS.ACTIVE,
        }),
        data: expect.objectContaining({
          status: TRACKED_MESSAGE_STATUS.REPLACED,
        }),
      }),
    );
  });

  it("ignores a future sync post when deciding whether to replace legacy bases completion rows", async () => {
    prismaMock.trackedMessage.findFirst.mockImplementation(async (query: any) => {
      expect(query).toMatchObject({
        where: expect.objectContaining({
          guildId: "guild-1",
          referenceId: null,
          featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST,
          OR: [
            { remindAt: null },
            {
              remindAt: {
                lte: new Date("2026-06-13T18:45:00.000Z"),
              },
            },
          ],
        }),
      });
      return null;
    });

    prismaMock.trackedMessage.findMany.mockImplementation(async ({ where }: any) => {
      if (
        where?.featureType === TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST &&
        where?.status === TRACKED_MESSAGE_STATUS.ACTIVE
      ) {
        return [
          {
            id: "legacy-bases-current",
            messageId:
              "fwa_match_checklist_bases_completion|guild=guild-1|clan=#LQQ99UV8|war=1000418|opponent=OPP1|start=2026-06-13T18:00:00.000Z",
            referenceId: null,
            createdAt: new Date("2026-06-13T18:10:00.000Z"),
            metadata: {
              kind: "bases_completion",
              createdByUserId: "user-1",
              createdAtIso: "2026-06-13T18:10:00.000Z",
              clanTag: "#LQQ99UV8",
              clanName: "Zero Gravity",
              checked: true,
              warId: "1000418",
              opponentTag: "#902PQVRL",
              warStartTimeIso: "2026-06-13T18:00:00.000Z",
            },
          },
        ];
      }
      return [];
    });

    const summary = await trackedMessageService.repairStaleFwaBasesChecklistState({
      guildId: "guild-1",
      apply: true,
      now: new Date("2026-06-13T18:45:00.000Z"),
    });

    expect(summary).toMatchObject({
      guildId: "guild-1",
      currentSyncMessageId: null,
      dryRun: false,
      basesCompletionCandidates: 0,
      basesCompletionReplaced: 0,
      baseSwapCandidates: 0,
      baseSwapReplaced: 0,
    });
    expect(prismaMock.trackedMessage.updateMany).not.toHaveBeenCalled();
  });

  it("creates and dedupes a bases checklist reminder marker per clan war bucket", async () => {
    prismaMock.trackedMessage.create.mockResolvedValueOnce(undefined);

    await expect(
      trackedMessageService.claimFwaBasesChecklistReminderMarker({
        guildId: "guild-1",
        channelId: "channel-1",
        clanTag: "#PYPY",
        clanName: "Alpha",
        warId: 1001,
        opponentTag: "#OPP1",
        warStartTime: new Date("2026-06-13T18:00:00.000Z"),
        bucketHours: 6,
        destinationChannelId: "leader-channel-1",
        destinationChannelKind: "leader",
        clanRoleId: "role-1",
        createdByUserId: "user-1",
        createdAtIso: "2026-06-13T12:00:00.000Z",
      }),
    ).resolves.toBe(true);

    expect(prismaMock.trackedMessage.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          messageId:
            "fwa_match_checklist_bases_reminder|guild=guild-1|clan=#PYPY|war=1001|opponent=OPP1|start=2026-06-13T18:00:00.000Z|bucket=6",
          featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
          status: TRACKED_MESSAGE_STATUS.ACTIVE,
          metadata: expect.objectContaining({
            kind: "bases_check_reminder",
            clanTag: "#PYPY",
            bucketHours: 6,
            destinationChannelKind: "leader",
          }),
        }),
      }),
    );

    prismaMock.trackedMessage.create.mockRejectedValueOnce({ code: "P2002" });
    prismaMock.trackedMessage.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(
      trackedMessageService.claimFwaBasesChecklistReminderMarker({
        guildId: "guild-1",
        channelId: "channel-1",
        clanTag: "#PYPY",
        warId: 1001,
        opponentTag: "#OPP1",
        warStartTime: new Date("2026-06-13T18:00:00.000Z"),
        bucketHours: 6,
      }),
    ).resolves.toBe(false);
  });

  it("keeps reminder markers scoped to the current war identity", async () => {
    prismaMock.trackedMessage.create.mockResolvedValue(undefined);

    await expect(
      trackedMessageService.claimFwaBasesChecklistReminderMarker({
        guildId: "guild-1",
        channelId: "channel-1",
        clanTag: "#PYPY",
        clanName: "Alpha",
        warId: 1001,
        opponentTag: "#OPP1",
        warStartTime: new Date("2026-06-13T18:00:00.000Z"),
        bucketHours: 6,
        createdByUserId: "user-1",
        createdAtIso: "2026-06-13T12:00:00.000Z",
      }),
    ).resolves.toBe(true);

    await expect(
      trackedMessageService.claimFwaBasesChecklistReminderMarker({
        guildId: "guild-1",
        channelId: "channel-1",
        clanTag: "#PYPY",
        clanName: "Alpha",
        warId: 1002,
        opponentTag: "#OPP2",
        warStartTime: new Date("2026-06-20T18:00:00.000Z"),
        bucketHours: 6,
        createdByUserId: "user-1",
        createdAtIso: "2026-06-20T12:00:00.000Z",
      }),
    ).resolves.toBe(true);

    expect(prismaMock.trackedMessage.create).toHaveBeenCalledTimes(2);
    expect(String(prismaMock.trackedMessage.create.mock.calls[0]?.[0]?.data?.messageId ?? "")).toContain(
      "war=1001",
    );
    expect(String(prismaMock.trackedMessage.create.mock.calls[1]?.[0]?.data?.messageId ?? "")).toContain(
      "war=1002",
    );
  });

  it("releases only its own unsent reminder marker and allows that bucket to be claimed again", async () => {
    const markerMetadata = {
      kind: "bases_check_reminder",
      createdByUserId: "system",
      createdAtIso: "2026-06-13T12:00:00.000Z",
      guildId: "guild-1",
      clanTag: "#PYPY",
      clanName: "Alpha",
      warId: "1001",
      opponentTag: "OPP1",
      warStartTimeIso: "2026-06-13T18:00:00.000Z",
      bucketHours: 6,
      destinationChannelId: "leader-channel-1",
      destinationChannelKind: "leader",
      clanRoleId: "role-1",
    };
    const markerRow = {
      id: "marker-1",
      guildId: "guild-1",
      channelId: "leader-channel-1",
      messageId:
        "fwa_match_checklist_bases_reminder|guild=guild-1|clan=#PYPY|war=1001|opponent=OPP1|start=2026-06-13T18:00:00.000Z|bucket=6",
      featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
      status: TRACKED_MESSAGE_STATUS.ACTIVE,
      metadata: markerMetadata,
    };
    prismaMock.trackedMessage.findUnique.mockResolvedValueOnce(markerRow as any);
    prismaMock.trackedMessage.updateMany.mockResolvedValueOnce({ count: 1 });

    await expect(
      trackedMessageService.releaseFwaBasesChecklistReminderMarker({
        guildId: "guild-1",
        clanTag: "#PYPY",
        warId: 1001,
        opponentTag: "#OPP1",
        warStartTime: new Date("2026-06-13T18:00:00.000Z"),
        bucketHours: 6,
        claimCreatedAtIso: markerMetadata.createdAtIso,
      }),
    ).resolves.toBe(true);
    expect(prismaMock.trackedMessage.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "marker-1",
          status: TRACKED_MESSAGE_STATUS.ACTIVE,
        }),
        data: { status: TRACKED_MESSAGE_STATUS.REPLACED },
      }),
    );

    prismaMock.trackedMessage.create.mockRejectedValueOnce({ code: "P2002" });
    prismaMock.trackedMessage.updateMany.mockResolvedValueOnce({ count: 1 });
    await expect(
      trackedMessageService.claimFwaBasesChecklistReminderMarker({
        guildId: "guild-1",
        channelId: "leader-channel-1",
        clanTag: "#PYPY",
        warId: 1001,
        opponentTag: "#OPP1",
        warStartTime: new Date("2026-06-13T18:00:00.000Z"),
        bucketHours: 6,
        createdAtIso: "2026-06-13T12:00:01.000Z",
      }),
    ).resolves.toBe(true);
  });

  it("builds checklist rows from compact copy text without duplicating the checklist column", () => {
    const rows = makeTrackedChecklistRow().metadata.rows;

    expect(rows[0]).toMatchObject({
      clanTag: "RR",
      compactCopyLine: "📬 | 🟢 | RR vs `Bravo` (`#B1`)",
      badgeEmojiId: "111",
      badgeEmojiName: "rr",
      badgeEmojiInline: "<:rr:111>",
    });
    expect(rows[1]).toMatchObject({
      clanTag: "TWC",
      compactCopyLine: "📭 | 🔴 | TWC vs `Delta` (`#D2`)",
      badgeEmojiId: "222",
      badgeEmojiName: "twc",
      badgeEmojiInline: "<:twc:222>",
    });

    expect(
      buildFwaMatchChecklistContent({
        rows,
        checkedClanTags: [],
      }),
    ).toBe(
      "📬 | 🟢 | ☐ | RR vs `Bravo` (`#B1`)\n📭 | 🔴 | ☐ | TWC vs `Delta` (`#D2`)",
    );
    expect(
      buildFwaMatchChecklistContent({
        rows,
        checkedClanTags: ["#RR"],
      }),
    ).toBe(
      "📬 | 🟢 | ✅ | RR vs `Bravo` (`#B1`)\n📭 | 🔴 | ☐ | TWC vs `Delta` (`#D2`)",
    );
  });

  it("does not infer Mail completion from a reaction cache during ordinary refresh", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue(makeTrackedChecklistRow());
    const setBasesCompletion = vi.spyOn(
      trackedMessageService,
      "setFwaMatchChecklistBasesCompletion",
    );

    const edit = vi.fn().mockResolvedValue(undefined);
    const message = {
      id: "checklist-message-1",
      reactions: {
        cache: new Map([
          [
            "rr",
            {
              emoji: { id: "111", name: "rr" },
              count: 1,
              me: false,
            },
          ],
          [
            "twc",
            {
              emoji: { id: "222", name: "twc" },
              count: 1,
              me: true,
            },
          ],
        ]),
      },
      edit,
    };

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any),
    ).resolves.toBe(true);

    const payload = edit.mock.calls[0]?.[0] as any;
    expect(payload.content).toBe(
      buildFwaMatchChecklistMessageContent({
        rows: makeTrackedChecklistRow().metadata.rows,
        checkedClanTags: [],
      }),
    );
    expect(payload.content).toContain("# Clan Mail Checklist");
    expect(payload.content).toContain(
      "React with your clan's badge to indicate that the in-game mails have been sent.",
    );
    expect(payload.content).toContain("📬 | 🟢 | ☐ | RR vs `Bravo` (`#B1`)");
    expect(payload.content).toContain("📭 | 🔴 | ☐ | TWC vs `Delta` (`#D2`)");
    expect(setBasesCompletion).not.toHaveBeenCalled();
  });
  it("rebuilds refreshed checklist content from supplied current match rows", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue(makeTrackedChecklistRow());

    const edit = vi.fn().mockResolvedValue(undefined);
    const currentRows = [
      {
        clanTag: "RR",
        compactCopyLine: "📬 | 🟢 | RR vs `Charlie` (`#C3`)",
        badgeEmojiId: "111",
        badgeEmojiName: "rr",
        badgeEmojiInline: "<:rr:111>",
        contextKey: "ctx-rr-current",
      },
      {
        clanTag: "TWC",
        compactCopyLine: "📭 | 🔴 | TWC vs `Delta` (`#D2`)",
        badgeEmojiId: "222",
        badgeEmojiName: "twc",
        badgeEmojiInline: "<:twc:222>",
        contextKey: "ctx-twc-current",
      },
    ];
    const message = {
      id: "checklist-message-1",
      reactions: {
        cache: new Map([
          [
            "rr",
            {
              emoji: { id: "111", name: "rr" },
              count: 1,
              me: false,
            },
          ],
        ]),
      },
      edit,
    };

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(
        message as any,
        null,
        { rows: currentRows as any, scopeKey: "scope-key-current" },
      ),
    ).resolves.toBe(true);

    const payload = edit.mock.calls[0]?.[0] as any;
    expect(payload.content).toBe(
      buildFwaMatchChecklistMessageContent({
        rows: currentRows as any,
        checkedClanTags: [],
      }),
    );
    expect(payload.content).toContain("# Clan Mail Checklist");
    expect(payload.content).toContain("Charlie");
    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "checklist-message-1" },
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            scopeKey: "scope-key-current",
            rows: currentRows,
            checkedClanTags: [],
          }),
        }),
      }),
    );
  });
  it("persists the existing checked state when no explicit reaction event is supplied", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue(makeTrackedChecklistRow());

    const edit = vi.fn().mockResolvedValue(undefined);
    const message = {
      id: "checklist-message-1",
      reactions: {
        cache: new Map([
          [
            "rr",
            {
              emoji: { id: "111", name: "rr" },
              count: 1,
              me: false,
            },
          ],
          [
            "twc",
            {
              emoji: { id: "222", name: "twc" },
              count: 1,
            },
          ],
        ]),
      },
      edit,
    };

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any),
    ).resolves.toBe(true);

    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "checklist-message-1" },
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            checkedClanTags: [],
          }),
        }),
      }),
    );
  });

  it("merges persisted checked clans with a later reaction add on a different clan", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue(
      makeTrackedChecklistRowWithState(["RR"]),
    );
    prismaMock.currentWar.findUnique.mockResolvedValueOnce({
      warId: 1001,
      startTime: new Date("2026-05-13T18:00:00.000Z"),
      opponentTag: "#OPP1",
    } as any);
    const recordMailChecked = vi
      .spyOn(repWorkActivityService, "recordMailChecked")
      .mockResolvedValue(true);

    const edit = vi.fn().mockResolvedValue(undefined);
    const message = {
      id: "checklist-message-1",
      reactions: {
        cache: new Map([
          [
            "rr",
            {
              emoji: { id: "111", name: "rr" },
              count: 1,
              me: false,
            },
          ],
          [
            "twc",
            {
              emoji: { id: "222", name: "twc" },
              count: 2,
              me: true,
            },
          ],
        ]),
      },
      edit,
    };

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any, {
        kind: "add",
        reactorUserId: "111111111111111111",
        reaction: {
          emoji: { id: "222", name: "twc" },
          count: 2,
        },
      }),
    ).resolves.toBe(true);

    const payload = edit.mock.calls[0]?.[0] as any;
    expect(payload.content).toBe(
      buildFwaMatchChecklistMessageContent({
        rows: makeTrackedChecklistRow().metadata.rows,
        checkedClanTags: ["RR", "TWC"],
      }),
    );
    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "checklist-message-1" },
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            checkedClanTags: ["RR", "TWC"],
          }),
        }),
      }),
    );
    expect(recordMailChecked).toHaveBeenCalledTimes(1);
    expect(recordMailChecked).toHaveBeenCalledWith(
      expect.objectContaining({
        guildId: "guild-1",
        discordUserId: "111111111111111111",
        clanTag: "TWC",
        warStartTime: new Date("2026-05-13T18:00:00.000Z"),
        sourceMessageId: "checklist-message-1",
        sourceTrackedMessageId: "tracked-1",
      }),
    );
  });

  it("keeps degraded Mail matchup fields and warnings unchanged across add and remove", async () => {
    vi.spyOn(repWorkActivityService, "recordMailChecked").mockResolvedValue(true);
    const addRow = makeDegradedMailChecklistRowWithState([]);
    prismaMock.trackedMessage.findUnique.mockResolvedValue(addRow);
    const addEdit = vi.fn().mockResolvedValue(undefined);
    const addMessage = {
      id: "checklist-message-1",
      reactions: {
        cache: new Map([
          [
            "rr",
            { emoji: { id: "111", name: "rr" }, count: 2, me: true },
          ],
        ]),
      },
      edit: addEdit,
    };

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(addMessage as any, {
        kind: "add",
        reactorUserId: "111111111111111111",
        reaction: { emoji: { id: "111", name: "rr" }, count: 2 },
      } as any),
    ).resolves.toBe(true);

    expect((addEdit.mock.calls[0]?.[0] as any).content).toContain(
      "A vs `Opponent` (`#OPP1`) ⚠️",
    );
    expect(
      (prismaMock.trackedMessage.update.mock.calls.at(-1)?.[0] as any).data.metadata.rows,
    ).toEqual([
      expect.objectContaining({
        compactCopyLine: "📭 | 🟢 | ☐ | A vs `Opponent` (`#OPP1`) ⚠️",
        contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
        warId: "1001",
        opponentTag: "#OPP1",
        warStartTimeIso: "2026-05-13T18:00:00.000Z",
      }),
    ]);

    const removeRow = makeDegradedMailChecklistRowWithState(["#PYPY"]);
    prismaMock.trackedMessage.findUnique.mockResolvedValue(removeRow);
    prismaMock.trackedMessage.update.mockClear();
    const removeEdit = vi.fn().mockResolvedValue(undefined);
    const removeReactionCache = new Map([
      [
        "rr",
        { emoji: { id: "111", name: "rr" }, count: 1, me: true },
      ],
    ]);
    const removeMessage = {
      id: "checklist-message-1",
      reactions: {
        cache: removeReactionCache,
      },
      fetch: vi.fn().mockResolvedValue({ reactions: { cache: removeReactionCache } }),
      edit: removeEdit,
    };

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(removeMessage as any, {
        kind: "remove",
        reaction: { emoji: { id: "111", name: "rr" }, count: 1 },
      } as any),
    ).resolves.toBe(true);

    expect((removeEdit.mock.calls[0]?.[0] as any).content).toContain(
      "A vs `Opponent` (`#OPP1`) ⚠️",
    );
    expect(
      (prismaMock.trackedMessage.update.mock.calls.at(-1)?.[0] as any).data.metadata.rows,
    ).toEqual([
      expect.objectContaining({
        compactCopyLine: "📭 | 🟢 | ☐ | A vs `Opponent` (`#OPP1`) ⚠️",
        contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
        warId: "1001",
        opponentTag: "#OPP1",
        warStartTimeIso: "2026-05-13T18:00:00.000Z",
      }),
    ]);
  });

  it("removes only the reacted clan from persisted checked state on reaction remove", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue(
      makeTrackedChecklistRowWithState(["RR", "TWC"]),
    );
    const recordMailChecked = vi
      .spyOn(repWorkActivityService, "recordMailChecked")
      .mockResolvedValue(true);

    const edit = vi.fn().mockResolvedValue(undefined);
    const reactionCache = new Map([
      [
        "rr",
        {
          emoji: { id: "111", name: "rr" },
          count: 1,
          me: true,
        },
      ],
      [
        "twc",
        {
          emoji: { id: "222", name: "twc" },
          count: 2,
          me: true,
        },
      ],
    ]);
    const message = {
      id: "checklist-message-1",
      reactions: {
        cache: reactionCache,
      },
      fetch: vi.fn().mockResolvedValue({ reactions: { cache: reactionCache } }),
      edit,
    };

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any, {
        kind: "remove",
        reaction: {
          emoji: { id: "111", name: "rr" },
          count: 1,
        },
      } as any),
    ).resolves.toBe(true);

    const payload = edit.mock.calls[0]?.[0] as any;
    expect(payload.content).toBe(
      buildFwaMatchChecklistMessageContent({
        rows: makeTrackedChecklistRow().metadata.rows,
        checkedClanTags: ["TWC"],
      }),
    );
    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "checklist-message-1" },
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            checkedClanTags: ["TWC"],
          }),
        }),
      }),
    );
    expect(recordMailChecked).not.toHaveBeenCalled();
  });

  it("retains another user on Mail remove when the authoritative reaction still has non-bot users", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue(
      makeTrackedChecklistRowWithState(["RR"]),
    );

    const edit = vi.fn().mockResolvedValue(undefined);
    const message = {
      id: "checklist-message-1",
      reactions: {
        cache: new Map([
          [
            "rr",
            {
              emoji: { id: "111", name: "rr" },
              count: 2,
              me: true,
            },
          ],
        ]),
      },
      edit,
    };

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any, {
        kind: "remove",
        reaction: {
          emoji: { id: "111", name: "rr" },
          count: 2,
        },
      } as any),
    ).resolves.toBe(true);

    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "checklist-message-1" },
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            checkedClanTags: ["RR"],
          }),
        }),
      }),
    );
  });

  it("retains a persisted Mail checked tag when a remove refresh cannot hydrate the authoritative reaction", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue(
      makeTrackedChecklistRowWithState(["RR"]),
    );

    const edit = vi.fn().mockResolvedValue(undefined);
    const fetch = vi.fn().mockRejectedValueOnce(new Error("hydrate failed"));
    const message = {
      id: "checklist-message-1",
      partial: true,
      fetch,
      reactions: {
        cache: new Map([
          [
            "rr",
            {
              emoji: { id: "111", name: "rr" },
              count: 1,
            },
          ],
        ]),
      },
      edit,
    };

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any, {
        kind: "remove",
        reaction: {
          emoji: { id: "111", name: "rr" },
          count: 1,
        },
      } as any),
    ).resolves.toBe(true);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "checklist-message-1" },
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            checkedClanTags: ["RR"],
          }),
        }),
      }),
    );
  });

  it("keeps persisted checked clans when a refresh sees only bot-seeded reactions", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue(
      makeTrackedChecklistRowWithState(["RR"]),
    );

    const edit = vi.fn().mockResolvedValue(undefined);
    const message = {
      id: "checklist-message-1",
      reactions: {
        cache: new Map([
          [
            "rr",
            {
              emoji: { id: "111", name: "rr" },
              count: 1,
            },
          ],
          [
            "twc",
            {
              emoji: { id: "222", name: "twc" },
              count: 1,
            },
          ],
        ]),
      },
      edit,
    };

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any),
    ).resolves.toBe(true);

    const payload = edit.mock.calls[0]?.[0] as any;
    expect(payload.content).toBe(
      buildFwaMatchChecklistMessageContent({
        rows: makeTrackedChecklistRow().metadata.rows,
        checkedClanTags: ["RR"],
      }),
    );
    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "checklist-message-1" },
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            checkedClanTags: ["RR"],
          }),
        }),
      }),
    );
  });

  it("persists unchecked state when no clan badge is checked", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue(makeTrackedChecklistRow());

    const edit = vi.fn().mockResolvedValue(undefined);
    const message = {
      id: "checklist-message-1",
      reactions: {
        cache: new Map([
          [
            "rr",
            {
              emoji: { id: "111", name: "rr" },
              count: 1,
            },
          ],
          [
            "twc",
            {
              emoji: { id: "222", name: "twc" },
              count: 1,
            },
          ],
        ]),
      },
      edit,
    };

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any),
    ).resolves.toBe(true);

    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "checklist-message-1" },
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            checkedClanTags: [],
          }),
        }),
      }),
    );
  });

  it("marks a public bases checklist clan all-good on reaction add and rerenders it", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue(makeBasesTrackedChecklistRow());
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#PYPY",
        clanBadge: "<:alpha:111>",
        name: "Alpha",
        shortName: "A",
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1001,
        startTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "fwa",
        inferredMatchType: "fwa",
        outcome: null,
        state: "battle",
      },
    ]);
    const recordBasesChecklistChecked = vi
      .spyOn(repWorkActivityService, "recordBasesChecklistChecked")
      .mockResolvedValue(true);
    const setCompletion = vi
      .spyOn(trackedMessageService, "setFwaMatchChecklistBasesCompletion")
      .mockImplementation(mockBasesCompletionTransition);
    vi.spyOn(trackedMessageService, "findLatestActiveFwaBaseSwapTrackedMessageForClan").mockResolvedValue(
      null,
    );
    vi.spyOn(
      trackedMessageService,
      "findLatestFwaMatchChecklistBasesCompletionForClan",
    ).mockResolvedValue({
      id: "completion-1",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId:
        "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=1001|opponent=OPP1|start=2026-06-13T18:00:00.000Z",
      referenceId: null,
      clanTag: "#PYPY",
      createdAt: new Date("2026-06-13T18:00:01.000Z"),
      expiresAt: null,
      metadata: {
        kind: "bases_completion",
        createdByUserId: "user-1",
        createdAtIso: "2026-06-13T18:00:00.000Z",
        clanTag: "#PYPY",
        clanName: null,
        checked: true,
        warId: "1001",
        opponentTag: "OPP1",
        warStartTimeIso: "2026-06-13T18:00:00.000Z",
      },
    } as any);

    const edit = vi.fn().mockResolvedValue(undefined);
    const message = {
      id: "bases-message-1",
      client: {} as any,
      reactions: {
        cache: new Map([
          [
            "alpha",
            {
              emoji: { id: "111", name: "alpha" },
              count: 2,
              me: true,
            },
          ],
        ]),
      },
      edit,
    };

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(
        message as any,
        {
          kind: "add",
          reactorUserId: "111111111111111111",
          reaction: {
            emoji: { id: "111", name: "alpha" },
            count: 2,
          },
        },
      ),
    ).resolves.toBe(true);

    expect(setCompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        guildId: "guild-1",
        channelId: "channel-1",
        createdByUserId: "user-1",
        clanTag: "#PYPY",
        checked: true,
        warId: "1001",
        warStartTime: new Date("2026-06-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
      }),
    );
    expect(
      trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        guildId: "guild-1",
        clanTag: "#PYPY",
        syncMessageId: "sync-message-1",
      }),
    );
    expect(recordBasesChecklistChecked).toHaveBeenCalledTimes(1);
    expect(recordBasesChecklistChecked).toHaveBeenCalledWith(
      expect.objectContaining({
        guildId: "guild-1",
        discordUserId: "111111111111111111",
        clanTag: "#PYPY",
        sourceMessageId: "bases-message-1",
        sourceTrackedMessageId: "tracked-bases-1",
      }),
    );
    expect(edit).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("# Clan Bases Checklist"),
        allowedMentions: { parse: [] },
      }),
    );
    expect(edit.mock.calls.at(-1)?.[0]?.content).toContain("✅ Bases checked and all good");
    expect(edit.mock.calls.at(-1)?.[0]?.content).toContain("Alpha |");
  });


  it("persists refreshed bases checklist metadata for later reactions", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue(makeBasesTrackedChecklistRow());
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#PYPY",
        clanBadge: "<:alpha:111>",
        name: "Alpha",
        shortName: "A",
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1001,
        startTime: new Date("2026-06-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "BL",
        inferredMatchType: "BL",
        outcome: null,
        state: "battle",
      },
    ]);
    vi.spyOn(trackedMessageService, "findLatestActiveFwaBaseSwapTrackedMessageForClan").mockResolvedValue(null);
    vi.spyOn(
      trackedMessageService,
      "findLatestFwaMatchChecklistBasesCompletionForClan",
    ).mockResolvedValue(null);

    const edit = vi.fn().mockResolvedValue(undefined);
    const message = {
      id: "bases-message-1",
      client: {} as any,
      reactions: {
        cache: new Map(),
      },
      edit,
    };

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
        rows: makeBasesTrackedChecklistRow().metadata.rows as any,
        scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=alpha",
        expiresAt: new Date("2026-06-13T22:00:00.000Z"),
      }),
    ).resolves.toBe(true);

    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "bases-message-1" },
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            kind: "bases_checklist",
            scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=alpha",
            checkedClanTags: [],
            rows: expect.arrayContaining([
              expect.objectContaining({
                clanTag: "#PYPY",
                warId: 1001,
                opponentTag: "#OPP1",
                warStartTimeIso: "2026-06-13T18:00:00.000Z",
              }),
            ]),
          }),
        }),
      }),
    );
    expect(edit.mock.calls.at(-1)?.[0]?.content).toContain("Bases not checked");
  });

  it("hydrates bases reactions before refresh when the cache is empty", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue(makeBasesTrackedChecklistRow());
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#PYPY",
        clanBadge: "<:alpha:111>",
        name: "Alpha",
        shortName: "A",
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1001,
        startTime: new Date("2026-06-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "BL",
        inferredMatchType: "BL",
        outcome: null,
        state: "battle",
      },
    ]);
    const setCompletion = vi
      .spyOn(trackedMessageService, "setFwaMatchChecklistBasesCompletion")
      .mockImplementation(mockBasesCompletionTransition);
    vi.spyOn(trackedMessageService, "findLatestActiveFwaBaseSwapTrackedMessageForClan").mockResolvedValue(null);
    vi.spyOn(
      trackedMessageService,
      "findLatestFwaMatchChecklistBasesCompletionForClan",
    ).mockResolvedValue({
      id: "completion-1",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId:
        "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=1001|opponent=OPP1|start=2026-06-13T18:00:00.000Z",
      referenceId: null,
      clanTag: "#PYPY",
      createdAt: new Date("2026-06-13T18:00:01.000Z"),
      expiresAt: null,
      metadata: {
        kind: "bases_completion",
        createdByUserId: "user-1",
        createdAtIso: "2026-06-13T18:00:00.000Z",
        clanTag: "#PYPY",
        clanName: null,
        checked: true,
        warId: "1001",
        opponentTag: "#OPP1",
        warStartTimeIso: "2026-06-13T18:00:00.000Z",
      },
    } as any);

    const fetch = vi.fn().mockResolvedValue({
      reactions: {
        cache: new Map([
          [
            "alpha",
            {
              emoji: { id: "111", name: "alpha" },
              count: 2,
              me: true,
            },
          ],
        ]),
      },
    });
    const edit = vi.fn().mockResolvedValue(undefined);
    const message = {
      id: "bases-message-1",
      partial: true,
      fetch,
      client: {} as any,
      reactions: {
        cache: new Map(),
      },
      edit,
    };

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(
        message as any,
        null,
        {
          rows: makeBasesTrackedChecklistRow().metadata.rows,
          scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=alpha",
          expiresAt: new Date("2026-06-13T22:00:00.000Z"),
        },
      ),
    ).resolves.toBe(true);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(setCompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        guildId: "guild-1",
        channelId: "channel-1",
        createdByUserId: "user-1",
        clanTag: "#PYPY",
        checked: true,
        warId: 1001,
        warStartTime: new Date("2026-06-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
      }),
    );
    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "bases-message-1" },
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            referenceId: "sync-message-1",
            rows: expect.arrayContaining([
              expect.objectContaining({
                clanTag: "#PYPY",
                warId: 1001,
                opponentTag: "#OPP1",
                compactCopyLine: expect.stringContaining("✅ Bases checked and all good"),
              }),
            ]),
          }),
        }),
      }),
    );
    expect(edit.mock.calls.at(-1)?.[0]?.content).toContain("✅ Bases checked and all good");
    expect(edit.mock.calls.at(-1)?.[0]?.content).not.toContain("❌ Bases not checked");
  });

  it("fails closed when a manual checklist row conflicts with CurrentWar identity", async () => {
    const tracked = makeManualBasesTrackedChecklistRow();
    tracked.metadata.rows[0].warId = 9999;
    tracked.metadata.rows[0].opponentTag = "#OLDOPP";
    tracked.metadata.rows[0].warStartTimeIso = "2026-06-12T18:00:00.000Z";
    prismaMock.trackedMessage.findUnique.mockResolvedValue(tracked as any);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:alpha:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1001,
        startTime: new Date("2026-06-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        state: "preparation",
      },
    ]);
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValue(null);
    vi.spyOn(trackedMessageService, "findLatestActiveFwaBaseSwapTrackedMessageForClan").mockResolvedValue(null);
    const setCompletion = vi.spyOn(trackedMessageService, "setFwaMatchChecklistBasesCompletion");
    const edit = vi.fn().mockResolvedValue(undefined);

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(
        {
          id: tracked.messageId,
          reactions: {
            cache: new Map([["alpha", { emoji: { id: "111", name: "alpha" }, count: 2, me: true }]]),
          },
          edit,
        } as any,
        {
          kind: "add",
          reactorUserId: "user-2",
          reaction: { emoji: { id: "111", name: "alpha" }, count: 2 },
        },
      ),
    ).resolves.toBe(true);

    expect(setCompletion).not.toHaveBeenCalled();
    expect(edit.mock.calls.at(-1)?.[0]?.content).toContain("❌ Bases not checked");
  });

  it("fails closed when a manual checklist row belongs to an inactive CurrentWar", async () => {
    const tracked = makeManualBasesTrackedChecklistRow();
    tracked.metadata.rows[0].warId = 1001;
    tracked.metadata.rows[0].opponentTag = "#OPP1";
    tracked.metadata.rows[0].warStartTimeIso = "2026-06-13T18:00:00.000Z";
    prismaMock.trackedMessage.findUnique.mockResolvedValue(tracked as any);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PYPY", clanBadge: "<:alpha:111>", name: "Alpha", shortName: "A" },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1001,
        startTime: new Date("2026-06-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        state: "notInWar",
      },
    ]);
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValue(null);
    const setCompletion = vi.spyOn(trackedMessageService, "setFwaMatchChecklistBasesCompletion");
    const recordBasesChecklistChecked = vi.spyOn(
      repWorkActivityService,
      "recordBasesChecklistChecked",
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const edit = vi.fn().mockResolvedValue(undefined);

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(
        {
          id: tracked.messageId,
          reactions: {
            cache: new Map([[
              "alpha",
              { emoji: { id: "111", name: "alpha" }, count: 2, me: true },
            ]]),
          },
          edit,
        } as any,
        {
          kind: "add",
          reactorUserId: "user-2",
          reaction: { emoji: { id: "111", name: "alpha" }, count: 2 },
        },
      ),
    ).resolves.toBe(true);

    expect(setCompletion).not.toHaveBeenCalled();
    expect(recordBasesChecklistChecked).not.toHaveBeenCalled();
    expect(edit.mock.calls.at(-1)?.[0]?.content).not.toContain("all good");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("reason=current_war_inactive"));
  });

  it("does not record rep-work activity when the completion write returns false", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue(makeBasesTrackedChecklistRow());
    const setCompletion = vi
      .spyOn(trackedMessageService, "setFwaMatchChecklistBasesCompletion")
      .mockImplementation(mockBasesCompletionFailure);
    vi.spyOn(trackedMessageService, "findLatestActiveFwaBaseSwapTrackedMessageForClan").mockResolvedValue(null);
    const recordBasesChecklistChecked = vi.spyOn(
      repWorkActivityService,
      "recordBasesChecklistChecked",
    );
    const edit = vi.fn().mockResolvedValue(undefined);

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(
        {
          id: "bases-message-1",
          reactions: {
            cache: new Map([["alpha", { emoji: { id: "111", name: "alpha" }, count: 2, me: true }]]),
          },
          edit,
        } as any,
        {
          kind: "add",
          reactorUserId: "user-2",
          reaction: { emoji: { id: "111", name: "alpha" }, count: 2 },
        },
      ),
    ).resolves.toBe(true);

    expect(setCompletion).toHaveBeenCalledTimes(1);
    expect(recordBasesChecklistChecked).not.toHaveBeenCalled();
  });

  it("ignores skipped bases rows when a badge reaction is added", async () => {
    const skippedRow = {
      ...makeBasesTrackedChecklistRow(),
      metadata: {
        ...makeBasesTrackedChecklistRow().metadata,
        rows: [
          {
            ...makeBasesTrackedChecklistRow().metadata.rows[0],
            basesStatus: "skipped",
            compactCopyLine: "Alpha | 🔘 | Skipped this sync 😴",
            warId: null,
            opponentTag: null,
            warStartTimeIso: null,
            contextKey: null,
          },
        ],
      },
    };
    prismaMock.trackedMessage.findUnique.mockResolvedValue(skippedRow as any);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1001,
        startTime: new Date("2026-06-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "BL",
        inferredMatchType: "BL",
        outcome: null,
        state: "notInWar",
      },
    ]);
    const setCompletion = vi
      .spyOn(trackedMessageService, "setFwaMatchChecklistBasesCompletion")
      .mockImplementation(mockBasesCompletionTransition);
    const recordBasesChecklistChecked = vi.spyOn(
      repWorkActivityService,
      "recordBasesChecklistChecked",
    );
    vi.spyOn(trackedMessageService, "findLatestActiveFwaBaseSwapTrackedMessageForClan").mockResolvedValue(
      null,
    );
    vi.spyOn(
      trackedMessageService,
      "findLatestFwaMatchChecklistBasesCompletionForClan",
    ).mockResolvedValue(null);

    const edit = vi.fn().mockResolvedValue(undefined);
    const message = {
      id: "bases-message-1",
      client: {} as any,
      reactions: {
        cache: new Map([
          [
            "alpha",
            {
              emoji: { id: "111", name: "alpha" },
              count: 2,
            },
          ],
        ]),
      },
      edit,
    };

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any, {
        kind: "add",
        reaction: {
          emoji: { id: "111", name: "alpha" },
          count: 2,
        },
        reactorUserId: "111111111111111111",
      }),
    ).resolves.toBe(true);

    expect(setCompletion).not.toHaveBeenCalled();
    expect(recordBasesChecklistChecked).not.toHaveBeenCalled();
    expect(edit).toHaveBeenCalled();
  });

  it("keeps a skipped bases snapshot unchanged during a reaction refresh", async () => {
    const trackedRow = makeSkippedThenActiveBasesTrackedChecklistRow();
    prismaMock.trackedMessage.findUnique.mockResolvedValueOnce(trackedRow as any);
    prismaMock.trackedMessage.findUnique.mockResolvedValueOnce(
      makeBasesTrackedChecklistRow() as any,
    );
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#PYPY",
        clanBadge: "<:alpha:111>",
        name: "Alpha",
        shortName: "Alpha",
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1001,
        startTime: new Date("2026-06-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "BL",
        inferredMatchType: "BL",
        outcome: null,
        state: "preparation",
      },
    ]);
    const setCompletion = vi
      .spyOn(trackedMessageService, "setFwaMatchChecklistBasesCompletion")
      .mockImplementation(mockBasesCompletionTransition);
    const recordBasesChecklistChecked = vi.spyOn(
      repWorkActivityService,
      "recordBasesChecklistChecked",
    );
    vi.spyOn(trackedMessageService, "findLatestActiveFwaBaseSwapTrackedMessageForClan").mockResolvedValue(
      null,
    );
    vi.spyOn(
      trackedMessageService,
      "findLatestFwaMatchChecklistBasesCompletionForClan",
    ).mockResolvedValue(null);

    const reactionCache = new Map<string, any>();
    const existingReaction = {
      emoji: { id: "111", name: "alpha" },
      count: 1,
      me: true,
      remove: vi.fn().mockImplementation(async () => {
        reactionCache.delete("alpha");
      }),
    };
    reactionCache.set("alpha", existingReaction);
    const react = vi.fn();
    const fetch = vi.fn().mockImplementation(async () => ({
      id: "bases-message-1",
      reactions: {
        cache: reactionCache,
      },
    }));
    const edit = vi.fn().mockResolvedValue(undefined);
    const message = {
      id: "bases-message-1",
      client: {} as any,
      react,
      fetch,
      reactions: {
        cache: reactionCache,
      },
      edit,
    };

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
        rows: makeBasesTrackedChecklistRow().metadata.rows.map((row) => ({
          ...row,
          basesStatus: "not_checked",
        })),
        scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=alpha",
        expiresAt: new Date("2026-06-13T22:00:00.000Z"),
      }),
    ).resolves.toBe(true);
    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
        rows: makeBasesTrackedChecklistRow().metadata.rows.map((row) => ({
          ...row,
          basesStatus: "not_checked",
        })),
        scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=alpha",
        expiresAt: new Date("2026-06-13T22:00:00.000Z"),
      }),
    ).resolves.toBe(true);

    expect(existingReaction.remove).not.toHaveBeenCalled();
    expect(react).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(setCompletion).not.toHaveBeenCalled();
    expect(recordBasesChecklistChecked).not.toHaveBeenCalled();
    expect(edit).toHaveBeenCalled();
    expect(edit.mock.calls.at(-1)?.[0]?.content).toContain("# Clan Bases Checklist");
    expect(edit.mock.calls.at(-1)?.[0]?.content).toContain("Bases not checked");
    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "bases-message-1" },
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            basesReactionBaselines: [],
          }),
        }),
      }),
    );
  });

  it("persists a skipped-to-active baseline and ignores a stale pre-activation user reaction on later no-event refreshes", async () => {
    const trackedRow = makeSkippedThenActiveBasesTrackedChecklistRow();
    const refreshedRows = makeBasesTrackedChecklistRow().metadata.rows.map((row) => ({
      ...row,
      basesStatus: "not_checked",
      contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
    }));
    let persistedTrackedRow = {
      ...trackedRow,
      metadata: {
        ...trackedRow.metadata,
        rows: trackedRow.metadata.rows.map((row) => ({ ...row })),
      },
    } as any;
    prismaMock.trackedMessage.findUnique.mockResolvedValueOnce(trackedRow as any);
    prismaMock.trackedMessage.findUnique.mockImplementation(async () => persistedTrackedRow);
    prismaMock.trackedMessage.update.mockImplementation(async ({ data }) => {
      persistedTrackedRow = {
        ...persistedTrackedRow,
        metadata: {
          ...(data.metadata as any),
          rows: (data.metadata as any).rows.map((row: any) => ({ ...row })),
        },
      };
      return persistedTrackedRow;
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#PYPY",
        clanBadge: "<:alpha:111>",
        name: "Alpha",
        shortName: "Alpha",
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1001,
        startTime: new Date("2026-06-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "BL",
        inferredMatchType: "BL",
        outcome: null,
        state: "preparation",
      },
    ]);
    const setCompletion = vi
      .spyOn(trackedMessageService, "setFwaMatchChecklistBasesCompletion")
      .mockImplementation(mockBasesCompletionTransition);
    const recordBasesChecklistChecked = vi.spyOn(
      repWorkActivityService,
      "recordBasesChecklistChecked",
    );
    vi.spyOn(trackedMessageService, "findLatestActiveFwaBaseSwapTrackedMessageForClan").mockResolvedValue(
      null,
    );
    vi.spyOn(
      trackedMessageService,
      "findLatestFwaMatchChecklistBasesCompletionForClan",
    ).mockResolvedValue(null);

    const reactionCache = new Map<string, any>();
    const existingReaction = {
      emoji: { id: "111", name: "alpha" },
      count: 1,
      me: false,
      remove: vi.fn().mockImplementation(async () => {
        reactionCache.delete("alpha");
      }),
    };
    reactionCache.set("alpha", existingReaction);
    const react = vi.fn().mockImplementation(async () => {
      existingReaction.count += 1;
      existingReaction.me = true;
      return undefined;
    });
    const fetch = vi.fn().mockImplementation(async () => ({
      id: "bases-message-1",
      reactions: {
        cache: reactionCache,
      },
    }));
    const edit = vi.fn().mockResolvedValue(undefined);
    const message = {
      id: "bases-message-1",
      client: {} as any,
      react,
      fetch,
      reactions: {
        cache: reactionCache,
      },
      edit,
    };

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
        rows: refreshedRows,
        scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=alpha",
        expiresAt: new Date("2026-06-13T22:00:00.000Z"),
      }),
    ).resolves.toBe(true);
    expect(react).toHaveBeenCalledTimes(1);
    expect(setCompletion).not.toHaveBeenCalled();
    expect(recordBasesChecklistChecked).not.toHaveBeenCalled();
    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "bases-message-1" },
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            basesReactionBaselines: expect.arrayContaining([
              expect.objectContaining({
                contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
                reactionKey: "custom:111",
                userCount: 1,
              }),
            ]),
          }),
        }),
      }),
    );

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
        rows: refreshedRows,
        scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=alpha",
        expiresAt: new Date("2026-06-13T22:00:00.000Z"),
      }),
    ).resolves.toBe(true);

    expect(react).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(setCompletion).not.toHaveBeenCalled();
    expect(recordBasesChecklistChecked).not.toHaveBeenCalled();
    expect(edit).toHaveBeenCalledTimes(2);
    expect(persistedTrackedRow.metadata.basesReactionBaselines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
          reactionKey: "custom:111",
          userCount: 1,
        }),
      ]),
    );
  });

  it("logs hydration failures but preserves the supplied bases issue rows", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue(makeBasesTrackedChecklistRow());
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#PYPY",
        clanBadge: "<:alpha:111>",
        name: "Alpha",
        shortName: "A",
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1001,
        startTime: new Date("2026-06-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "BL",
        inferredMatchType: "BL",
        outcome: null,
        state: "battle",
      },
    ]);
    vi.spyOn(trackedMessageService, "findLatestActiveFwaBaseSwapTrackedMessageForClan").mockResolvedValue({
      id: "swap-1",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "swap-message-1",
      referenceId: "fwa-base-swap:split-1",
      clanTag: "#PYPY",
      createdAt: new Date("2026-05-13T17:00:00.000Z"),
      expiresAt: new Date("2026-05-13T19:00:00.000Z"),
      metadata: {
        clanKind: "FWA",
        clanName: "Alpha",
        createdByUserId: "user-1",
        createdAtIso: "2026-05-13T17:00:00.000Z",
        syncMessageId: "sync-message-1",
        clanRoleId: null,
        swapReminder: false,
        renderVariant: "single",
        phaseTimingLine: null,
        alertEmoji: null,
        fwaAlertEmoji: null,
        layoutBulletEmoji: null,
        entries: [
          {
            position: 12,
            playerTag: "#P1",
            playerName: "PlayerOne",
            discordUserId: "discord-1",
            townhallLevel: 15,
            section: "base_errors",
            acknowledged: false,
          },
        ],
        layoutLinks: [],
      },
    } as any);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const edit = vi.fn().mockResolvedValue(undefined);
    const message = {
      id: "bases-message-1",
      partial: true,
      fetch: vi.fn().mockRejectedValue(new Error("hydrate failed")),
      client: {} as any,
      reactions: {
        cache: new Map(),
      },
      edit,
    };
    const issueRows = makeBasesTrackedChecklistRow().metadata.rows.map((row) => ({
      ...row,
      compactCopyLine: "A | ⚫ | ⚠️ Bases checked - issues found: base-swap post",
    }));

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
        rows: issueRows,
        scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=alpha",
      }),
    ).resolves.toBe(true);

    expect(errorSpy).toHaveBeenCalled();
    expect(edit.mock.calls.at(-1)?.[0]?.content).toContain("issues found");
    expect(edit.mock.calls.at(-1)?.[0]?.content).not.toContain("Bases not checked");
  });

  it("clears a public bases checklist clan when the last user reaction is removed", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue(makeBasesTrackedChecklistRow());
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#PYPY",
        clanBadge: "<:alpha:111>",
        name: "Alpha",
        shortName: "A",
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1001,
        startTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "fwa",
        inferredMatchType: "fwa",
        outcome: null,
        state: "battle",
      },
    ]);
    const setCompletion = vi
      .spyOn(trackedMessageService, "setFwaMatchChecklistBasesCompletion")
      .mockImplementation(mockBasesCompletionTransition);
    vi.spyOn(trackedMessageService, "findLatestActiveFwaBaseSwapTrackedMessageForClan").mockResolvedValue(
      null,
    );
    vi.spyOn(
      trackedMessageService,
      "findLatestFwaMatchChecklistBasesCompletionForClan",
    ).mockResolvedValue(null);

    const edit = vi.fn().mockResolvedValue(undefined);
    const message = {
      id: "bases-message-1",
      client: {} as any,
      reactions: {
        cache: new Map([
          [
            "alpha",
            {
              emoji: { id: "111", name: "alpha" },
              count: 1,
              me: true,
            },
          ],
        ]),
      },
      edit,
    };

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(
        message as any,
        {
          kind: "remove",
          reaction: {
            emoji: { id: "111", name: "alpha" },
            count: 1,
          },
        },
      ),
    ).resolves.toBe(true);

    expect(setCompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        clanTag: "#PYPY",
        checked: false,
        warId: "1001",
        warStartTime: new Date("2026-06-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
      }),
    );
    expect(
      trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        guildId: "guild-1",
        clanTag: "#PYPY",
        syncMessageId: "sync-message-1",
      }),
    );
    expect(edit.mock.calls.at(-1)?.[0]?.content).toContain("❌ Bases not checked");
  });

  it("keeps a skipped-to-active bases row from being re-checked on removal when the remaining user count matches the activation baseline", async () => {
    const trackedRow = makeSkippedThenActiveBasesTrackedChecklistRow();
    prismaMock.trackedMessage.findUnique.mockResolvedValue({
      ...trackedRow,
      metadata: {
        ...trackedRow.metadata,
        basesReactionBaselines: [
          {
            contextKey: "ctx-alpha",
            reactionKey: "custom:111",
            userCount: 1,
          },
        ],
      },
    } as any);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#PYPY",
        clanBadge: "<:alpha:111>",
        name: "Alpha",
        shortName: "A",
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1001,
        startTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "fwa",
        inferredMatchType: "fwa",
        outcome: null,
        state: "battle",
      },
    ]);
    const setCompletion = vi
      .spyOn(trackedMessageService, "setFwaMatchChecklistBasesCompletion")
      .mockImplementation(mockBasesCompletionTransition);
    vi.spyOn(trackedMessageService, "findLatestActiveFwaBaseSwapTrackedMessageForClan").mockResolvedValue(
      null,
    );
    vi.spyOn(
      trackedMessageService,
      "findLatestFwaMatchChecklistBasesCompletionForClan",
    ).mockResolvedValue(null);

    const edit = vi.fn().mockResolvedValue(undefined);
    const message = {
      id: "bases-message-1",
      client: {} as any,
      reactions: {
        cache: new Map([
          [
            "alpha",
            {
              emoji: { id: "111", name: "alpha" },
              count: 2,
              me: true,
            },
          ],
        ]),
      },
      edit,
    };

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any, {
        kind: "remove",
        reaction: {
          emoji: { id: "111", name: "alpha" },
          count: 1,
        },
      }),
    ).resolves.toBe(true);

    expect(setCompletion).not.toHaveBeenCalled();
    expect(edit).toHaveBeenCalled();
    expect(edit.mock.calls.at(-1)?.[0]?.content).toContain("Skipped this sync");
    expect(prismaMock.currentWar.findMany).not.toHaveBeenCalled();
  });

  it("keeps a base-swap issue ahead of an all-good bases completion on reaction add", async () => {
    const issueRow = {
      ...makeBasesTrackedChecklistRow().metadata.rows[0],
      basesStatus: "issues",
      compactCopyLine: "Alpha | ⚫ | ⚠️ Bases checked - issues found",
      detailLines: ["[base-swap post](https://discord.com/channels/guild-1/channel-1/swap-message-1)"],
    };
    prismaMock.trackedMessage.findUnique.mockResolvedValue({
      ...makeBasesTrackedChecklistRow(),
      metadata: {
        ...makeBasesTrackedChecklistRow().metadata,
        rows: [issueRow],
      },
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#PYPY",
        clanBadge: "<:alpha:111>",
        name: "Alpha",
        shortName: "A",
      },
    ]);
    prismaMock.currentWar.findMany.mockResolvedValue([
      {
        clanTag: "#PYPY",
        warId: 1001,
        startTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#OPP1",
        matchType: "fwa",
        inferredMatchType: "fwa",
        outcome: null,
        state: "battle",
      },
    ]);
    vi.spyOn(trackedMessageService, "setFwaMatchChecklistBasesCompletion").mockImplementation(
      mockBasesCompletionTransition,
    );
    vi.spyOn(
      trackedMessageService,
      "findLatestFwaMatchChecklistBasesCompletionForClan",
    ).mockResolvedValue({
      id: "completion-1",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId:
        "fwa_match_checklist_bases_completion|guild=guild-1|clan=#PYPY|war=1001|opponent=OPP1|start=2026-06-13T18:00:00.000Z",
      referenceId: null,
      clanTag: "#PYPY",
      createdAt: new Date("2026-06-13T18:00:01.000Z"),
      expiresAt: null,
      metadata: {
        kind: "bases_completion",
        createdByUserId: "user-1",
        createdAtIso: "2026-06-13T18:00:00.000Z",
        clanTag: "#PYPY",
        clanName: null,
        checked: true,
        warId: "1001",
        opponentTag: "OPP1",
        warStartTimeIso: "2026-06-13T18:00:00.000Z",
      },
    } as any);
    vi.spyOn(trackedMessageService, "findLatestActiveFwaBaseSwapTrackedMessageForClan").mockResolvedValue({
      id: "swap-1",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "swap-message-1",
      referenceId: "fwa-base-swap:split-1",
      clanTag: "#PYPY",
      createdAt: new Date("2026-05-13T17:00:00.000Z"),
      expiresAt: new Date("2026-05-13T19:00:00.000Z"),
      metadata: {
        clanKind: "FWA",
        clanName: "Alpha",
        createdByUserId: "user-1",
        createdAtIso: "2026-05-13T17:00:00.000Z",
        syncMessageId: "sync-message-1",
        clanRoleId: null,
        swapReminder: false,
        renderVariant: "single",
        phaseTimingLine: null,
        alertEmoji: null,
        fwaAlertEmoji: null,
        layoutBulletEmoji: null,
        entries: [
          {
            position: 12,
            playerTag: "#P1",
            playerName: "PlayerOne",
            discordUserId: "discord-1",
            townhallLevel: 15,
            section: "base_errors",
            acknowledged: false,
          },
        ],
        layoutLinks: [],
      },
    } as any);

    const edit = vi.fn().mockResolvedValue(undefined);
    const message = {
      id: "bases-message-1",
      client: {} as any,
      reactions: {
        cache: new Map([
          [
            "alpha",
            {
              emoji: { id: "111", name: "alpha" },
              count: 2,
            },
          ],
        ]),
      },
      edit,
    };

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(
        message as any,
        {
          kind: "add",
          reaction: {
            emoji: { id: "111", name: "alpha" },
            count: 2,
          },
        },
      ),
    ).resolves.toBe(true);

    expect(edit.mock.calls.at(-1)?.[0]?.content).toContain("⚠️ Bases checked - issues found");
    expect(edit.mock.calls.at(-1)?.[0]?.content).not.toContain("War bases:");
    expect(edit.mock.calls.at(-1)?.[0]?.content).not.toContain("Base errors:");
  });

  it("wires checklist reaction removals to checklist refresh without touching sync tracking", async () => {
    const on = vi.fn();
    const client = { on } as any;
    messageReactionRemove(client);

    const handler = on.mock.calls.find((call) => call[0] === "messageReactionRemove")?.[1] as
      | ((reaction: any, user: any) => Promise<void>)
      | undefined;
    expect(handler).toBeTypeOf("function");

    const refreshChecklist = vi
      .spyOn(trackedMessageService, "refreshFwaMatchChecklistMessage")
      .mockResolvedValue(true);
    const recordSync = vi
      .spyOn(trackedMessageService, "removeSyncClaim")
      .mockResolvedValue(true);

    prismaMock.trackedMessage.findUnique.mockResolvedValue(makeTrackedChecklistRow());

    await handler?.(
      {
        partial: false,
        fetch: vi.fn(),
        message: { id: "checklist-message-1" },
        emoji: { id: "111", name: "rr" },
        count: 1,
      },
      {
        partial: false,
        fetch: vi.fn(),
        bot: false,
        id: "111111111111111111",
      },
    );

    expect(refreshChecklist).toHaveBeenCalled();
    expect(refreshChecklist.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        kind: "remove",
        reactorUserId: "111111111111111111",
      }),
    );
    expect(recordSync).not.toHaveBeenCalled();
  });

  it("wires checklist reactions to checklist refresh without touching sync tracking", async () => {
    const on = vi.fn();
    const client = { on } as any;
    messageReactionAdd(client);

    const handler = on.mock.calls.find((call) => call[0] === "messageReactionAdd")?.[1] as
      | ((reaction: any, user: any) => Promise<void>)
      | undefined;
    expect(handler).toBeTypeOf("function");

    const refreshChecklist = vi
      .spyOn(trackedMessageService, "refreshFwaMatchChecklistMessage")
      .mockResolvedValue(true);
    const recordSync = vi
      .spyOn(trackedMessageService, "recordSyncClaim")
      .mockResolvedValue(true);

    prismaMock.trackedMessage.findUnique.mockResolvedValue(makeTrackedChecklistRow());

    await handler?.(
      {
        partial: false,
        fetch: vi.fn(),
        message: { id: "checklist-message-1" },
        emoji: { id: "111", name: "rr" },
        count: 2,
      },
      {
        partial: false,
        fetch: vi.fn(),
        bot: false,
        id: "111111111111111111",
      },
    );

    expect(refreshChecklist).toHaveBeenCalled();
    expect(refreshChecklist.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        kind: "add",
        reactorUserId: "111111111111111111",
      }),
    );
    expect(recordSync).not.toHaveBeenCalled();
  });

  it("ignores bot users for SYNC_TIME_POST reactions without recording sync claims", async () => {
    vi.resetModules();
    const { default: messageReactionAddFresh } = await import("../src/listeners/messageReactionAdd");
    const on = vi.fn();
    const client = { on } as any;
    messageReactionAddFresh(client);

    const handler = on.mock.calls.find((call) => call[0] === "messageReactionAdd")?.[1] as
      | ((reaction: any, user: any) => Promise<void>)
      | undefined;
    expect(handler).toBeTypeOf("function");

    const recordSync = vi
      .spyOn(trackedMessageService, "recordSyncClaim")
      .mockResolvedValue(true);
    const refreshSync = vi.spyOn(trackedMessageService, "refreshSyncSpinStatusMessage");
    prismaMock.trackedMessage.findUnique.mockResolvedValue({
      id: "sync-tracked-1",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "sync-message-1",
      featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST,
      status: TRACKED_MESSAGE_STATUS.ACTIVE,
      referenceId: "source-sync-1",
    } as any);

    await handler?.(
      {
        partial: false,
        fetch: vi.fn(),
        message: { id: "sync-message-1" },
        emoji: { id: "111", name: "rr" },
        count: 2,
      },
      {
        partial: false,
        fetch: vi.fn(),
        bot: true,
        id: "bot-user-1",
      },
    );

    expect(recordSync).not.toHaveBeenCalled();
    expect(refreshSync).not.toHaveBeenCalled();
  });

  it("ignores bot users for SYNC_TIME_POST removals without removing sync claims", async () => {
    vi.resetModules();
    const { default: messageReactionRemoveFresh } = await import("../src/listeners/messageReactionRemove");
    const on = vi.fn();
    const client = { on } as any;
    messageReactionRemoveFresh(client);

    const handler = on.mock.calls.find((call) => call[0] === "messageReactionRemove")?.[1] as
      | ((reaction: any, user: any) => Promise<void>)
      | undefined;
    expect(handler).toBeTypeOf("function");

    const removeSync = vi
      .spyOn(trackedMessageService, "removeSyncClaim")
      .mockResolvedValue(true);
    const refreshSync = vi.spyOn(trackedMessageService, "refreshSyncSpinStatusMessage");
    prismaMock.trackedMessage.findUnique.mockResolvedValue({
      id: "sync-tracked-1",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "sync-message-1",
      featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST,
      status: TRACKED_MESSAGE_STATUS.ACTIVE,
      referenceId: "source-sync-1",
    } as any);

    await handler?.(
      {
        partial: false,
        fetch: vi.fn(),
        message: { id: "sync-message-1" },
        emoji: { id: "111", name: "rr" },
        count: 1,
      },
      {
        partial: false,
        fetch: vi.fn(),
        bot: true,
        id: "bot-user-1",
      },
    );

    expect(removeSync).not.toHaveBeenCalled();
    expect(refreshSync).not.toHaveBeenCalled();
  });

  it("refreshes all active status children after a root sync claim transition", async () => {
    vi.resetModules();
    const { default: messageReactionAddFresh } = await import("../src/listeners/messageReactionAdd");
    const { trackedMessageService: trackedMessageServiceFresh } = await import(
      "../src/services/TrackedMessageService"
    );
    const { syncAllSpunAnnouncementService: syncAllSpunAnnouncementServiceFresh } = await import(
      "../src/services/SyncAllSpunAnnouncementService"
    );
    const on = vi.fn();
    const client = { on } as any;
    messageReactionAddFresh(client);
    const handler = on.mock.calls.find((call) => call[0] === "messageReactionAdd")?.[1] as
      | ((reaction: any, user: any) => Promise<void>)
      | undefined;

    vi.spyOn(trackedMessageServiceFresh, "recordSyncClaim").mockResolvedValue(true);
    const refreshStatuses = vi
      .spyOn(trackedMessageServiceFresh, "refreshSyncSpinStatusMessages")
      .mockResolvedValue(2);
    const evaluateAllSpun = vi
      .spyOn(syncAllSpunAnnouncementServiceFresh, "evaluateAfterAdd")
      .mockResolvedValue({ state: "incomplete", participatingClanCount: 2, claimedClanCount: 1 });
    prismaMock.trackedMessage.findUnique.mockResolvedValue({
      id: "root-id",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "root-message",
      featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST,
      status: TRACKED_MESSAGE_STATUS.ACTIVE,
      referenceId: null,
    } as any);

    await handler?.(
      {
        partial: false,
        fetch: vi.fn(),
        message: { id: "root-message" },
        emoji: { id: "111", name: "rr" },
        count: 2,
      },
      {
        partial: false,
        fetch: vi.fn(),
        bot: false,
        id: "111111111111111111",
      },
    );

    expect(refreshStatuses).toHaveBeenCalledWith(client, "root-message");
    expect(evaluateAllSpun).toHaveBeenCalledWith(client, "root-message");
  });

  it("refreshes the canonical root's status children after a status-child removal", async () => {
    vi.resetModules();
    const { default: messageReactionRemoveFresh } = await import("../src/listeners/messageReactionRemove");
    const { trackedMessageService: trackedMessageServiceFresh } = await import(
      "../src/services/TrackedMessageService"
    );
    const on = vi.fn();
    const client = { on } as any;
    messageReactionRemoveFresh(client);
    const handler = on.mock.calls.find((call) => call[0] === "messageReactionRemove")?.[1] as
      | ((reaction: any, user: any) => Promise<void>)
      | undefined;

    vi.spyOn(trackedMessageServiceFresh, "removeSyncClaim").mockResolvedValue(true);
    const refreshStatuses = vi
      .spyOn(trackedMessageServiceFresh, "refreshSyncSpinStatusMessages")
      .mockResolvedValue(2);
    prismaMock.trackedMessage.findUnique.mockResolvedValue({
      id: "status-id",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "status-message",
      featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST,
      status: TRACKED_MESSAGE_STATUS.ACTIVE,
      referenceId: "root-message",
    } as any);

    await handler?.(
      {
        partial: false,
        fetch: vi.fn(),
        message: { id: "status-message" },
        emoji: { id: "111", name: "rr" },
        count: 1,
      },
      {
        partial: false,
        fetch: vi.fn(),
        bot: false,
        id: "111111111111111111",
      },
    );

    expect(refreshStatuses).toHaveBeenCalledWith(client, "root-message");
  });

  it("logs checklist bot_user diagnostics while ignoring bot reactions", async () => {
    vi.resetModules();
    const { default: messageReactionAddFresh } = await import("../src/listeners/messageReactionAdd");
    const on = vi.fn();
    const client = { on } as any;
    messageReactionAddFresh(client);

    const handler = on.mock.calls.find((call) => call[0] === "messageReactionAdd")?.[1] as
      | ((reaction: any, user: any) => Promise<void>)
      | undefined;
    expect(handler).toBeTypeOf("function");

    const refreshChecklist = vi.spyOn(trackedMessageService, "refreshFwaMatchChecklistMessage");
    prismaMock.trackedMessage.findUnique.mockResolvedValue({
      ...makeTrackedChecklistRow(),
      featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
      status: TRACKED_MESSAGE_STATUS.ACTIVE,
    } as any);

    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);

    await handler?.(
      {
        partial: false,
        fetch: vi.fn(),
        message: { id: "checklist-message-1" },
        emoji: { id: "111", name: "rr" },
        count: 2,
      },
      {
        partial: false,
        fetch: vi.fn(),
        bot: true,
        id: "bot-user-1",
      },
    );

    expect(refreshChecklist).not.toHaveBeenCalled();
    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringContaining("reason=bot_user"),
    );
  });

  it("serializes a scheduled refresh behind a concurrent reaction update", async () => {
    const tracked = makeTrackedChecklistRow();
    tracked.expiresAt = new Date("2030-01-01T00:00:00.000Z");
    let currentMetadata: any = {
      ...tracked.metadata,
      kind: "mail_checklist",
      autoRefreshClaimToken: "claim-1",
      checkedClanTags: [],
    };
    prismaMock.trackedMessage.findUnique.mockImplementation(async () => ({
      ...tracked,
      metadata: currentMetadata,
    }));
    prismaMock.trackedMessage.updateMany.mockImplementation(async (args: any) => {
      if (!matchesTrackedMessageCasMetadata(args, currentMetadata)) return { count: 0 };
      currentMetadata = args.data.metadata;
      return { count: 1 };
    });

    let releaseScheduledEdit!: () => void;
    const scheduledEditGate = new Promise<void>((resolve) => {
      releaseScheduledEdit = resolve;
    });
    const edit = vi
      .fn()
      .mockImplementationOnce(() => scheduledEditGate)
      .mockResolvedValue(undefined);
    const message = {
      id: tracked.messageId,
      reactions: { cache: { values: function* () { yield* []; } } },
      react: vi.fn().mockResolvedValue(undefined),
      edit,
    } as any;
    const newerRows = (tracked.metadata.rows as any[]).map((row) => ({
      ...row,
      compactCopyLine: "RR | 🟢 | ☐ | refreshed",
    }));

    const scheduled = trackedMessageService.refreshFwaMatchChecklistMessage(message, null, {
      rows: newerRows,
      scopeKey: "scheduled-scope",
      automatic: true,
      autoRefreshClaimToken: "claim-1",
    });
    for (let attempt = 0; attempt < 10 && edit.mock.calls.length === 0; attempt += 1) {
      await Promise.resolve();
    }
    expect(edit).toHaveBeenCalledTimes(1);
    const reaction = trackedMessageService.refreshFwaMatchChecklistMessage(message, {
      kind: "add",
      reaction: { emoji: { id: "111", name: "rr" }, count: 2 },
    });

    releaseScheduledEdit();
    await expect(scheduled).resolves.toBe(true);
    await expect(reaction).resolves.toBe(true);

    expect(currentMetadata.checkedClanTags).toHaveLength(1);
    expect(currentMetadata.autoRefreshClaimToken).toBe("claim-1");
    expect(edit.mock.calls.at(-1)?.[0]?.content).toContain("✅");
  });

  it("rejects an older saved correction when its delayed build finishes after the newer revision", async () => {
    const tracked = makeTrackedChecklistRow();
    tracked.referenceId = "sync-604";
    tracked.expiresAt = new Date(Date.now() + 60_000);
    const warStartTime = new Date("2026-05-13T18:00:00.000Z");
    const baseRow = {
      ...(tracked.metadata.rows[0] as any),
      clanTag: "#PYPY",
      matchType: "FWA",
      matchStateInferred: false,
      warId: 1001,
      opponentTag: "#B1",
      warStartTimeIso: warStartTime.toISOString(),
    };
    tracked.metadata = {
      ...tracked.metadata,
      kind: "mail_checklist",
      referenceId: "sync-604",
      rows: [{ ...baseRow, compactCopyLine: "📬 | 🟢 | ☐ | newer WIN" }],
    } as any;
    prismaMock.trackedMessage.findUnique.mockResolvedValue(tracked as any);
    prismaMock.currentWar.findUnique.mockResolvedValue({
      warId: 1001,
      startTime: warStartTime,
      opponentTag: "#B1",
      state: "inWar",
      matchType: "FWA",
      inferredMatchType: false,
      outcome: "WIN",
    });
    prismaMock.trackedMessage.updateMany.mockImplementation(async (args: any) => {
      if (args?.where?.metadata && !matchesTrackedMessageCasMetadata(args, tracked.metadata)) {
        return { count: 0 };
      }
      tracked.metadata = args.data.metadata;
      return { count: 1 };
    });
    const edit = vi.fn().mockResolvedValue(undefined);
    const message = {
      id: tracked.messageId,
      reactions: { cache: { values: function* () { yield* []; } } },
      edit,
    } as any;
    const newerRows = [{ ...baseRow, outcome: "WIN", compactCopyLine: "📬 | 🟢 | ☐ | newer WIN" }];
    const olderRows = [{ ...baseRow, outcome: "LOSE", compactCopyLine: "📭 | 🔴 | ☐ | older LOSE" }];
    const savedRevision = (outcome: "WIN" | "LOSE") => ({
      clanTag: "#PYPY", warId: 1001, warStartTime, opponentTag: "#B1",
      matchType: "FWA" as const, outcome, inferredMatchType: false, syncReferenceId: "sync-604",
    });
    const newerRefresh = await trackedMessageService.refreshFwaMatchChecklistMessage(message, null, {
      rows: newerRows as any,
      savedMatchRevision: savedRevision("WIN"),
    });
    let releaseOlderBuild!: (rows: any[]) => void;
    const olderBuild = new Promise<any[]>((resolve) => { releaseOlderBuild = resolve; });
    const olderRefreshPromise = olderBuild.then((rows) =>
      trackedMessageService.refreshFwaMatchChecklistMessage(message, null, {
        rows,
        savedMatchRevision: savedRevision("LOSE"),
      }),
    );
    releaseOlderBuild(olderRows);
    const olderRefresh = await olderRefreshPromise;

    expect(newerRefresh).toBe(true);
    expect(olderRefresh).toBe(false);
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit.mock.calls[0]?.[0]?.content).toContain("🟢");
    expect(edit.mock.calls[0]?.[0]?.content).not.toContain("🔴");
  });

  it("does not start a queued saved follow-up after its absolute deadline", async () => {
    const tracked = makeTrackedChecklistRow();
    tracked.referenceId = "sync-604";
    tracked.expiresAt = new Date(Date.now() + 60_000);
    tracked.metadata = {
      ...tracked.metadata,
      kind: "mail_checklist",
      referenceId: "sync-604",
    } as any;
    prismaMock.trackedMessage.findUnique.mockImplementation(async () => tracked);
    prismaMock.trackedMessage.updateMany.mockResolvedValue({ count: 1 });
    let releaseFirstEdit!: () => void;
    const firstEditGate = new Promise<void>((resolve) => { releaseFirstEdit = resolve; });
    const edit = vi.fn().mockImplementationOnce(() => firstEditGate).mockResolvedValue(undefined);
    const message = {
      id: tracked.messageId,
      reactions: { cache: { values: function* () { yield* []; } } },
      edit,
    } as any;
    const firstRefresh = trackedMessageService.refreshFwaMatchChecklistMessage(message, null, {
      rows: tracked.metadata.rows as any,
    });
    for (let attempt = 0; attempt < 20 && edit.mock.calls.length === 0; attempt += 1) {
      await Promise.resolve();
    }
    expect(edit).toHaveBeenCalledTimes(1);
    const queuedRefresh = trackedMessageService.refreshFwaMatchChecklistMessage(message, null, {
      rows: tracked.metadata.rows as any,
      deadlineAtMs: Date.now() + 40,
      savedMatchRevision: {
        clanTag: "#PYPY", warId: 1001, warStartTime: new Date("2026-05-13T18:00:00.000Z"),
        opponentTag: "#B1", matchType: "FWA", outcome: "WIN", inferredMatchType: false,
        syncReferenceId: "sync-604",
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    releaseFirstEdit();

    await expect(firstRefresh).resolves.toBe(true);
    const lockOwnerEditCount = edit.mock.calls.length;
    const lockOwnerMetadataWriteCount = prismaMock.trackedMessage.updateMany.mock.calls.length;
    await expect(queuedRefresh).resolves.toBe(false);
    expect(edit).toHaveBeenCalledTimes(lockOwnerEditCount);
    expect(prismaMock.trackedMessage.updateMany).toHaveBeenCalledTimes(lockOwnerMetadataWriteCount);
    expect(tracked.status).toBe(TRACKED_MESSAGE_STATUS.ACTIVE);
    expect(tracked.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(prismaMock.trackedMessage.findUnique).toHaveBeenCalledTimes(1);
    expect(lockOwnerMetadataWriteCount).toBe(1);
    expect(prismaMock.trackedMessage.update).not.toHaveBeenCalled();
  });

  it("applies a queued base-swap link to fresh rows under the lock and preserves a completed reaction", async () => {
    const tracked = makeBasesTrackedChecklistRow();
    const originalRows = tracked.metadata.rows as any[];
    originalRows.push({ ...originalRows[0], clanTag: "#TWC", compactCopyLine: "Bravo", basesStatus: "not_checked" });
    tracked.expiresAt = new Date("2030-01-01T00:00:00.000Z");
    let currentTracked: any = tracked;
    prismaMock.trackedMessage.findUnique.mockImplementation(async () => currentTracked);
    prismaMock.trackedMessage.updateMany.mockImplementation(async (args: any) => {
      matchesTrackedMessageCasMetadata(args, currentTracked.metadata);
      currentTracked = { ...currentTracked, metadata: args.data.metadata };
      return { count: 1 };
    });

    let releaseFirstEdit!: () => void;
    const firstEditGate = new Promise<void>((resolve) => { releaseFirstEdit = resolve; });
    let firstEditStarted!: () => void;
    const firstEditStartedGate = new Promise<void>((resolve) => { firstEditStarted = resolve; });
    const edit = vi.fn()
      .mockImplementationOnce(async () => {
        firstEditStarted();
        await firstEditGate;
      })
      .mockResolvedValue(undefined);
    const message = {
      id: tracked.messageId,
      reactions: { cache: { values: function* () { yield* []; } } },
      edit,
    } as any;

    const reactionRows = originalRows.map((row) => row.clanTag === "#PYPY"
      ? { ...row, basesStatus: "all_good" }
      : row);
    const reactionRefresh = trackedMessageService.refreshFwaMatchChecklistMessage(message, null, {
      rows: reactionRows,
    });
    await firstEditStartedGate;

    const baseSwapRefresh = trackedMessageService.refreshFwaMatchChecklistMessage(message, null, {
      expectedReferenceId: "sync-message-1",
      baseSwapScopeClanTag: "#PYPY",
      validateUpdate: async () => true,
      updateRows: (latestRows) => latestRows.map((row) => row.clanTag === "#PYPY"
        ? { ...row, baseSwapJumpUrl: "https://discord.test/swap" }
        : row),
    });
    releaseFirstEdit();

    await expect(reactionRefresh).resolves.toBe(true);
    await expect(baseSwapRefresh).resolves.toBe(true);
    expect(currentTracked.metadata.rows[0]).toMatchObject({
      clanTag: "#PYPY",
      basesStatus: "all_good",
      baseSwapJumpUrl: "https://discord.test/swap",
    });
    expect(currentTracked.metadata.rows[1]).toMatchObject({ clanTag: "#TWC", basesStatus: "not_checked" });
  });

  it("holds the publication scope lock through primary revalidation and a conflict retry while keeping fresh reactions", async () => {
    const tracked = makeBasesTrackedChecklistRow() as any;
    let latest: any = tracked;
    let casAttempts = 0;
    prismaMock.trackedMessage.findUnique.mockImplementation(async () => latest);
    prismaMock.trackedMessage.updateMany.mockImplementation(async (args: any) => {
      casAttempts += 1;
      if (casAttempts === 1) {
        latest = {
          ...tracked,
          metadata: {
            ...tracked.metadata,
            rows: tracked.metadata.rows.map((row: any) => ({ ...row, basesStatus: "all_good" })),
          },
        };
        return { count: 0 };
      }
      latest = { ...latest, metadata: args.data.metadata };
      return { count: 1 };
    });
    const validateUpdate = vi.fn().mockResolvedValue(true);
    const message = {
      id: tracked.messageId,
      reactions: { cache: new Map() },
      edit: vi.fn().mockResolvedValue(undefined),
    } as any;

    await expect(trackedMessageService.refreshFwaMatchChecklistMessage(message, null, {
      expectedReferenceId: "sync-message-1",
      baseSwapScopeClanTag: "#PYPY",
      validateUpdate,
      updateRows: (rows) => rows.map((row) => ({
        ...row,
        baseSwapJumpUrl: "https://discord.com/channels/guild-1/channel-1/200000000000000202",
      })),
    })).resolves.toBe(true);

    expect(validateUpdate).toHaveBeenCalledTimes(3);
    expect(prismaMock.$executeRaw).toHaveBeenCalledTimes(2);
    expect(prismaMock.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      validateUpdate.mock.invocationCallOrder[1],
    );
    expect(validateUpdate.mock.invocationCallOrder[1]).toBeLessThan(
      prismaMock.trackedMessage.updateMany.mock.invocationCallOrder[0],
    );
    expect(latest.metadata.rows[0]).toMatchObject({
      basesStatus: "all_good",
      baseSwapJumpUrl: "https://discord.com/channels/guild-1/channel-1/200000000000000202",
    });
  });

  it("discards a checklist link when a newer primary wins before the first locked CAS", async () => {
    const tracked = makeBasesTrackedChecklistRow() as any;
    let latest: any = tracked;
    const updateMany = vi.fn().mockImplementation(async () => {
      latest = {
        ...tracked,
        metadata: {
          ...tracked.metadata,
          rows: tracked.metadata.rows.map((row: any) => ({ ...row, basesStatus: "all_good" })),
        },
      };
      return { count: 0 };
    });
    prismaMock.trackedMessage.findUnique.mockImplementation(async () => latest);
    prismaMock.trackedMessage.updateMany.mockImplementation(updateMany);
    const validateUpdate = vi.fn()
      .mockResolvedValueOnce(true)
      .mockImplementationOnce(async () => {
        latest = {
          ...tracked,
          metadata: {
            ...tracked.metadata,
            rows: tracked.metadata.rows.map((row: any) => ({ ...row, basesStatus: "all_good" })),
          },
        };
        return false;
      });

    await expect(trackedMessageService.refreshFwaMatchChecklistMessage({
      id: tracked.messageId,
      reactions: { cache: new Map() },
      edit: vi.fn().mockResolvedValue(undefined),
    } as any, null, {
      expectedReferenceId: "sync-message-1",
      baseSwapScopeClanTag: "#PYPY",
      validateUpdate,
      updateRows: (rows) => rows.map((row) => ({
        ...row,
        baseSwapJumpUrl: "https://discord.com/channels/guild-1/channel-1/200000000000000202",
      })),
    })).resolves.toBe(false);

    expect(validateUpdate).toHaveBeenCalledTimes(2);
    expect(prismaMock.$executeRaw).toHaveBeenCalledOnce();
    expect(updateMany).not.toHaveBeenCalled();
    expect(latest.metadata.rows[0]).toMatchObject({ basesStatus: "all_good" });
    expect(latest.metadata.rows[0].baseSwapJumpUrl).toBeUndefined();
  });

  it("rejects a superseded base-swap update before it can alter checklist completion state", async () => {
    const tracked = makeBasesTrackedChecklistRow();
    prismaMock.trackedMessage.findUnique.mockResolvedValue(tracked as any);
    const validateUpdate = vi.fn().mockResolvedValue(false);
    const edit = vi.fn().mockResolvedValue(undefined);
    const message = {
      id: tracked.messageId,
      reactions: { cache: new Map() },
      edit,
    } as any;

    await expect(trackedMessageService.refreshFwaMatchChecklistMessage(message, null, {
      expectedReferenceId: "sync-message-1",
      validateUpdate,
      updateRows: (rows) => rows,
    })).resolves.toBe(false);

    expect(validateUpdate).toHaveBeenCalledOnce();
    expect(prismaMock.trackedMessage.updateMany).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
  });

  it("reconciles metadata after a post-edit CAS conflict and keeps resolved rows for later reactions", async () => {
    const tracked = makeTrackedChecklistRow();
    tracked.expiresAt = new Date("2030-01-01T00:00:00.000Z");
    const unresolvedRows = tracked.metadata.rows.map((row: any) => ({
      ...row,
      compactCopyLine: "📭 | 🔘 | ☐ | RR vs `-`",
      warId: null,
      opponentTag: null,
      warStartTimeIso: null,
    }));
    const resolvedRows = unresolvedRows.map((row: any) => ({
      ...row,
      compactCopyLine: "📬 | 🟢 | ☐ | RR vs `Bravo` (`#B1`)",
      warId: 1001,
      opponentTag: "#B1",
      warStartTimeIso: "2026-05-13T18:00:00.000Z",
    }));
    const staleTracked = {
      ...tracked,
      metadata: { ...tracked.metadata, rows: unresolvedRows },
    } as any;
    let currentTracked = staleTracked;
    let updateAttempts = 0;
    const casMetadataFilters: unknown[] = [];
    prismaMock.trackedMessage.findUnique.mockImplementation(async () => currentTracked);
    prismaMock.trackedMessage.updateMany.mockImplementation(async (args: any) => {
      matchesTrackedMessageCasMetadata(args, currentTracked.metadata);
      casMetadataFilters.push(args.where.metadata);
      updateAttempts += 1;
      if (updateAttempts === 1) {
        currentTracked = {
          ...currentTracked,
          metadata: {
            ...currentTracked.metadata,
            autoRefreshLastAttemptAtIso: "2026-05-13T18:01:00.000Z",
          },
        };
        return { count: 0 };
      }
      currentTracked = {
        ...currentTracked,
        expiresAt: args.data.expiresAt ?? currentTracked.expiresAt,
        metadata: args.data.metadata,
      };
      return { count: 1 };
    });
    let discordContent = "";
    const edit = vi.fn().mockImplementation(async (payload: { content: string }) => {
      discordContent = payload.content;
    });
    const message = {
      id: tracked.messageId,
      reactions: { cache: { values: function* () { yield* []; } } },
      fetch: vi.fn(async () => ({ content: discordContent })),
      edit,
    } as any;

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message, null, {
        rows: resolvedRows as any,
        scopeKey: "resolved-scope",
      }),
    ).resolves.toBe(true);

    expect(updateAttempts).toBe(2);
    expect(casMetadataFilters[0]).toEqual({ equals: staleTracked.metadata });
    expect(casMetadataFilters[1]).toEqual({
      equals: expect.objectContaining({
        autoRefreshLastAttemptAtIso: "2026-05-13T18:01:00.000Z",
      }),
    });
    expect(currentTracked.metadata.autoRefreshLastAttemptAtIso).toBe("2026-05-13T18:01:00.000Z");
    expect(currentTracked.metadata.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ opponentTag: "#B1", warId: 1001 }),
      ]),
    );
    expect(edit.mock.calls.at(-1)?.[0]?.content).toContain("#B1");

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message, {
        kind: "add",
        reaction: { emoji: { id: "111", name: "rr" }, count: 2 },
      }),
    ).resolves.toBe(true);

    expect(currentTracked.metadata.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ opponentTag: "#B1", warId: "1001" }),
      ]),
    );
    expect(edit.mock.calls.at(-1)?.[0]?.content).toContain("#B1");
  });

  it("keeps war identity-dependent row fields from different wars together after a CAS conflict", async () => {
    const tracked = makeTrackedChecklistRow();
    tracked.expiresAt = new Date("2030-01-01T00:00:00.000Z");
    const baseRow = {
      ...(tracked.metadata.rows as any[])[0],
      compactCopyLine: "📬 | 🟢 | ☐ | RR vs `Old` (`#OLD`)",
      matchType: "FWA",
      outcome: "WIN",
      basesStatus: "all_good",
      contextKey: "war-old",
      warId: 1001,
      opponentTag: "#OLD",
      warStartTimeIso: "2026-05-13T18:00:00.000Z",
    };
    const latestRow = {
      ...baseRow,
      compactCopyLine: "📬 | 🟢 | ☐ | RR vs `New` (`#NEW`)",
      contextKey: "war-new",
      warId: 2002,
      opponentTag: "#NEW",
      warStartTimeIso: "2026-05-14T18:00:00.000Z",
    };
    const overlappingRefreshRow = {
      ...latestRow,
      compactCopyLine: "📭 | 🔴 | ☐ | RR vs `New` (`#NEW`)",
      matchType: "BL",
      outcome: "LOSE",
      basesStatus: "issues",
    };
    const staleTracked = {
      ...tracked,
      metadata: {
        ...tracked.metadata,
        rows: [baseRow, ...(tracked.metadata.rows as any[]).slice(1)],
      },
    } as any;
    const latestTracked = {
      ...staleTracked,
      metadata: {
        ...staleTracked.metadata,
        rows: [latestRow, ...(staleTracked.metadata.rows as any[]).slice(1)],
      },
    } as any;
    let currentTracked = staleTracked;
    let updateAttempts = 0;
    prismaMock.trackedMessage.findUnique.mockImplementation(async () => currentTracked);
    prismaMock.trackedMessage.updateMany.mockImplementation(async (args: any) => {
      matchesTrackedMessageCasMetadata(args, currentTracked.metadata);
      updateAttempts += 1;
      if (updateAttempts === 1) {
        currentTracked = latestTracked;
        return { count: 0 };
      }
      currentTracked = { ...currentTracked, metadata: args.data.metadata };
      return { count: 1 };
    });
    let discordContent = "";
    const edit = vi.fn().mockImplementation(async (payload: { content: string }) => {
      discordContent = payload.content;
    });
    const message = {
      id: tracked.messageId,
      reactions: { cache: { values: function* () { yield* []; } } },
      fetch: vi.fn(async () => ({ content: discordContent })),
      edit,
    } as any;

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message, null, {
        rows: [overlappingRefreshRow, ...(tracked.metadata.rows as any[]).slice(1)],
      }),
    ).resolves.toBe(true);

    expect(currentTracked.metadata.rows[0]).toMatchObject({
      compactCopyLine: latestRow.compactCopyLine,
      matchType: latestRow.matchType,
      outcome: latestRow.outcome,
      basesStatus: latestRow.basesStatus,
      contextKey: latestRow.contextKey,
      warId: String(latestRow.warId),
      opponentTag: latestRow.opponentTag,
      warStartTimeIso: latestRow.warStartTimeIso,
    });
    expect(currentTracked.metadata.rows[0]).not.toMatchObject({
      matchType: overlappingRefreshRow.matchType,
      outcome: overlappingRefreshRow.outcome,
      basesStatus: overlappingRefreshRow.basesStatus,
    });
    expect(edit.mock.calls.at(-1)?.[0]?.content).toContain("#NEW");
  });

  it("restores the latest persisted content after bounded CAS retries are exhausted", async () => {
    const tracked = makeTrackedChecklistRow();
    tracked.expiresAt = new Date("2030-01-01T00:00:00.000Z");
    const persistedRows = (tracked.metadata.rows as any[]).map((row) => ({
      ...row,
      compactCopyLine: `${row.compactCopyLine} persisted`,
    }));
    const staleTracked = {
      ...tracked,
      metadata: { ...tracked.metadata, rows: persistedRows },
    } as any;
    let currentTracked = staleTracked;
    let allowLaterReaction = false;
    prismaMock.trackedMessage.findUnique.mockImplementation(async () => currentTracked);
    prismaMock.trackedMessage.updateMany.mockImplementation(async (args: any) => {
      matchesTrackedMessageCasMetadata(args, currentTracked.metadata);
      if (!allowLaterReaction) return { count: 0 };
      currentTracked = { ...currentTracked, metadata: args.data.metadata };
      return { count: 1 };
    });
    const refreshRows = persistedRows.map((row) => ({
      ...row,
      compactCopyLine: `${row.compactCopyLine} unpersisted`,
    }));
    let discordContent = "";
    const edit = vi.fn().mockImplementation(async (payload: { content: string }) => {
      discordContent = payload.content;
    });
    const message = {
      id: tracked.messageId,
      reactions: { cache: { values: function* () { yield* []; } } },
      fetch: vi.fn(async () => ({ content: discordContent })),
      edit,
    } as any;

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message, null, { rows: refreshRows as any }),
    ).resolves.toBe(false);

    expect(currentTracked.metadata.rows[0].compactCopyLine).toContain("persisted");
    expect(currentTracked.metadata.rows[0].compactCopyLine).not.toContain("unpersisted");
    expect(edit.mock.calls.at(-1)?.[0]?.content).toContain("persisted");
    expect(edit.mock.calls.at(-1)?.[0]?.content).not.toContain("unpersisted");

    allowLaterReaction = true;
    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message, {
        kind: "add",
        reaction: { emoji: { id: "111", name: "rr" }, count: 2 },
      }),
    ).resolves.toBe(true);
    expect(edit.mock.calls.at(-1)?.[0]?.content).toContain("persisted");
    expect(edit.mock.calls.at(-1)?.[0]?.content).not.toContain("unpersisted");
  });

  it("does not retry a database CAS rejection and recovers persisted Discord content", async () => {
    const tracked = makeTrackedChecklistRow();
    tracked.expiresAt = new Date("2030-01-01T00:00:00.000Z");
    const persistedTracked = {
      ...tracked,
      metadata: { ...tracked.metadata },
    } as any;
    prismaMock.trackedMessage.findUnique.mockResolvedValue(persistedTracked);
    prismaMock.trackedMessage.updateMany.mockRejectedValue(new Error("database unavailable"));

    let discordContent = "";
    const edit = vi.fn().mockImplementation(async (payload: { content: string }) => {
      discordContent = payload.content;
    });
    const message = {
      id: tracked.messageId,
      reactions: { cache: { values: function* () { yield* []; } } },
      fetch: vi.fn(async () => ({ content: discordContent })),
      edit,
    } as any;
    const refreshRows = (tracked.metadata.rows as any[]).map((row) => ({
      ...row,
      compactCopyLine: `${row.compactCopyLine} unpersisted`,
    }));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message, null, {
        rows: refreshRows as any,
      }),
    ).resolves.toBe(false);

    expect(prismaMock.trackedMessage.updateMany).toHaveBeenCalledTimes(1);
    expect(edit.mock.calls.at(-1)?.[0]?.content).toBe(
      buildFwaMatchChecklistMessageContent({
        rows: persistedTracked.metadata.rows,
        checkedClanTags: persistedTracked.metadata.checkedClanTags,
      }),
    );
    expect(edit.mock.calls.at(-1)?.[0]?.content).not.toContain("unpersisted");
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("phase=initial_cas reason=database_error"),
    );
  });

  it("recovers the latest persisted content when a reconciliation Discord edit fails", async () => {
    const tracked = makeTrackedChecklistRow();
    tracked.expiresAt = new Date("2030-01-01T00:00:00.000Z");
    const persistedRows = tracked.metadata.rows as any[];
    const staleTracked = { ...tracked, metadata: { ...tracked.metadata, rows: persistedRows } } as any;
    let currentTracked = staleTracked;
    let updateAttempts = 0;
    prismaMock.trackedMessage.findUnique.mockImplementation(async () => currentTracked);
    prismaMock.trackedMessage.updateMany.mockImplementation(async (args: any) => {
      matchesTrackedMessageCasMetadata(args, currentTracked.metadata);
      updateAttempts += 1;
      if (updateAttempts === 1) return { count: 0 };
      currentTracked = { ...currentTracked, metadata: args.data.metadata };
      return { count: 1 };
    });
    let discordContent = "";
    const edit = vi
      .fn()
      .mockImplementationOnce(async (payload: { content: string }) => {
        discordContent = payload.content;
      })
      .mockRejectedValueOnce(new Error("reconciliation edit failed"))
      .mockImplementationOnce(async (payload: { content: string }) => {
        discordContent = payload.content;
      });
    const message = {
      id: tracked.messageId,
      reactions: { cache: { values: function* () { yield* []; } } },
      fetch: vi.fn(async () => ({ content: discordContent })),
      edit,
    } as any;
    const refreshRows = persistedRows.map((row) => ({
      ...row,
      compactCopyLine: `${row.compactCopyLine} unpersisted`,
    }));

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message, null, { rows: refreshRows as any }),
    ).resolves.toBe(false);

    expect(edit).toHaveBeenCalledTimes(3);
    expect(edit.mock.calls.at(-1)?.[0]?.content).toContain("Bravo");
    expect(currentTracked.metadata.rows).toEqual(persistedRows);
  });

  it("does not overwrite a newer automatic-refresh claim during reconciliation", async () => {
    const tracked = makeTrackedChecklistRow();
    tracked.expiresAt = new Date("2030-01-01T00:00:00.000Z");
    tracked.metadata = {
      ...tracked.metadata,
      kind: "mail_checklist",
      autoRefreshClaimToken: "claim-old",
    };
    const refreshRows = (tracked.metadata.rows as any[]).map((row) => ({
      ...row,
      compactCopyLine: "📭 | 🔴 | ☐ | RR vs `New` (`#NEW`)",
    }));
    let currentTracked: any = tracked;
    let updateAttempts = 0;
    prismaMock.trackedMessage.findUnique.mockImplementation(async () => currentTracked);
    prismaMock.trackedMessage.updateMany.mockImplementation(async (args: any) => {
      matchesTrackedMessageCasMetadata(args, currentTracked.metadata);
      updateAttempts += 1;
      if (updateAttempts === 1) {
        currentTracked = {
          ...currentTracked,
          metadata: {
            ...currentTracked.metadata,
            autoRefreshClaimToken: "claim-new",
            autoRefreshLastAttemptAtIso: "2026-05-13T18:02:00.000Z",
          },
        };
        return { count: 0 };
      }
      currentTracked = { ...currentTracked, metadata: args.data.metadata };
      return { count: 1 };
    });
    let discordContent = "";
    const edit = vi.fn().mockImplementation(async (payload: { content: string }) => {
      discordContent = payload.content;
    });
    const message = {
      id: tracked.messageId,
      reactions: { cache: { values: function* () { yield* []; } } },
      fetch: vi.fn(async () => ({ content: discordContent })),
      edit,
    } as any;

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message, null, {
        rows: refreshRows as any,
        automatic: true,
        autoRefreshClaimToken: "claim-old",
      }),
    ).resolves.toBe(false);

    expect(updateAttempts).toBe(1);
    expect(currentTracked.metadata.autoRefreshClaimToken).toBe("claim-new");
    expect(edit).toHaveBeenCalledTimes(2);
    expect(discordContent).toContain("#B1");
    expect(discordContent).not.toContain("#NEW");

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message, {
        kind: "add",
        reaction: { emoji: { id: "111", name: "rr" }, count: 2 },
      }),
    ).resolves.toBe(true);
    expect(currentTracked.metadata.autoRefreshClaimToken).toBe("claim-new");
  });

  it("does not overwrite a new owner's Discord publication during recovery", async () => {
    const tracked = makeTrackedChecklistRow();
    tracked.expiresAt = new Date("2030-01-01T00:00:00.000Z");
    tracked.metadata = {
      ...tracked.metadata,
      kind: "mail_checklist",
      autoRefreshClaimToken: "claim-old",
    };
    let currentTracked: any = tracked;
    let updateAttempts = 0;
    prismaMock.trackedMessage.findUnique.mockImplementation(async () => currentTracked);
    prismaMock.trackedMessage.updateMany.mockImplementation(async (args: any) => {
      matchesTrackedMessageCasMetadata(args, currentTracked.metadata);
      updateAttempts += 1;
      currentTracked = {
        ...currentTracked,
        metadata: {
          ...currentTracked.metadata,
          autoRefreshClaimToken: "claim-new",
        },
      };
      return { count: 0 };
    });
    let discordContent = "";
    let fetchCount = 0;
    const newOwnerContent = "new owner published authoritative checklist";
    const edit = vi.fn().mockImplementation(async (payload: { content: string }) => {
      discordContent = payload.content;
    });
    const message = {
      id: tracked.messageId,
      reactions: { cache: { values: function* () { yield* []; } } },
      fetch: vi.fn(async () => {
        fetchCount += 1;
        if (fetchCount === 2) discordContent = newOwnerContent;
        return { content: discordContent };
      }),
      edit,
    } as any;
    const refreshRows = (tracked.metadata.rows as any[]).map((row) => ({
      ...row,
      compactCopyLine: "📭 | 🔴 | ☐ | RR vs `New` (`#NEW`)",
    }));

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message, null, {
        rows: refreshRows as any,
        automatic: true,
        autoRefreshClaimToken: "claim-old",
      }),
    ).resolves.toBe(false);

    expect(updateAttempts).toBe(1);
    expect(fetchCount).toBe(2);
    expect(edit).toHaveBeenCalledTimes(1);
    expect(discordContent).toBe(newOwnerContent);
    expect(currentTracked.metadata.autoRefreshClaimToken).toBe("claim-new");
  });

  it.each([TRACKED_MESSAGE_STATUS.EXPIRED, TRACKED_MESSAGE_STATUS.REPLACED])(
    "does not recover or refresh a checklist that became %s during reconciliation",
    async (status) => {
      const tracked = makeTrackedChecklistRow();
      tracked.expiresAt = new Date("2030-01-01T00:00:00.000Z");
      let currentTracked: any = tracked;
      let updateAttempts = 0;
      prismaMock.trackedMessage.findUnique.mockImplementation(async () => currentTracked);
      prismaMock.trackedMessage.updateMany.mockImplementation(async (args: any) => {
        matchesTrackedMessageCasMetadata(args, currentTracked.metadata);
        updateAttempts += 1;
        currentTracked = { ...currentTracked, status };
        return { count: 0 };
      });
      const edit = vi.fn().mockResolvedValue(undefined);
      const message = {
        id: tracked.messageId,
        reactions: { cache: { values: function* () { yield* []; } } },
        edit,
      } as any;

      await expect(
        trackedMessageService.refreshFwaMatchChecklistMessage(message, null, {
          rows: tracked.metadata.rows as any,
        }),
      ).resolves.toBe(false);

      expect(updateAttempts).toBe(1);
      expect(currentTracked.status).toBe(status);
      expect(edit).toHaveBeenCalledTimes(1);
      await expect(
        trackedMessageService.refreshFwaMatchChecklistMessage(message, {
          kind: "add",
          reaction: { emoji: { id: "111", name: "rr" }, count: 2 },
        }),
      ).resolves.toBe(false);
      expect(edit).toHaveBeenCalledTimes(1);
    },
  );
});
