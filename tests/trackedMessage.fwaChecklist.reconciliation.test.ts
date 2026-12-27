import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  trackedMessage: {
    findUnique: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  trackedClan: {
    findMany: vi.fn(),
  },
  currentWar: {
    findMany: vi.fn(),
  },
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

const rosterEvidenceMock = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock("../src/services/fwa/FwaBasesRosterEvidence", async () => {
  const actual = await vi.importActual<typeof import("../src/services/fwa/FwaBasesRosterEvidence")>(
    "../src/services/fwa/FwaBasesRosterEvidence",
  );
  return { ...actual, loadFwaBasesCurrentRosterEvidence: rosterEvidenceMock.load };
});

import {
  TRACKED_MESSAGE_FEATURE_TYPE,
  TRACKED_MESSAGE_STATUS,
  TrackedMessageService,
  trackedMessageService,
} from "../src/services/TrackedMessageService";
import {
  buildFwaMatchBasesMessageContent,
  buildFwaMatchChecklistMessageContent,
} from "../src/services/FwaMatchChecklistService";
import { repWorkActivityService } from "../src/services/RepWorkActivityService";
import { fwaAccountabilityNotificationService } from "../src/services/FwaAccountabilityNotificationService";

function mockBasesCompletionTransition(params: { checked?: boolean; completionActorUserId?: string | null }) {
  return {
    persisted: true,
    messageId: "completion-test",
    transition: params.checked ? "COMMITTED" : "CLEARED",
    committedByUserId: params.checked ? params.completionActorUserId ?? null : null,
  } as const;
}

function makeMailTrackedChecklistRow() {
  return {
    id: "tracked-mail-1",
    guildId: "guild-1",
    channelId: "channel-1",
    messageId: "mail-message-1",
    featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST,
    status: TRACKED_MESSAGE_STATUS.ACTIVE,
    referenceId: "sync-message-1",
    clanTag: "#PYPY",
    expiresAt: new Date("2030-06-13T22:00:00.000Z"),
    createdAt: new Date("2026-06-13T17:00:00.000Z"),
    metadata: {
      kind: "mail_checklist",
      createdByUserId: "user-1",
      createdAtIso: "2026-06-13T17:00:00.000Z",
      scopeKey: "fwa_match_mail|guild=guild-1|clan=all|rows=alpha",
      checkedClanTags: [],
      rows: [
        {
          clanTag: "#PYPY",
          compactCopyLine: "Alpha | [ ] | Mail not checked",
          badgeEmojiId: "111",
          badgeEmojiName: "alpha",
          badgeEmojiInline: "<:alpha:111>",
          warId: 1001,
          opponentTag: "#OPP1",
          warStartTimeIso: "2026-06-13T18:00:00.000Z",
          detailLines: null,
          contextKey: "ctx-alpha",
        },
        {
          clanTag: "#TWC",
          compactCopyLine: "Bravo | [ ] | Mail not checked",
          badgeEmojiId: "222",
          badgeEmojiName: "bravo",
          badgeEmojiInline: "<:bravo:222>",
          warId: 1002,
          opponentTag: "#OPP2",
          warStartTimeIso: "2026-06-13T19:00:00.000Z",
          detailLines: null,
          contextKey: "ctx-bravo",
        },
      ],
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "mail-message-1",
      clanTag: "#PYPY",
      warId: 1001,
      opponentTag: "#OPP1",
      warStartTimeIso: "2026-06-13T18:00:00.000Z",
    },
  };
}

function makeMailRow(params: {
  clanTag: string;
  compactCopyLine: string;
  badgeEmojiInline: string;
  badgeEmojiId: string | null;
  badgeEmojiName: string | null;
  warId?: number | null;
  opponentTag?: string | null;
  warStartTimeIso?: string | null;
  contextKey?: string | null;
}) {
  return {
    ...makeMailTrackedChecklistRow().metadata.rows[0],
    clanTag: params.clanTag,
    compactCopyLine: params.compactCopyLine,
    badgeEmojiInline: params.badgeEmojiInline,
    badgeEmojiId: params.badgeEmojiId,
    badgeEmojiName: params.badgeEmojiName,
    warId: params.warId ?? 1001,
    opponentTag: params.opponentTag ?? "#OPP1",
    warStartTimeIso: params.warStartTimeIso ?? "2026-06-13T18:00:00.000Z",
    contextKey: params.contextKey ?? "ctx-reconcile",
  };
}

function makeMailTrackedChecklistRowWithRows(rows: any[], checkedClanTags: string[] = []) {
  const row = makeMailTrackedChecklistRow();
  return {
    ...row,
    metadata: {
      ...row.metadata,
      rows: rows.map((item) => ({ ...item })),
      checkedClanTags: [...checkedClanTags],
    },
  } as any;
}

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
          basesStatus: "not_checked",
          contextKey: "ctx-alpha",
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

function makeBasesRow(params: {
  clanTag: string;
  compactCopyLine: string;
  badgeEmojiInline: string;
  badgeEmojiId: string | null;
  badgeEmojiName: string | null;
  basesStatus?: string;
  warId?: number | null;
  opponentTag?: string | null;
  warStartTimeIso?: string | null;
  contextKey?: string | null;
}) {
  return {
    ...makeBasesTrackedChecklistRow().metadata.rows[0],
    clanTag: params.clanTag,
    compactCopyLine: params.compactCopyLine,
    badgeEmojiInline: params.badgeEmojiInline,
    badgeEmojiId: params.badgeEmojiId,
    badgeEmojiName: params.badgeEmojiName,
    basesStatus: params.basesStatus ?? "not_checked",
    warId: params.warId ?? 1001,
    opponentTag: params.opponentTag ?? "#OPP1",
    warStartTimeIso: params.warStartTimeIso ?? "2026-06-13T18:00:00.000Z",
    contextKey: params.contextKey ?? "ctx-reconcile",
  };
}

function makePendingBasesTrackedChecklistRow(params?: {
  rows?: any[];
  basesReactionBaselines?: any[];
}) {
  const row = makeBasesTrackedChecklistRow();
  return {
    ...row,
    metadata: {
      ...row.metadata,
      rows: params?.rows ?? row.metadata.rows.map((item) => ({ ...item })),
      basesReactionBaselines:
        params?.basesReactionBaselines ?? [
          {
            contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
            reactionKey: "custom:111",
            userCount: null,
            status: "pending",
          },
        ],
    },
  } as any;
}

function makeReactionCacheEntry(params: {
  emojiInline: string;
  count?: number;
  me?: boolean | null;
}) {
  const trimmed = String(params.emojiInline ?? "").trim();
  const custom = /^<a?:([A-Za-z0-9_]{2,32}):(\d{1,22})>$/.exec(trimmed);
  const key = custom ? `custom:${custom[2]}` : `unicode:${trimmed.normalize("NFC")}`;
  return [
    key,
    {
      emoji: custom
        ? { id: custom[2] ?? null, name: custom[1] ?? null }
        : { id: null, name: trimmed },
      count: params.count ?? 1,
      me: params.me ?? false,
    },
  ] as const;
}

function makeRefreshMessage(params: {
  id: string;
  reactionEntries?: Array<{
    emojiInline: string;
    count?: number;
    me?: boolean | null;
  }>;
  partial?: boolean;
  reactFailures?: string[];
}) {
  const reactionCache = new Map(
    (params.reactionEntries ?? []).map((entry) => makeReactionCacheEntry(entry)),
  );
  const fetch = vi.fn().mockResolvedValue({
    id: params.id,
    reactions: {
      cache: reactionCache,
    },
  });
  const reactFailures = new Set((params.reactFailures ?? []).map((emoji) => String(emoji ?? "").trim()));
  const react = vi.fn().mockImplementation(async (emoji: string) => {
    const trimmed = String(emoji ?? "").trim();
    if (reactFailures.has(trimmed)) {
      throw new Error(`react failed for ${trimmed}`);
    }
    const existing = reactionCache.get(makeReactionCacheEntry({ emojiInline: trimmed })[0]) as
      | { emoji: { id: string | null; name: string | null }; count?: number | null; me?: boolean | null }
      | undefined;
    const custom = /^<a?:([A-Za-z0-9_]{2,32}):(\d{1,22})>$/.exec(trimmed);
    reactionCache.set(makeReactionCacheEntry({ emojiInline: trimmed })[0], {
      emoji: custom
        ? { id: custom[2] ?? null, name: custom[1] ?? null }
        : { id: null, name: trimmed },
      count: (existing?.count ?? 0) + 1,
      me: true,
    });
    return undefined;
  });
  const edit = vi.fn().mockResolvedValue(undefined);
  const message = {
    id: params.id,
    partial: params.partial ?? false,
    fetch,
    react,
    reactions: {
      cache: reactionCache,
    },
    edit,
  };
  return {
    message,
    fetch,
    react,
    edit,
    reactionCache,
  };
}

describe("fwa checklist badge reaction reconciliation", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    prismaMock.trackedMessage.findUnique.mockResolvedValue(null);
    prismaMock.trackedMessage.update.mockResolvedValue(undefined);
    prismaMock.trackedMessage.updateMany.mockImplementation(async (args: any) => {
      matchesTrackedMessageCasMetadata(args, undefined);
      const data = args.data;
      await prismaMock.trackedMessage.update({
        where: { messageId: data?.metadata?.messageId ?? "checklist-message-1" },
        data,
      });
      return { count: 1 };
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    vi.spyOn(trackedMessageService, "findLatestActiveFwaBaseSwapTrackedMessageForClan").mockResolvedValue(
      null,
    );
    vi.spyOn(
      trackedMessageService,
      "findLatestFwaMatchChecklistBasesCompletionForClan",
    ).mockResolvedValue(null);
    vi.spyOn(repWorkActivityService, "recordBasesChecklistChecked").mockResolvedValue(true);
  });

  it("keeps a completed Bases checklist eligible for bounded evidence reconciliation", async () => {
    const nowMs = Date.parse("2026-06-13T18:30:00.000Z");
    const tracked: any = {
      ...makeBasesTrackedChecklistRow(),
      status: TRACKED_MESSAGE_STATUS.ACTIVE,
      expiresAt: new Date("2026-06-14T17:00:00.000Z"),
      metadata: {
        ...makeBasesTrackedChecklistRow().metadata,
        createdAtIso: "2026-06-13T17:00:00.000Z",
        autoRefreshLastAttemptAtIso: "2026-06-13T18:00:00.000Z",
        autoRefreshCompletedAtIso: "2026-06-13T18:00:00.000Z",
        rows: [
          makeBasesRow({
            clanTag: "#PYPY",
            compactCopyLine: "Alpha | ✅ Bases checked and all good",
            badgeEmojiInline: "<:alpha:111>",
            badgeEmojiId: "111",
            badgeEmojiName: "alpha",
            basesStatus: "all_good",
          }),
        ],
      },
    };
    prismaMock.trackedMessage.findUnique.mockResolvedValue(tracked);
    prismaMock.trackedMessage.updateMany.mockImplementation(async (args: any) => {
      if (JSON.stringify(args.where.metadata.equals) !== JSON.stringify(tracked.metadata)) return { count: 0 };
      tracked.metadata = args.data.metadata;
      return { count: 1 };
    });

    const claim = await trackedMessageService.claimFwaMatchChecklistAutoRefresh({
      messageId: "bases-message-1",
      nowMs,
      safetyCutoffAtMs: Date.parse("2026-06-15T17:00:00.000Z"),
      intervalMs: 15 * 60 * 1000,
      syncEpochMs: Date.parse("2026-06-13T17:00:00.000Z"),
    });

    expect(claim).toMatchObject({ claimed: true, reason: "claimed" });
    expect(claim.claimToken).toContain("fwa-checklist-auto-refresh:bases-message-1");
    expect(tracked.metadata.autoRefreshCompletedAtIso).toBeNull();

    const sameCadenceSlot = await new TrackedMessageService().claimFwaMatchChecklistAutoRefresh({
      messageId: "bases-message-1",
      nowMs,
      safetyCutoffAtMs: Date.parse("2026-06-15T17:00:00.000Z"),
      intervalMs: 15 * 60 * 1000,
      syncEpochMs: Date.parse("2026-06-13T17:00:00.000Z"),
    });
    expect(sameCadenceSlot).toMatchObject({ claimed: false, reason: "not_due" });

    const retryAfterRestart = await new TrackedMessageService().claimFwaMatchChecklistAutoRefresh({
      messageId: "bases-message-1",
      nowMs: nowMs + 15 * 60 * 1000,
      safetyCutoffAtMs: Date.parse("2026-06-15T17:00:00.000Z"),
      intervalMs: 15 * 60 * 1000,
      syncEpochMs: Date.parse("2026-06-13T17:00:00.000Z"),
    });
    expect(retryAfterRestart).toMatchObject({ claimed: true, reason: "claimed" });
  });

  it("repairs newly eligible rows on a listener refresh from final rows", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue({
      ...makeBasesTrackedChecklistRow(),
      metadata: {
        ...makeBasesTrackedChecklistRow().metadata,
        rows: [
          makeBasesRow({
            clanTag: "#PYPY",
            compactCopyLine: "Alpha | 🔘 | Skipped this sync 😴",
            badgeEmojiInline: "<:alpha:111>",
            badgeEmojiId: "111",
            badgeEmojiName: "alpha",
            basesStatus: "skipped",
            warId: null,
            opponentTag: null,
            warStartTimeIso: null,
            contextKey: null,
          }),
        ],
      },
    } as any);

    const finalRows = [
      makeBasesRow({
        clanTag: "#PYPY",
        compactCopyLine: "Alpha | ⚫ | ❌ Bases not checked",
        badgeEmojiInline: "<:alpha:111>",
        badgeEmojiId: "111",
        badgeEmojiName: "alpha",
        contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
      }),
      makeBasesRow({
        clanTag: "#TWC",
        compactCopyLine: "Bravo | âš« | âŒ Bases not checked",
        badgeEmojiInline: "<:bravo:222>",
        badgeEmojiId: "222",
        badgeEmojiName: "bravo",
        contextKey: "clan=#TWC|war=1002|opponent=OPP2",
      }),
    ];
    const stateServiceModule = await import("../src/services/FwaMatchChecklistStateService");
    vi.spyOn(stateServiceModule, "buildFwaMatchChecklistRenderStateForGuild").mockResolvedValue({
      rows: finalRows,
      scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-reconcile",
      expiresAt: new Date("2026-06-13T22:00:00.000Z"),
    } as any);

    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const { message, fetch, react, edit } = makeRefreshMessage({
      id: "bases-message-1",
      reactionEntries: [
        {
          emojiInline: "<:alpha:111>",
          count: 1,
          me: true,
        },
      ],
    });

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any, {
        kind: "add",
        reaction: {
          emoji: { id: "111", name: "alpha" },
          count: 1,
        },
      } as any, {
        rows: finalRows as any,
        scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-reconcile",
        expiresAt: new Date("2026-06-13T22:00:00.000Z"),
      }),
    ).resolves.toBe(true);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(react).toHaveBeenCalledTimes(1);
    expect(react).toHaveBeenCalledWith("<:bravo:222>");
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit.mock.calls.at(-1)?.[0]?.content).toBe(
      buildFwaMatchBasesMessageContent({ rows: finalRows as any }),
    );
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining("event=reaction_reconcile"));
  });

  it("repairs the same missing reaction on a button refresh through the shared path", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue(makeBasesTrackedChecklistRow());

    const finalRows = [
      makeBasesRow({
        clanTag: "#PYPY",
        compactCopyLine: "Alpha | ⚫ | ❌ Bases not checked",
        badgeEmojiInline: "<:alpha:111>",
        badgeEmojiId: "111",
        badgeEmojiName: "alpha",
      }),
    ];
    const stateServiceModule = await import("../src/services/FwaMatchChecklistStateService");
    vi.spyOn(stateServiceModule, "buildFwaMatchChecklistRenderStateForGuild").mockResolvedValue({
      rows: finalRows,
      scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-reconcile",
      expiresAt: new Date("2026-06-13T22:00:00.000Z"),
    } as any);

    const { message, react, edit } = makeRefreshMessage({
      id: "bases-message-1",
      reactionEntries: [],
    });

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
        rows: finalRows as any,
        scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-reconcile",
        expiresAt: new Date("2026-06-13T22:00:00.000Z"),
      }),
    ).resolves.toBe(true);

    expect(react).toHaveBeenCalledTimes(1);
    expect(react).toHaveBeenCalledWith("<:alpha:111>");
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit.mock.calls.at(-1)?.[0]?.content).toBe(
      buildFwaMatchBasesMessageContent({ rows: finalRows as any }),
    );
  });

  it("stays idempotent when all bot badge reactions already exist", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue(makeBasesTrackedChecklistRow());

    const finalRows = [
      makeBasesRow({
        clanTag: "#PYPY",
        compactCopyLine: "Alpha | ⚫ | ❌ Bases not checked",
        badgeEmojiInline: "<:alpha:111>",
        badgeEmojiId: "111",
        badgeEmojiName: "alpha",
      }),
    ];
    const stateServiceModule = await import("../src/services/FwaMatchChecklistStateService");
    vi.spyOn(stateServiceModule, "buildFwaMatchChecklistRenderStateForGuild").mockResolvedValue({
      rows: finalRows,
      scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-reconcile",
      expiresAt: new Date("2026-06-13T22:00:00.000Z"),
    } as any);

    const { message, fetch, react, edit } = makeRefreshMessage({
      id: "bases-message-1",
      reactionEntries: [
        {
          emojiInline: "<:alpha:111>",
          count: 1,
          me: true,
        },
      ],
    });

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
        rows: finalRows as any,
        scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-reconcile",
        expiresAt: new Date("2026-06-13T22:00:00.000Z"),
      }),
    ).resolves.toBe(true);
    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
        rows: finalRows as any,
        scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-reconcile",
        expiresAt: new Date("2026-06-13T22:00:00.000Z"),
      }),
    ).resolves.toBe(true);

    expect(fetch).not.toHaveBeenCalled();
    expect(react).not.toHaveBeenCalled();
    expect(edit).toHaveBeenCalledTimes(2);
    expect(edit.mock.calls.at(-1)?.[0]?.content).toBe(
      buildFwaMatchBasesMessageContent({ rows: finalRows as any }),
    );
  });

  it("adds only the missing bot reactions when some existing reactions are already present", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue(makeBasesTrackedChecklistRow());

    const finalRows = [
      makeBasesRow({
        clanTag: "#PYPY",
        compactCopyLine: "Alpha | ⚫ | ❌ Bases not checked",
        badgeEmojiInline: "<:alpha:111>",
        badgeEmojiId: "111",
        badgeEmojiName: "alpha",
      }),
      makeBasesRow({
        clanTag: "#TWC",
        compactCopyLine: "Bravo | ⚫ | ❌ Bases not checked",
        badgeEmojiInline: "<:bravo:222>",
        badgeEmojiId: "222",
        badgeEmojiName: "bravo",
        contextKey: "ctx-bravo",
      }),
      makeBasesRow({
        clanTag: "#RR",
        compactCopyLine: "Charlie | ⚫ | ❌ Bases not checked",
        badgeEmojiInline: "<:charlie:333>",
        badgeEmojiId: "333",
        badgeEmojiName: "charlie",
        contextKey: "ctx-charlie",
      }),
    ];
    const stateServiceModule = await import("../src/services/FwaMatchChecklistStateService");
    vi.spyOn(stateServiceModule, "buildFwaMatchChecklistRenderStateForGuild").mockResolvedValue({
      rows: finalRows,
      scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-reconcile",
      expiresAt: new Date("2026-06-13T22:00:00.000Z"),
    } as any);

    const { message, react } = makeRefreshMessage({
      id: "bases-message-1",
      reactionEntries: [
        {
          emojiInline: "<:alpha:111>",
          count: 1,
          me: true,
        },
        {
          emojiInline: "<:charlie:333>",
          count: 1,
          me: true,
        },
      ],
    });

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
        rows: finalRows as any,
        scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-reconcile",
        expiresAt: new Date("2026-06-13T22:00:00.000Z"),
      }),
    ).resolves.toBe(true);

    expect(react).toHaveBeenCalledTimes(1);
    expect(react).toHaveBeenCalledWith("<:bravo:222>");
  });

  it("does not confuse a user-only reaction for a bot reaction", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue(makeBasesTrackedChecklistRow());

    const finalRows = [
      makeBasesRow({
        clanTag: "#PYPY",
        compactCopyLine: "Alpha | ⚫ | ❌ Bases not checked",
        badgeEmojiInline: "<:alpha:111>",
        badgeEmojiId: "111",
        badgeEmojiName: "alpha",
      }),
    ];
    const stateServiceModule = await import("../src/services/FwaMatchChecklistStateService");
    vi.spyOn(stateServiceModule, "buildFwaMatchChecklistRenderStateForGuild").mockResolvedValue({
      rows: finalRows,
      scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-reconcile",
      expiresAt: new Date("2026-06-13T22:00:00.000Z"),
    } as any);

    const { message, react, reactionCache } = makeRefreshMessage({
      id: "bases-message-1",
      reactionEntries: [
        {
          emojiInline: "<:alpha:111>",
          count: 1,
          me: false,
        },
      ],
    });

    await expect(trackedMessageService.refreshFwaMatchChecklistMessage(message as any)).resolves.toBe(true);

    expect(react).toHaveBeenCalledTimes(1);
    expect(react).toHaveBeenCalledWith("<:alpha:111>");
    expect(reactionCache.get("custom:111")).toMatchObject({
      me: true,
    });
  });

  it("skips skipped rows and logs invalid badge config without aborting", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue(makeBasesTrackedChecklistRow());

    const finalRows = [
      makeBasesRow({
        clanTag: "#PYPY",
        compactCopyLine: "Alpha | ⚫ | ❌ Bases not checked",
        badgeEmojiInline: "<:alpha:111>",
        badgeEmojiId: "111",
        badgeEmojiName: "alpha",
      }),
      makeBasesRow({
        clanTag: "#SKIP",
        compactCopyLine: "Skip | 🔘 | Skipped this sync 😴",
        badgeEmojiInline: "<:skip:222>",
        badgeEmojiId: "222",
        badgeEmojiName: "skip",
        basesStatus: "skipped",
        warId: null,
        opponentTag: null,
        warStartTimeIso: null,
        contextKey: null,
      }),
      makeBasesRow({
        clanTag: "#BAD",
        compactCopyLine: "Bad | ⚫ | ❌ Bases not checked",
        badgeEmojiInline: "not-a-real-emoji",
        badgeEmojiId: null,
        badgeEmojiName: null,
        contextKey: "ctx-bad",
      }),
    ];
    const stateServiceModule = await import("../src/services/FwaMatchChecklistStateService");
    vi.spyOn(stateServiceModule, "buildFwaMatchChecklistRenderStateForGuild").mockResolvedValue({
      rows: finalRows,
      scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-reconcile",
      expiresAt: new Date("2026-06-13T22:00:00.000Z"),
    } as any);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const { message, react } = makeRefreshMessage({
      id: "bases-message-1",
      reactionEntries: [],
    });

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
        rows: finalRows as any,
        scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-reconcile",
        expiresAt: new Date("2026-06-13T22:00:00.000Z"),
      }),
    ).resolves.toBe(true);

    expect(react).toHaveBeenCalledTimes(1);
    expect(react).toHaveBeenCalledWith("<:alpha:111>");
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("failure=invalid_emoji_config"),
    );
  });

  it("keeps later badge reactions moving when one reaction add fails", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue(makeBasesTrackedChecklistRow());

    const finalRows = [
      makeBasesRow({
        clanTag: "#PYPY",
        compactCopyLine: "Alpha | ⚫ | ❌ Bases not checked",
        badgeEmojiInline: "<:alpha:111>",
        badgeEmojiId: "111",
        badgeEmojiName: "alpha",
      }),
      makeBasesRow({
        clanTag: "#TWC",
        compactCopyLine: "Bravo | ⚫ | ❌ Bases not checked",
        badgeEmojiInline: "<:bravo:222>",
        badgeEmojiId: "222",
        badgeEmojiName: "bravo",
        contextKey: "ctx-bravo",
      }),
    ];
    const stateServiceModule = await import("../src/services/FwaMatchChecklistStateService");
    vi.spyOn(stateServiceModule, "buildFwaMatchChecklistRenderStateForGuild").mockResolvedValue({
      rows: finalRows,
      scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-reconcile",
      expiresAt: new Date("2026-06-13T22:00:00.000Z"),
    } as any);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const { message, react, edit } = makeRefreshMessage({
      id: "bases-message-1",
      reactionEntries: [],
      reactFailures: ["<:alpha:111>"],
    });

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
        rows: finalRows as any,
        scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-reconcile",
        expiresAt: new Date("2026-06-13T22:00:00.000Z"),
      }),
    ).resolves.toBe(true);

    expect(react).toHaveBeenCalledTimes(2);
    expect(react.mock.calls.map((call) => call[0])).toEqual(["<:alpha:111>", "<:bravo:222>"]);
    expect(edit).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("failure=unknown_error"));
  });

  it("matches both Unicode and custom emoji against existing bot reactions", async () => {
    const finalRows = [
      makeBasesRow({
        clanTag: "#PYPY",
        compactCopyLine: "Alpha | ⚫ | ❌ Bases not checked",
        badgeEmojiInline: "🔥",
        badgeEmojiId: null,
        badgeEmojiName: "🔥",
      }),
      makeBasesRow({
        clanTag: "#TWC",
        compactCopyLine: "Bravo | ⚫ | ❌ Bases not checked",
        badgeEmojiInline: "<:bravo:222>",
        badgeEmojiId: "222",
        badgeEmojiName: "bravo",
        contextKey: "ctx-bravo",
      }),
    ];
    prismaMock.trackedMessage.findUnique.mockResolvedValue({
      ...makeBasesTrackedChecklistRow(),
      metadata: {
        ...makeBasesTrackedChecklistRow().metadata,
        rows: finalRows.map((row) => ({ ...row })),
      },
    } as any);
    const stateServiceModule = await import("../src/services/FwaMatchChecklistStateService");
    vi.spyOn(stateServiceModule, "buildFwaMatchChecklistRenderStateForGuild").mockResolvedValue({
      rows: finalRows,
      scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-reconcile",
      expiresAt: new Date("2026-06-13T22:00:00.000Z"),
    } as any);

    const { message, fetch, react } = makeRefreshMessage({
      id: "bases-message-1",
      reactionEntries: [
        {
          emojiInline: "🔥",
          count: 1,
          me: true,
        },
        {
          emojiInline: "<:bravo:222>",
          count: 1,
          me: true,
        },
      ],
    });

    await expect(trackedMessageService.refreshFwaMatchChecklistMessage(message as any)).resolves.toBe(true);

    expect(fetch).not.toHaveBeenCalled();
    expect(react).not.toHaveBeenCalled();
  });

  it("keeps custom emoji identities exact even when the names match", async () => {
    const finalRows = [
      makeBasesRow({
        clanTag: "#PYPY",
        compactCopyLine: "Alpha | âš« | âŒ Bases not checked",
        badgeEmojiInline: "<:alpha:111>",
        badgeEmojiId: "111",
        badgeEmojiName: "alpha",
        contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
      }),
    ];
    prismaMock.trackedMessage.findUnique.mockResolvedValue({
      ...makeBasesTrackedChecklistRow(),
      metadata: {
        ...makeBasesTrackedChecklistRow().metadata,
        rows: finalRows.map((row) => ({ ...row })),
      },
    } as any);
    const stateServiceModule = await import("../src/services/FwaMatchChecklistStateService");
    vi.spyOn(stateServiceModule, "buildFwaMatchChecklistRenderStateForGuild").mockResolvedValue({
      rows: finalRows,
      scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-reconcile",
      expiresAt: new Date("2026-06-13T22:00:00.000Z"),
    } as any);

    const { message, fetch, react } = makeRefreshMessage({
      id: "bases-message-1",
      reactionEntries: [
        {
          emojiInline: "<:alpha:111>",
          count: 1,
          me: true,
        },
        {
          emojiInline: "<:alpha:222>",
          count: 1,
          me: true,
        },
      ],
    });

    await expect(trackedMessageService.refreshFwaMatchChecklistMessage(message as any)).resolves.toBe(true);

    expect(fetch).not.toHaveBeenCalled();
    expect(react).not.toHaveBeenCalled();
  });

  it("treats an empty fetched reaction cache as a normal empty refresh", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue(makeBasesTrackedChecklistRow());

    const finalRows = [
      makeBasesRow({
        clanTag: "#PYPY",
        compactCopyLine: "Alpha | âš« | âŒ Bases not checked",
        badgeEmojiInline: "<:alpha:111>",
        badgeEmojiId: "111",
        badgeEmojiName: "alpha",
        contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
      }),
    ];
    const stateServiceModule = await import("../src/services/FwaMatchChecklistStateService");
    vi.spyOn(stateServiceModule, "buildFwaMatchChecklistRenderStateForGuild").mockResolvedValue({
      rows: finalRows,
      scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-reconcile",
      expiresAt: new Date("2026-06-13T22:00:00.000Z"),
    } as any);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { message, fetch, react } = makeRefreshMessage({
      id: "bases-message-1",
      partial: true,
      reactionEntries: [],
    });
    fetch.mockResolvedValueOnce({
      id: "bases-message-1",
      reactions: {
        cache: new Map(),
      },
    });

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
        rows: finalRows as any,
        scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-reconcile",
        expiresAt: new Date("2026-06-13T22:00:00.000Z"),
      }),
    ).resolves.toBe(true);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(react).toHaveBeenCalledTimes(1);
    expect(react).toHaveBeenCalledWith("<:alpha:111>");
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("fetches when the cache only has unrelated reactions before reconciling a target row", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue({
      ...makeBasesTrackedChecklistRow(),
      metadata: {
        ...makeBasesTrackedChecklistRow().metadata,
        rows: [
          makeBasesRow({
            clanTag: "#PYPY",
            compactCopyLine: "Alpha | âš« | âŒ Bases not checked",
            badgeEmojiInline: "<:alpha:111>",
            badgeEmojiId: "111",
            badgeEmojiName: "alpha",
            contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
          }),
        ],
      },
    } as any);

    const finalRows = [
      makeBasesRow({
        clanTag: "#PYPY",
        compactCopyLine: "Alpha | âš« | âŒ Bases not checked",
        badgeEmojiInline: "<:alpha:111>",
        badgeEmojiId: "111",
        badgeEmojiName: "alpha",
        contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
      }),
    ];
    const stateServiceModule = await import("../src/services/FwaMatchChecklistStateService");
    vi.spyOn(stateServiceModule, "buildFwaMatchChecklistRenderStateForGuild").mockResolvedValue({
      rows: finalRows,
      scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-reconcile",
      expiresAt: new Date("2026-06-13T22:00:00.000Z"),
    } as any);

    const { message, fetch, react } = makeRefreshMessage({
      id: "bases-message-1",
      reactionEntries: [
        {
          emojiInline: "<:bravo:222>",
          count: 1,
          me: true,
        },
      ],
    });
    fetch.mockResolvedValueOnce({
      id: "bases-message-1",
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
          [
            "bravo",
            {
              emoji: { id: "222", name: "bravo" },
              count: 1,
              me: true,
            },
          ],
        ]),
      },
    });

    await expect(trackedMessageService.refreshFwaMatchChecklistMessage(message as any)).resolves.toBe(true);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(react).not.toHaveBeenCalled();
  });

  it("fetches when the target reaction exists but bot membership is still undefined", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue({
      ...makeBasesTrackedChecklistRow(),
      metadata: {
        ...makeBasesTrackedChecklistRow().metadata,
        rows: [
          makeBasesRow({
            clanTag: "#PYPY",
            compactCopyLine: "Alpha | âš« | âŒ Bases not checked",
            badgeEmojiInline: "<:alpha:111>",
            badgeEmojiId: "111",
            badgeEmojiName: "alpha",
            contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
          }),
        ],
      },
    } as any);

    const finalRows = [
      makeBasesRow({
        clanTag: "#PYPY",
        compactCopyLine: "Alpha | âš« | âŒ Bases not checked",
        badgeEmojiInline: "<:alpha:111>",
        badgeEmojiId: "111",
        badgeEmojiName: "alpha",
        contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
      }),
    ];
    const stateServiceModule = await import("../src/services/FwaMatchChecklistStateService");
    vi.spyOn(stateServiceModule, "buildFwaMatchChecklistRenderStateForGuild").mockResolvedValue({
      rows: finalRows,
      scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-reconcile",
      expiresAt: new Date("2026-06-13T22:00:00.000Z"),
    } as any);

    const { message, fetch, react } = makeRefreshMessage({
      id: "bases-message-1",
      reactionEntries: [
        {
          emojiInline: "<:alpha:111>",
          count: 1,
        },
      ],
    });
    const alphaReaction = message.reactions.cache.get("custom:111") as { me?: boolean | null } | undefined;
    if (alphaReaction) {
      delete alphaReaction.me;
    }
    fetch.mockResolvedValueOnce({
      id: "bases-message-1",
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
    });

    await expect(trackedMessageService.refreshFwaMatchChecklistMessage(message as any)).resolves.toBe(true);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(react).not.toHaveBeenCalled();
  });

  it("continues the refresh when a hydration fetch fails during activation", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue({
      ...makeBasesTrackedChecklistRow(),
      metadata: {
        ...makeBasesTrackedChecklistRow().metadata,
        rows: [
          makeBasesRow({
            clanTag: "#PYPY",
            compactCopyLine: "Alpha | âš« | âŒ Bases not checked",
            badgeEmojiInline: "<:alpha:111>",
            badgeEmojiId: "111",
            badgeEmojiName: "alpha",
            contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
          }),
        ],
      },
    } as any);

    const finalRows = [
      makeBasesRow({
        clanTag: "#PYPY",
        compactCopyLine: "Alpha | âš« | âŒ Bases not checked",
        badgeEmojiInline: "<:alpha:111>",
        badgeEmojiId: "111",
        badgeEmojiName: "alpha",
        contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
      }),
    ];
    const stateServiceModule = await import("../src/services/FwaMatchChecklistStateService");
    vi.spyOn(stateServiceModule, "buildFwaMatchChecklistRenderStateForGuild").mockResolvedValue({
      rows: finalRows,
      scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-reconcile",
      expiresAt: new Date("2026-06-13T22:00:00.000Z"),
    } as any);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { message, fetch, react, edit } = makeRefreshMessage({
      id: "bases-message-1",
      reactionEntries: [],
    });
    fetch.mockRejectedValueOnce(new Error("hydrate failed"));

    await expect(trackedMessageService.refreshFwaMatchChecklistMessage(message as any)).resolves.toBe(true);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(react).not.toHaveBeenCalled();
    expect(edit).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalled();
  });

  it("rebuilds an active final-row reaction from an empty authoritative cache after a skipped source row", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue({
      ...makeBasesTrackedChecklistRow(),
      metadata: {
        ...makeBasesTrackedChecklistRow().metadata,
        rows: [
          {
            ...makeBasesTrackedChecklistRow().metadata.rows[0],
            basesStatus: "skipped",
            compactCopyLine: "Alpha | ðŸ”˜ | Skipped this sync ðŸ˜´",
            matchType: "UNKNOWN",
            warId: null,
            opponentTag: null,
            warStartTimeIso: null,
            contextKey: null,
          },
        ],
      },
    } as any);

    const finalRows = [
      makeBasesRow({
        clanTag: "#PYPY",
        compactCopyLine: "Alpha | âš« | âŒ Bases not checked",
        badgeEmojiInline: "<:alpha:111>",
        badgeEmojiId: "111",
        badgeEmojiName: "alpha",
        contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
      }),
    ];
    const stateServiceModule = await import("../src/services/FwaMatchChecklistStateService");
    vi.spyOn(stateServiceModule, "buildFwaMatchChecklistRenderStateForGuild").mockResolvedValue({
      rows: finalRows,
      scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-reconcile",
      expiresAt: new Date("2026-06-13T22:00:00.000Z"),
    } as any);

    const { message, fetch, react, edit } = makeRefreshMessage({
      id: "bases-message-1",
      partial: true,
      reactionEntries: [],
    });
    fetch.mockResolvedValueOnce({
      id: "bases-message-1",
      reactions: {
        cache: new Map(),
      },
    });

    await expect(
      trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
        rows: finalRows as any,
        scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-reconcile",
        expiresAt: new Date("2026-06-13T22:00:00.000Z"),
      }),
    ).resolves.toBe(true);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(react).toHaveBeenCalledTimes(1);
    expect(react).toHaveBeenCalledWith("<:alpha:111>");
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit.mock.calls.at(-1)?.[0]?.content).toBe(
      buildFwaMatchBasesMessageContent({ rows: finalRows as any }),
    );
    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            basesReactionBaselines: expect.arrayContaining([
              expect.objectContaining({
                contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
                reactionKey: "custom:111",
                userCount: 0,
              }),
            ]),
          }),
        }),
      }),
    );
  });

  describe("bases checklist failure recovery", () => {
    const cloneTrackedMetadata = (metadata: any) => ({
      ...metadata,
      rows: Array.isArray(metadata.rows) ? metadata.rows.map((row: any) => ({ ...row })) : metadata.rows,
      basesReactionBaselines: Array.isArray(metadata.basesReactionBaselines)
        ? metadata.basesReactionBaselines.map((baseline: any) => ({ ...baseline }))
        : metadata.basesReactionBaselines,
    });

    const makeActiveAlphaRow = (overrides: Record<string, any> = {}) =>
      makeBasesRow({
        clanTag: "#PYPY",
        compactCopyLine: "Alpha | âš« | âŒ Bases not checked",
        badgeEmojiInline: "<:alpha:111>",
        badgeEmojiId: "111",
        badgeEmojiName: "alpha",
        contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
        ...overrides,
      });

    const makeSkippedThenActiveBasesTrackedChecklistRow = () => ({
      ...makeBasesTrackedChecklistRow(),
      metadata: {
        ...makeBasesTrackedChecklistRow().metadata,
        rows: [
          {
            ...makeBasesTrackedChecklistRow().metadata.rows[0],
            basesStatus: "skipped",
            compactCopyLine: "Alpha | ðŸ”˜ | Skipped this sync ðŸ˜´",
            matchType: "UNKNOWN",
            warId: null,
            opponentTag: null,
            warStartTimeIso: null,
            contextKey: null,
          },
        ],
      },
    });

    it("persists, resolves, and then stabilizes a pending bases baseline across refreshes", async () => {
      let persistedTrackedRow = {
        ...makeSkippedThenActiveBasesTrackedChecklistRow(),
        metadata: cloneTrackedMetadata(makeSkippedThenActiveBasesTrackedChecklistRow().metadata),
      } as any;
      prismaMock.trackedMessage.findUnique.mockImplementation(async () => persistedTrackedRow);
      prismaMock.trackedMessage.update.mockImplementation(async ({ data }) => {
        persistedTrackedRow = {
          ...persistedTrackedRow,
          metadata: cloneTrackedMetadata(data.metadata as any),
        };
        return persistedTrackedRow;
      });

      const finalRows = [makeActiveAlphaRow()];
      const stateServiceModule = await import("../src/services/FwaMatchChecklistStateService");
      vi.spyOn(stateServiceModule, "buildFwaMatchChecklistRenderStateForGuild").mockResolvedValue({
        rows: finalRows,
        scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-pending",
        expiresAt: new Date("2026-06-13T22:00:00.000Z"),
      } as any);
      const setCompletion = vi
        .spyOn(trackedMessageService, "setFwaMatchChecklistBasesCompletion")
        .mockImplementation(mockBasesCompletionTransition);
      const recordBasesChecklistChecked = vi.spyOn(
        repWorkActivityService,
        "recordBasesChecklistChecked",
      );
      const { message, fetch, react, edit } = makeRefreshMessage({
        id: "bases-message-1",
        reactionEntries: [],
      });

      fetch.mockRejectedValueOnce(new Error("hydrate failed"));

      await expect(
        trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
          rows: finalRows as any,
          scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-pending",
          expiresAt: new Date("2026-06-13T22:00:00.000Z"),
        }),
      ).resolves.toBe(true);

      expect(fetch).toHaveBeenCalledTimes(1);
      expect(react).not.toHaveBeenCalled();
      expect(setCompletion).not.toHaveBeenCalled();
      expect(recordBasesChecklistChecked).not.toHaveBeenCalled();
      expect(edit).toHaveBeenCalledTimes(1);
      expect(persistedTrackedRow.metadata.basesReactionBaselines).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
            reactionKey: "custom:111",
            userCount: null,
            status: "pending",
          }),
        ]),
      );

      fetch.mockResolvedValueOnce({
        id: "bases-message-1",
        reactions: {
          cache: new Map([
            [
              "alpha",
              {
                emoji: { id: "111", name: "alpha" },
                count: 1,
                me: false,
              },
            ],
          ]),
        },
      });

      await expect(
        trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
          rows: finalRows as any,
          scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-pending",
          expiresAt: new Date("2026-06-13T22:00:00.000Z"),
        }),
      ).resolves.toBe(true);

      expect(fetch).toHaveBeenCalledTimes(2);
      expect(react).toHaveBeenCalledTimes(1);
      expect(react).toHaveBeenCalledWith("<:alpha:111>");
      expect(setCompletion).not.toHaveBeenCalled();
      expect(recordBasesChecklistChecked).not.toHaveBeenCalled();
      expect(persistedTrackedRow.metadata.basesReactionBaselines).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
            reactionKey: "custom:111",
            userCount: 1,
          }),
        ]),
      );

      await expect(
        trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
          rows: finalRows as any,
          scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-pending",
          expiresAt: new Date("2026-06-13T22:00:00.000Z"),
        }),
      ).resolves.toBe(true);

      expect(fetch).toHaveBeenCalledTimes(2);
      expect(react).toHaveBeenCalledTimes(1);
      expect(setCompletion).not.toHaveBeenCalled();
      expect(recordBasesChecklistChecked).not.toHaveBeenCalled();
      expect(edit).toHaveBeenCalledTimes(3);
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

    it("treats an explicit add as authoritative even when hydration fails", async () => {
      prismaMock.trackedMessage.findUnique.mockResolvedValue(makeBasesTrackedChecklistRow());

      const finalRows = [makeActiveAlphaRow()];
      const stateServiceModule = await import("../src/services/FwaMatchChecklistStateService");
      vi.spyOn(stateServiceModule, "buildFwaMatchChecklistRenderStateForGuild").mockResolvedValue({
        rows: finalRows,
        scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-add",
        expiresAt: new Date("2026-06-13T22:00:00.000Z"),
      } as any);
      const setCompletion = vi
        .spyOn(trackedMessageService, "setFwaMatchChecklistBasesCompletion")
        .mockImplementation(mockBasesCompletionTransition);
      const recordBasesChecklistChecked = vi.spyOn(
        repWorkActivityService,
        "recordBasesChecklistChecked",
      );
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const { message, fetch, react, edit } = makeRefreshMessage({
        id: "bases-message-1",
        reactionEntries: [],
      });
      fetch.mockRejectedValueOnce(new Error("hydrate failed"));

      await expect(
        trackedMessageService.refreshFwaMatchChecklistMessage(message as any, {
          kind: "add",
          reactorUserId: "111111111111111111",
          reaction: {
            emoji: { id: "111", name: "alpha" },
            count: 1,
          },
        } as any, {
          rows: finalRows as any,
          scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-remove",
          expiresAt: new Date("2026-06-13T22:00:00.000Z"),
        }),
      ).resolves.toBe(true);

      expect(fetch).toHaveBeenCalledTimes(1);
      expect(react).not.toHaveBeenCalled();
      expect(setCompletion).toHaveBeenCalledTimes(1);
      expect(setCompletion).toHaveBeenCalledWith(
        expect.objectContaining({
          clanTag: "#PYPY",
          checked: true,
          warId: 1001,
          warStartTime: new Date("2026-06-13T18:00:00.000Z"),
          opponentTag: "#OPP1",
        }),
      );
      expect(recordBasesChecklistChecked).toHaveBeenCalledTimes(1);
      expect(recordBasesChecklistChecked).toHaveBeenCalledWith(
        expect.objectContaining({
          discordUserId: "111111111111111111",
          clanTag: "#PYPY",
          sourceMessageId: "bases-message-1",
          sourceTrackedMessageId: "tracked-bases-1",
        }),
      );
      expect(edit).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalled();
    });

    describe("roster-bound reaction confirmations", () => {
      const runAdd = async (rowOverrides: Record<string, any>) => {
        const storedRow = makeBasesTrackedChecklistRow();
        // The reaction handler confirms against the STORED row the human saw, so the digest lives there.
        storedRow.metadata.rows[0] = { ...storedRow.metadata.rows[0], ...rowOverrides };
        prismaMock.trackedMessage.findUnique.mockResolvedValue(storedRow);
        const finalRows = [makeActiveAlphaRow()]; // freshly rebuilt rows never carry the stale digest
        const stateServiceModule = await import("../src/services/FwaMatchChecklistStateService");
        vi.spyOn(stateServiceModule, "buildFwaMatchChecklistRenderStateForGuild").mockResolvedValue({
          rows: finalRows,
          scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-roster",
          expiresAt: new Date("2026-06-13T22:00:00.000Z"),
        } as any);
        const setCompletion = vi
          .spyOn(trackedMessageService, "setFwaMatchChecklistBasesCompletion")
          .mockImplementation(mockBasesCompletionTransition);
        const recordBasesChecklistChecked = vi.spyOn(repWorkActivityService, "recordBasesChecklistChecked");
        const { message } = makeRefreshMessage({ id: "bases-message-1", reactionEntries: [] });
        await trackedMessageService.refreshFwaMatchChecklistMessage(
          message as any,
          { kind: "add", reactorUserId: "111111111111111111", reaction: { emoji: { id: "111", name: "alpha" }, count: 1 } } as any,
          {
            rows: finalRows as any,
            scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-roster",
            expiresAt: new Date("2026-06-13T22:00:00.000Z"),
          },
        );
        return { setCompletion, recordBasesChecklistChecked };
      };
      const evidence = (digest: string) => ({
        digest,
        syncNumber: 1,
        members: [
          { playerTag: "#PPPP", playerName: "A", position: 1 },
          { playerTag: "#YYYY", playerName: "B", position: 2 },
        ],
      });

      it("persists the reviewed roster when the row's digest still matches the current roster", async () => {
        rosterEvidenceMock.load.mockResolvedValue(evidence("same"));
        const { setCompletion, recordBasesChecklistChecked } = await runAdd({ rosterDigest: "same" });
        expect(setCompletion).toHaveBeenCalledWith(
          expect.objectContaining({ checked: true, reviewedRosterTags: ["#PPPP", "#YYYY"], completionActorUserId: "111111111111111111" }),
        );
        expect(recordBasesChecklistChecked).toHaveBeenCalledTimes(1);
      });

      it("publishes a late-valid digest through automatic refresh before a rep reaction persists it", async () => {
        const tracked = makeBasesTrackedChecklistRow();
        tracked.metadata.autoRefreshClaimToken = "claim-roster-ready";
        prismaMock.trackedMessage.findUnique.mockImplementation(async () => tracked);
        prismaMock.trackedMessage.updateMany.mockImplementation(async ({ data }: any) => {
          tracked.metadata = data.metadata;
          return { count: 1 };
        });
        rosterEvidenceMock.load.mockResolvedValue(evidence("current-roster"));
        const currentRow = {
          ...makeActiveAlphaRow(),
          matchType: "FWA",
          outcome: "WIN",
          rosterDigest: "current-roster",
        };
        const { message } = makeRefreshMessage({ id: "bases-message-1", reactionEntries: [] });

        await expect(trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
          rows: [currentRow] as any,
          scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-roster-ready",
          automatic: true,
          autoRefreshClaimToken: "claim-roster-ready",
        })).resolves.toBe(true);
        expect(tracked.metadata.rows[0].rosterDigest).toBe("current-roster");

        const setCompletion = vi
          .spyOn(trackedMessageService, "setFwaMatchChecklistBasesCompletion")
          .mockImplementation(mockBasesCompletionTransition);
        await expect(trackedMessageService.refreshFwaMatchChecklistMessage(
          message as any,
          {
            kind: "add",
            reactorUserId: "111111111111111111",
            reaction: { emoji: { id: "111", name: "alpha" }, count: 2 },
          } as any,
        )).resolves.toBe(true);
        expect(setCompletion).toHaveBeenCalledWith(
          expect.objectContaining({
            checked: true,
            completionActorUserId: "111111111111111111",
            reviewedRosterTags: ["#PPPP", "#YYYY"],
          }),
        );
      });

      it("rejects a stale reaction when players joined after the checklist was rendered (no confirmation, no credit)", async () => {
        rosterEvidenceMock.load.mockResolvedValue(evidence("grown"));
        const { setCompletion, recordBasesChecklistChecked } = await runAdd({ rosterDigest: "rendered-earlier" });
        expect(setCompletion).not.toHaveBeenCalled();
        expect(recordBasesChecklistChecked).not.toHaveBeenCalled();
      });

      it("fails closed when roster evidence is unavailable or unreadable for a roster-bound row", async () => {
        rosterEvidenceMock.load.mockResolvedValueOnce(null);
        expect((await runAdd({ rosterDigest: "same" })).setCompletion).not.toHaveBeenCalled();
        rosterEvidenceMock.load.mockRejectedValueOnce(new Error("db down"));
        expect((await runAdd({ rosterDigest: "same" })).setCompletion).not.toHaveBeenCalled();
      });

      it("rows without a digest (legacy/unbound) confirm without claiming a reviewed roster", async () => {
        const { setCompletion } = await runAdd({});
        expect(setCompletion).toHaveBeenCalledWith(expect.objectContaining({ checked: true, reviewedRosterTags: null }));
        expect(rosterEvidenceMock.load).not.toHaveBeenCalled();
      });
    });

    it("leaves a pending baseline unresolved when a remove event cannot be authoritatively observed", async () => {
      prismaMock.trackedMessage.findUnique.mockResolvedValue(
        makePendingBasesTrackedChecklistRow(),
      );

      const finalRows = [makeActiveAlphaRow()];
      const stateServiceModule = await import("../src/services/FwaMatchChecklistStateService");
      vi.spyOn(stateServiceModule, "buildFwaMatchChecklistRenderStateForGuild").mockResolvedValue({
        rows: finalRows,
        scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-remove",
        expiresAt: new Date("2026-06-13T22:00:00.000Z"),
      } as any);
      const setCompletion = vi
        .spyOn(trackedMessageService, "setFwaMatchChecklistBasesCompletion")
        .mockImplementation(mockBasesCompletionTransition);
      const recordBasesChecklistChecked = vi.spyOn(
        repWorkActivityService,
        "recordBasesChecklistChecked",
      );
      const { message, fetch, react } = makeRefreshMessage({
        id: "bases-message-1",
        reactionEntries: [],
      });
      fetch.mockRejectedValueOnce(new Error("hydrate failed"));

      await expect(
        trackedMessageService.refreshFwaMatchChecklistMessage(message as any, {
          kind: "remove",
          reaction: {
            emoji: { id: "111", name: "alpha" },
            count: 1,
          },
        } as any, {
          rows: finalRows as any,
          scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-remove",
          expiresAt: new Date("2026-06-13T22:00:00.000Z"),
        }),
      ).resolves.toBe(true);

      expect(fetch).toHaveBeenCalledTimes(1);
      expect(react).not.toHaveBeenCalled();
      expect(setCompletion).not.toHaveBeenCalled();
      expect(recordBasesChecklistChecked).not.toHaveBeenCalled();
      expect(
        prismaMock.trackedMessage.update.mock.calls.at(-1)?.[0]?.data?.metadata?.basesReactionBaselines,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
            reactionKey: "custom:111",
            status: "pending",
          }),
        ]),
      );
    });

    it("keeps unrelated rows moving when one pending target cannot be resolved", async () => {
      prismaMock.trackedMessage.findUnique.mockResolvedValue(
        makePendingBasesTrackedChecklistRow({
          rows: [
            makeActiveAlphaRow(),
            makeBasesRow({
              clanTag: "#TWC",
              compactCopyLine: "Bravo | âš« | âŒ Bases not checked",
              badgeEmojiInline: "<:bravo:222>",
              badgeEmojiId: "222",
              badgeEmojiName: "bravo",
              contextKey: "ctx-bravo",
            }),
            makeBasesRow({
              clanTag: "#RR",
              compactCopyLine: "Charlie | âš« | âŒ Bases not checked",
              badgeEmojiInline: "<:charlie:333>",
              badgeEmojiId: "333",
              badgeEmojiName: "charlie",
              contextKey: "ctx-charlie",
            }),
          ],
        }),
      );

      const finalRows = [
        makeActiveAlphaRow(),
        makeBasesRow({
          clanTag: "#TWC",
          compactCopyLine: "Bravo | âš« | âŒ Bases not checked",
          badgeEmojiInline: "<:bravo:222>",
          badgeEmojiId: "222",
          badgeEmojiName: "bravo",
          contextKey: "ctx-bravo",
        }),
        makeBasesRow({
          clanTag: "#RR",
          compactCopyLine: "Charlie | âš« | âŒ Bases not checked",
          badgeEmojiInline: "<:charlie:333>",
          badgeEmojiId: "333",
          badgeEmojiName: "charlie",
          contextKey: "ctx-charlie",
        }),
      ];
      const stateServiceModule = await import("../src/services/FwaMatchChecklistStateService");
      vi.spyOn(stateServiceModule, "buildFwaMatchChecklistRenderStateForGuild").mockResolvedValue({
        rows: finalRows,
        scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-isolation",
        expiresAt: new Date("2026-06-13T22:00:00.000Z"),
      } as any);
      const { message, fetch, react, edit } = makeRefreshMessage({
        id: "bases-message-1",
        reactionEntries: [
          {
            emojiInline: "<:bravo:222>",
            count: 1,
            me: true,
          },
          {
            emojiInline: "<:charlie:333>",
            count: 1,
            me: false,
          },
        ],
      });
      fetch.mockRejectedValueOnce(new Error("hydrate failed"));

      await expect(
        trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
          rows: finalRows as any,
          scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-isolation",
          expiresAt: new Date("2026-06-13T22:00:00.000Z"),
        }),
      ).resolves.toBe(true);

      expect(fetch).toHaveBeenCalledTimes(1);
      expect(react).toHaveBeenCalledTimes(1);
      expect(react).toHaveBeenCalledWith("<:charlie:333>");
      expect(edit).toHaveBeenCalledTimes(1);
    });

    it.each([
      {
        name: "the row disappears",
        finalRows: [
          makeBasesRow({
            clanTag: "#TWC",
            compactCopyLine: "Bravo | âš« | âŒ Bases not checked",
            badgeEmojiInline: "<:bravo:222>",
            badgeEmojiId: "222",
            badgeEmojiName: "bravo",
            contextKey: "ctx-bravo",
          }),
        ],
        expected: null,
      },
      {
        name: "the row becomes skipped",
        finalRows: [
          makeBasesRow({
            clanTag: "#PYPY",
            compactCopyLine: "Alpha | ðŸ”˜ | Skipped this sync ðŸ˜´",
            badgeEmojiInline: "<:alpha:111>",
            badgeEmojiId: "111",
            badgeEmojiName: "alpha",
            basesStatus: "skipped",
            warId: null,
            opponentTag: null,
            warStartTimeIso: null,
            contextKey: null,
          }),
        ],
        expected: null,
      },
      {
        name: "the context rolls over",
        finalRows: [
          makeBasesRow({
            clanTag: "#PYPY",
            compactCopyLine: "Alpha | âš« | âŒ Bases not checked",
            badgeEmojiInline: "<:alpha:111>",
            badgeEmojiId: "111",
            badgeEmojiName: "alpha",
            contextKey: "clan=#PYPY|war=1002|opponent=OPP2",
          }),
        ],
        expected: {
          contextKey: "clan=#PYPY|war=1002|opponent=OPP2",
          reactionKey: "custom:111",
        },
      },
      {
        name: "the emoji ID rolls over",
        finalRows: [
          makeBasesRow({
            clanTag: "#PYPY",
            compactCopyLine: "Alpha | âš« | âŒ Bases not checked",
            badgeEmojiInline: "<:alpha:222>",
            badgeEmojiId: "222",
            badgeEmojiName: "alpha",
            contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
          }),
        ],
        expected: {
          contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
          reactionKey: "custom:222",
        },
      },
    ])("cleans up obsolete pending bases baselines when $name", async ({ finalRows, expected }) => {
      prismaMock.trackedMessage.findUnique.mockResolvedValue(
        makePendingBasesTrackedChecklistRow({
          rows: [makeActiveAlphaRow()],
        }),
      );

      const stateServiceModule = await import("../src/services/FwaMatchChecklistStateService");
      vi.spyOn(stateServiceModule, "buildFwaMatchChecklistRenderStateForGuild").mockResolvedValue({
        rows: finalRows as any,
        scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-cleanup",
        expiresAt: new Date("2026-06-13T22:00:00.000Z"),
      } as any);
      const { message, fetch, react } = makeRefreshMessage({
        id: "bases-message-1",
        reactionEntries: [],
      });
      fetch.mockRejectedValueOnce(new Error("hydrate failed"));

      await expect(
        trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
          rows: finalRows as any,
          scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-cleanup",
          expiresAt: new Date("2026-06-13T22:00:00.000Z"),
        }),
      ).resolves.toBe(true);

      expect(fetch).toHaveBeenCalledTimes(1);
      expect(react).not.toHaveBeenCalled();
      const baselines =
        prismaMock.trackedMessage.update.mock.calls.at(-1)?.[0]?.data?.metadata?.basesReactionBaselines ?? [];
      expect(baselines).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
            reactionKey: "custom:111",
          }),
        ]),
      );
      if (expected) {
        expect(baselines).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              contextKey: expected.contextKey,
              reactionKey: expected.reactionKey,
              status: "pending",
            }),
          ]),
        );
      }
    });
  });

  describe("mail checklist badge reaction reconciliation", () => {
    beforeEach(() => {
      vi.spyOn(repWorkActivityService, "recordMailChecked").mockResolvedValue(true);
    });

    it("keeps Mail completion event-driven across refreshes, cache misses, removal, and sync changes", async () => {
      const rows = [
        makeMailRow({
          clanTag: "#RR",
          compactCopyLine: "Alpha | [ ] | Mail not checked",
          badgeEmojiInline: "<:alpha:111>",
          badgeEmojiId: "111",
          badgeEmojiName: "alpha",
          contextKey: "ctx-rr",
        }),
        makeMailRow({
          clanTag: "#SH",
          compactCopyLine: "Bravo | [ ] | Mail not checked",
          badgeEmojiInline: "<:bravo:222>",
          badgeEmojiId: "222",
          badgeEmojiName: "bravo",
          contextKey: "ctx-sh",
        }),
      ];
      let currentTracked: any = {
        ...makeMailTrackedChecklistRowWithRows(rows),
        referenceId: "sync-a",
        metadata: {
          ...makeMailTrackedChecklistRowWithRows(rows).metadata,
          referenceId: "sync-a",
          autoRefreshClaimToken: "claim-a",
        },
      };
      prismaMock.trackedMessage.findUnique.mockImplementation(async () => currentTracked);
      prismaMock.trackedMessage.updateMany.mockImplementation(async (args: any) => {
        if (!matchesTrackedMessageCasMetadata(args, currentTracked.metadata)) return { count: 0 };
        currentTracked = {
          ...currentTracked,
          ...(args.data?.expiresAt ? { expiresAt: args.data.expiresAt } : {}),
          metadata: args.data.metadata,
        };
        return { count: 1 };
      });

      const reactionCache = new Map<string, any>();
      const message: any = {
        id: "mail-message-1",
        reactions: { cache: reactionCache },
        fetch: vi.fn().mockResolvedValue({ id: "mail-message-1", reactions: { cache: reactionCache } }),
        react: vi.fn().mockImplementation(async (emoji: string) => {
          const custom = /^<a?:([A-Za-z0-9_]{2,32}):(\d{1,22})>$/.exec(emoji);
          const key = `custom:${custom?.[2]}`;
          const existing = reactionCache.get(key);
          reactionCache.set(key, {
            emoji: { id: custom?.[2] ?? null, name: custom?.[1] ?? null },
            count: existing?.count ?? 1,
            me: true,
          });
        }),
        edit: vi.fn().mockResolvedValue(undefined),
      };
      const refresh = (change?: any, options?: any) =>
        trackedMessageService.refreshFwaMatchChecklistMessage(message, change, options);
      const contentWith = (checkedClanTags: string[]) =>
        buildFwaMatchChecklistMessageContent({ rows, checkedClanTags });
      const accountabilitySpy = vi
        .spyOn(fwaAccountabilityNotificationService, "notifyMailConfirmed")
        .mockResolvedValue(true);

      await expect(refresh()).resolves.toBe(true);
      expect(currentTracked.metadata.checkedClanTags).toEqual([]);

      reactionCache.set("custom:111", {
        emoji: { id: "111", name: "alpha" }, count: 2, me: true,
      });
      await expect(refresh({
        kind: "add",
        reactorUserId: "user-rr",
        reaction: { emoji: { id: "111", name: "alpha" }, count: 2 },
      }, { client: {} as any })).resolves.toBe(true);
      expect(currentTracked.metadata.checkedClanTags).toEqual(["RR"]);
      expect(accountabilitySpy).not.toHaveBeenCalled();

      reactionCache.set("custom:222", {
        emoji: { id: "222", name: "bravo" }, count: 2, me: true,
      });
      await expect(refresh({
        kind: "add",
        reactorUserId: "user-sh",
        reaction: { emoji: { id: "222", name: "bravo" }, count: 2 },
      })).resolves.toBe(true);
      expect(currentTracked.metadata.checkedClanTags).toEqual(["RR", "SH"]);

      await expect(refresh()).resolves.toBe(true);
      expect(message.edit.mock.calls.at(-1)?.[0]?.content).toBe(contentWith(["RR", "SH"]));

      const refreshedRows = rows.map((row) => ({
        ...row,
        compactCopyLine: row.compactCopyLine.replace("Mail not checked", "Mail still pending"),
      }));
      await expect(refresh(null, {
        rows: refreshedRows,
        scopeKey: "scope-refresh",
        automatic: true,
        autoRefreshClaimToken: "claim-a",
      })).resolves.toBe(true);
      expect(currentTracked.metadata.checkedClanTags).toEqual(["RR", "SH"]);

      reactionCache.delete("custom:222");
      await expect(refresh()).resolves.toBe(true);
      expect(currentTracked.metadata.checkedClanTags).toEqual(["RR", "SH"]);

      reactionCache.set("custom:111", {
        emoji: { id: "111", name: "alpha" }, count: 1, me: true,
      });
      await expect(refresh({
        kind: "remove",
        reaction: { emoji: { id: "111", name: "alpha" }, count: 1 },
      })).resolves.toBe(true);
      expect(currentTracked.metadata.checkedClanTags).toEqual(["SH"]);

      await expect(refresh()).resolves.toBe(true);
      expect(currentTracked.metadata.checkedClanTags).toEqual(["SH"]);

      const differentSync = {
        ...currentTracked,
        id: "tracked-mail-sync-b",
        messageId: "mail-message-sync-b",
        referenceId: "sync-b",
        metadata: {
          ...currentTracked.metadata,
          referenceId: "sync-b",
          scopeKey: "scope-refresh",
          checkedClanTags: [],
        },
      };
      currentTracked = differentSync;
      prismaMock.trackedMessage.findUnique.mockResolvedValue(differentSync);
      const differentMessage = {
        ...message,
        id: "mail-message-sync-b",
        edit: vi.fn().mockResolvedValue(undefined),
      };
      await expect(
        trackedMessageService.refreshFwaMatchChecklistMessage(differentMessage as any),
      ).resolves.toBe(true);
      expect(differentMessage.edit.mock.calls.at(-1)?.[0]?.content).toContain("☐");
    });

    it("uses a fresh snapshot for Mail removal instead of a stale cached count", async () => {
      const rows = [
        makeMailRow({
          clanTag: "#RR",
          compactCopyLine: "Alpha | [ ] | Mail not checked",
          badgeEmojiInline: "<:alpha:111>",
          badgeEmojiId: "111",
          badgeEmojiName: "alpha",
          contextKey: "ctx-rr",
        }),
        makeMailRow({
          clanTag: "#SH",
          compactCopyLine: "Bravo | [ ] | Mail not checked",
          badgeEmojiInline: "<:bravo:222>",
          badgeEmojiId: "222",
          badgeEmojiName: "bravo",
          contextKey: "ctx-sh",
        }),
      ];
      let currentTracked: any = {
        ...makeMailTrackedChecklistRowWithRows(rows, ["RR", "SH"]),
        metadata: {
          ...makeMailTrackedChecklistRowWithRows(rows, ["RR", "SH"]).metadata,
          autoRefreshClaimToken: "claim-a",
        },
      };
      prismaMock.trackedMessage.findUnique.mockImplementation(async () => currentTracked);
      prismaMock.trackedMessage.updateMany.mockImplementation(async (args: any) => {
        if (!matchesTrackedMessageCasMetadata(args, currentTracked.metadata)) return { count: 0 };
        currentTracked = { ...currentTracked, metadata: args.data.metadata };
        return { count: 1 };
      });

      const staleCache = new Map([
        ["custom:111", {
          emoji: { id: "111", name: "alpha" }, count: 1, me: true,
        }],
        ["custom:222", {
          emoji: { id: "222", name: "bravo" }, count: 1, me: true,
        }],
      ]);
      const freshAfterOneRemoval = new Map([
        ["custom:111", {
          emoji: { id: "111", name: "alpha" }, count: 2, me: true,
        }],
        ["custom:222", {
          emoji: { id: "222", name: "bravo" }, count: 1, me: true,
        }],
      ]);
      const freshAfterFinalRemoval = new Map([
        ["custom:111", {
          emoji: { id: "111", name: "alpha" }, count: 1, me: true,
        }],
        ["custom:222", {
          emoji: { id: "222", name: "bravo" }, count: 1, me: true,
        }],
      ]);
      const message: any = {
        id: "mail-message-1",
        reactions: { cache: staleCache },
        fetch: vi.fn()
          .mockResolvedValueOnce({ reactions: { cache: freshAfterOneRemoval } })
          .mockResolvedValueOnce({ reactions: { cache: freshAfterFinalRemoval } }),
        edit: vi.fn().mockResolvedValue(undefined),
      };

      await expect(trackedMessageService.refreshFwaMatchChecklistMessage(message, {
        kind: "remove",
        reaction: { emoji: { id: "111", name: "alpha" }, count: 2 },
      })).resolves.toBe(true);
      expect(message.fetch).toHaveBeenCalledTimes(1);
      expect(currentTracked.metadata.checkedClanTags).toEqual(["RR", "SH"]);

      await expect(trackedMessageService.refreshFwaMatchChecklistMessage(message, {
        kind: "remove",
        reaction: { emoji: { id: "111", name: "alpha" }, count: 1 },
      })).resolves.toBe(true);
      expect(message.fetch).toHaveBeenCalledTimes(2);
      expect(currentTracked.metadata.checkedClanTags).toEqual(["SH"]);

      await expect(trackedMessageService.refreshFwaMatchChecklistMessage(message)).resolves.toBe(true);
      await expect(trackedMessageService.refreshFwaMatchChecklistMessage(message, null, {
        automatic: true,
        autoRefreshClaimToken: "claim-a",
      })).resolves.toBe(true);
      expect(currentTracked.metadata.checkedClanTags).toEqual(["SH"]);
    });

    const malformedMailRemovalObservations: Array<[
      string,
      number | null,
      boolean | null,
    ]> = [
      ["null count", null, true],
      ["null bot membership", 1, null],
      ["bot-only count with bot membership", 0, true],
    ];

    it.each(malformedMailRemovalObservations)(
      "preserves Mail completion for a malformed fresh removal observation (%s)",
      async (_label, count, me) => {
        const rows = [
          makeMailRow({
            clanTag: "#RR",
            compactCopyLine: "Alpha | [ ] | Mail not checked",
            badgeEmojiInline: "<:alpha:111>",
            badgeEmojiId: "111",
            badgeEmojiName: "alpha",
            contextKey: "ctx-rr",
          }),
        ];
        let currentTracked: any = {
          ...makeMailTrackedChecklistRowWithRows(rows, ["RR"]),
        };
        prismaMock.trackedMessage.findUnique.mockImplementation(async () => currentTracked);
        prismaMock.trackedMessage.updateMany.mockImplementation(async (args: any) => {
          if (!matchesTrackedMessageCasMetadata(args, currentTracked.metadata)) return { count: 0 };
          currentTracked = { ...currentTracked, metadata: args.data.metadata };
          return { count: 1 };
        });

        const message: any = {
          id: "mail-message-1",
          reactions: {
            cache: new Map([
              ["custom:111", {
                emoji: { id: "111", name: "alpha" }, count: 1, me: true,
              }],
            ]),
          },
          fetch: vi.fn().mockResolvedValue({
            reactions: {
              cache: new Map([
                ["custom:111", {
                  emoji: { id: "111", name: "alpha" }, count, me,
                }],
              ]),
            },
          }),
          react: vi.fn().mockResolvedValue(undefined),
          edit: vi.fn().mockResolvedValue(undefined),
        };

        await expect(trackedMessageService.refreshFwaMatchChecklistMessage(message, {
          kind: "remove",
          reaction: { emoji: { id: "111", name: "alpha" }, count: 0 },
        })).resolves.toBe(true);

        expect(message.fetch).toHaveBeenCalledTimes(1);
        expect(currentTracked.metadata.checkedClanTags).toEqual(["RR"]);
      },
    );

    it("clears Mail completion when a fresh removal snapshot has no matching reaction", async () => {
      const rows = [
        makeMailRow({
          clanTag: "#RR",
          compactCopyLine: "Alpha | [ ] | Mail not checked",
          badgeEmojiInline: "<:alpha:111>",
          badgeEmojiId: "111",
          badgeEmojiName: "alpha",
          contextKey: "ctx-rr",
        }),
      ];
      let currentTracked: any = {
        ...makeMailTrackedChecklistRowWithRows(rows, ["RR"]),
      };
      prismaMock.trackedMessage.findUnique.mockImplementation(async () => currentTracked);
      prismaMock.trackedMessage.updateMany.mockImplementation(async (args: any) => {
        if (!matchesTrackedMessageCasMetadata(args, currentTracked.metadata)) return { count: 0 };
        currentTracked = { ...currentTracked, metadata: args.data.metadata };
        return { count: 1 };
      });

      const message: any = {
        id: "mail-message-1",
        reactions: {
          cache: new Map([
            ["custom:111", {
              emoji: { id: "111", name: "alpha" }, count: 1, me: true,
            }],
          ]),
        },
        fetch: vi.fn().mockResolvedValue({ reactions: { cache: new Map() } }),
        react: vi.fn().mockResolvedValue(undefined),
        edit: vi.fn().mockResolvedValue(undefined),
      };

      await expect(trackedMessageService.refreshFwaMatchChecklistMessage(message, {
        kind: "remove",
        reaction: { emoji: { id: "111", name: "alpha" }, count: 0 },
      })).resolves.toBe(true);

      expect(message.fetch).toHaveBeenCalledTimes(1);
      expect(currentTracked.metadata.checkedClanTags).toEqual([]);
    });

    it("merges a newer reaction completion after an automatic-refresh CAS conflict", async () => {
      const rows = [
        makeMailRow({
          clanTag: "#RR",
          compactCopyLine: "Alpha | [ ] | Mail not checked",
          badgeEmojiInline: "<:alpha:111>",
          badgeEmojiId: "111",
          badgeEmojiName: "alpha",
          contextKey: "ctx-rr",
        }),
      ];
      let currentTracked: any = {
        ...makeMailTrackedChecklistRowWithRows(rows),
        metadata: {
          ...makeMailTrackedChecklistRowWithRows(rows).metadata,
          autoRefreshClaimToken: "claim-a",
          checkedClanTags: [],
        },
      };
      prismaMock.trackedMessage.findUnique.mockImplementation(async () => currentTracked);
      let attempts = 0;
      prismaMock.trackedMessage.updateMany.mockImplementation(async (args: any) => {
        matchesTrackedMessageCasMetadata(args, currentTracked.metadata);
        attempts += 1;
        if (attempts === 1) {
          currentTracked = {
            ...currentTracked,
            metadata: {
              ...currentTracked.metadata,
              checkedClanTags: ["SH"],
              autoRefreshCompletedAtIso: "2026-06-13T18:01:00.000Z",
            },
          };
          return { count: 0 };
        }
        if (!matchesTrackedMessageCasMetadata(args, currentTracked.metadata)) return { count: 0 };
        currentTracked = { ...currentTracked, metadata: args.data.metadata };
        return { count: 1 };
      });
      const message: any = {
        id: "mail-message-1",
        reactions: {
          cache: new Map([
            ["custom:111", {
              emoji: { id: "111", name: "alpha" }, count: 2, me: true,
            }],
          ]),
        },
        edit: vi.fn().mockResolvedValue(undefined),
      };

      await expect(
        trackedMessageService.refreshFwaMatchChecklistMessage(message, {
          kind: "add",
          reactorUserId: "user-rr",
          reaction: { emoji: { id: "111", name: "alpha" }, count: 2 },
        }, {
          automatic: true,
          autoRefreshClaimToken: "claim-a",
          rows,
          scopeKey: "scope-auto",
        }),
      ).resolves.toBe(true);

      expect(currentTracked.metadata.checkedClanTags).toEqual(["RR", "SH"]);
      expect(currentTracked.metadata.autoRefreshCompletedAtIso).toBe(
        "2026-06-13T18:01:00.000Z",
      );
      expect(message.edit.mock.calls.at(-1)?.[0]?.content).toContain("✅");
    });

    it("does not edit Discord with a confirmed Mail completion when persistence cannot be applied", async () => {
      const rows = [
        makeMailRow({
          clanTag: "#RR",
          compactCopyLine: "Alpha | [ ] | Mail not checked",
          badgeEmojiInline: "<:alpha:111>",
          badgeEmojiId: "111",
          badgeEmojiName: "alpha",
          contextKey: "ctx-rr",
        }),
      ];
      const tracked = makeMailTrackedChecklistRowWithRows(rows);
      prismaMock.trackedMessage.findUnique.mockResolvedValue(tracked);
      prismaMock.trackedMessage.updateMany.mockResolvedValue({ count: 0 });
      const message: any = {
        id: "mail-message-1",
        content: buildFwaMatchChecklistMessageContent({ rows, checkedClanTags: [] }),
        reactions: {
          cache: new Map([
            ["custom:111", {
              emoji: { id: "111", name: "alpha" }, count: 2, me: true,
            }],
          ]),
        },
        edit: vi.fn().mockResolvedValue(undefined),
      };

      await expect(
        trackedMessageService.refreshFwaMatchChecklistMessage(message, {
          kind: "add",
          reactorUserId: "user-rr",
          reaction: { emoji: { id: "111", name: "alpha" }, count: 2 },
        }),
      ).resolves.toBe(false);
      expect(message.edit).not.toHaveBeenCalled();
      expect(tracked.metadata.checkedClanTags).toEqual([]);
    });

    it("adds a newly introduced Mail badge on a listener refresh", async () => {
      const finalRows = [
        makeMailRow({
          clanTag: "#PYPY",
          compactCopyLine: "Alpha | [ ] | Mail not checked",
          badgeEmojiInline: "<:alpha:111>",
          badgeEmojiId: "111",
          badgeEmojiName: "alpha",
          contextKey: "ctx-alpha",
        }),
      ];
      prismaMock.trackedMessage.findUnique.mockResolvedValue(
        makeMailTrackedChecklistRowWithRows(finalRows),
      );
      const recordMailChecked = vi.spyOn(repWorkActivityService, "recordMailChecked");
      const { message, fetch, react, edit } = makeRefreshMessage({
        id: "mail-message-1",
        reactionEntries: [],
      });

      await expect(
        trackedMessageService.refreshFwaMatchChecklistMessage(message as any, {
          kind: "add",
          reactorUserId: "111111111111111111",
          reaction: {
            emoji: { id: "111", name: "alpha" },
            count: 1,
          },
        } as any),
      ).resolves.toBe(true);

      expect(fetch).toHaveBeenCalledTimes(1);
      expect(react).toHaveBeenCalledTimes(1);
      expect(react).toHaveBeenCalledWith("<:alpha:111>");
      expect(edit).toHaveBeenCalledTimes(1);
      expect(edit.mock.calls.at(-1)?.[0]?.content).toBe(
        buildFwaMatchChecklistMessageContent({
          rows: finalRows as any,
          checkedClanTags: ["#PYPY"],
        }),
      );
      expect(recordMailChecked).toHaveBeenCalledTimes(1);
      expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { messageId: "mail-message-1" },
          data: expect.objectContaining({
            metadata: expect.objectContaining({
              checkedClanTags: ["#PYPY"],
            }),
          }),
        }),
      );
    });

    it("repairs a missing Mail badge on a button refresh", async () => {
      const finalRows = [
        makeMailRow({
          clanTag: "#PYPY",
          compactCopyLine: "Alpha | [ ] | Mail not checked",
          badgeEmojiInline: "<:alpha:111>",
          badgeEmojiId: "111",
          badgeEmojiName: "alpha",
          contextKey: "ctx-alpha",
        }),
      ];
      prismaMock.trackedMessage.findUnique.mockResolvedValue(
        makeMailTrackedChecklistRowWithRows(finalRows),
      );
      const { message, fetch, react, edit } = makeRefreshMessage({
        id: "mail-message-1",
        reactionEntries: [],
      });

      await expect(
        trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
          rows: finalRows as any,
          scopeKey: "fwa_match_mail|guild=guild-1|clan=all|rows=ctx-alpha",
          expiresAt: new Date("2026-06-13T22:00:00.000Z"),
        }),
      ).resolves.toBe(true);

      expect(fetch).toHaveBeenCalledTimes(1);
      expect(react).toHaveBeenCalledTimes(1);
      expect(react).toHaveBeenCalledWith("<:alpha:111>");
      expect(edit).toHaveBeenCalledTimes(1);
      expect(edit.mock.calls.at(-1)?.[0]?.content).toBe(
        buildFwaMatchChecklistMessageContent({
          rows: finalRows as any,
          checkedClanTags: [],
        }),
      );
    });

    it("preserves a user-only Mail reaction while the bot adds its own reaction", async () => {
      const finalRows = [
        makeMailRow({
          clanTag: "#PYPY",
          compactCopyLine: "Alpha | [ ] | Mail not checked",
          badgeEmojiInline: "<:alpha:111>",
          badgeEmojiId: "111",
          badgeEmojiName: "alpha",
          contextKey: "ctx-alpha",
        }),
      ];
      prismaMock.trackedMessage.findUnique.mockResolvedValue(
        makeMailTrackedChecklistRowWithRows(finalRows),
      );
      const { message, fetch, react, reactionCache } = makeRefreshMessage({
        id: "mail-message-1",
        reactionEntries: [
          {
            emojiInline: "<:alpha:111>",
            count: 1,
            me: false,
          },
        ],
      });

      await expect(trackedMessageService.refreshFwaMatchChecklistMessage(message as any)).resolves.toBe(true);

      expect(fetch).not.toHaveBeenCalled();
      expect(react).toHaveBeenCalledTimes(1);
      expect(react).toHaveBeenCalledWith("<:alpha:111>");
      expect(reactionCache.get("custom:111")).toMatchObject({
        count: 2,
        me: true,
      });
    });

    it("fetches once from a partial nonempty cache and discovers the missing Mail target", async () => {
      const finalRows = [
        makeMailRow({
          clanTag: "#PYPY",
          compactCopyLine: "Alpha | [ ] | Mail not checked",
          badgeEmojiInline: "<:alpha:111>",
          badgeEmojiId: "111",
          badgeEmojiName: "alpha",
          contextKey: "ctx-alpha",
        }),
      ];
      prismaMock.trackedMessage.findUnique.mockResolvedValue(
        makeMailTrackedChecklistRowWithRows(finalRows),
      );
      const { message, fetch, react } = makeRefreshMessage({
        id: "mail-message-1",
        partial: true,
        reactionEntries: [
          {
            emojiInline: "<:bravo:222>",
            count: 1,
            me: true,
          },
        ],
      });
      fetch.mockResolvedValueOnce({
        id: "mail-message-1",
        reactions: {
          cache: new Map([
            [
              "custom:222",
              {
                emoji: { id: "222", name: "bravo" },
                count: 1,
                me: true,
              },
            ],
          ]),
        },
      });

      await expect(
        trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
          rows: finalRows as any,
          scopeKey: "fwa_match_mail|guild=guild-1|clan=all|rows=ctx-alpha",
          expiresAt: new Date("2026-06-13T22:00:00.000Z"),
        }),
      ).resolves.toBe(true);

      expect(fetch).toHaveBeenCalledTimes(1);
      expect(react).toHaveBeenCalledTimes(1);
      expect(react).toHaveBeenCalledWith("<:alpha:111>");
    });

    it("accepts an authoritative empty fetched Mail cache", async () => {
      const finalRows = [
        makeMailRow({
          clanTag: "#PYPY",
          compactCopyLine: "Alpha | [ ] | Mail not checked",
          badgeEmojiInline: "<:alpha:111>",
          badgeEmojiId: "111",
          badgeEmojiName: "alpha",
          contextKey: "ctx-alpha",
        }),
      ];
      prismaMock.trackedMessage.findUnique.mockResolvedValue(
        makeMailTrackedChecklistRowWithRows(finalRows),
      );
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const { message, fetch, react } = makeRefreshMessage({
        id: "mail-message-1",
        partial: true,
        reactionEntries: [],
      });
      fetch.mockResolvedValueOnce({
        id: "mail-message-1",
        reactions: {
          cache: new Map(),
        },
      });

      await expect(
        trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
          rows: finalRows as any,
          scopeKey: "fwa_match_mail|guild=guild-1|clan=all|rows=ctx-alpha",
          expiresAt: new Date("2026-06-13T22:00:00.000Z"),
        }),
      ).resolves.toBe(true);

      expect(fetch).toHaveBeenCalledTimes(1);
      expect(react).toHaveBeenCalledTimes(1);
      expect(react).toHaveBeenCalledWith("<:alpha:111>");
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it("persists a Mail checked tag and records Rep Work when fetch hydration fails during an add", async () => {
      const finalRows = [
        makeMailRow({
          clanTag: "#PYPY",
          compactCopyLine: "Alpha | [ ] | Mail not checked",
          badgeEmojiInline: "<:alpha:111>",
          badgeEmojiId: "111",
          badgeEmojiName: "alpha",
          contextKey: "ctx-alpha",
        }),
      ];
      prismaMock.trackedMessage.findUnique.mockResolvedValue(
        makeMailTrackedChecklistRowWithRows(finalRows),
      );
      const recordMailChecked = vi.spyOn(repWorkActivityService, "recordMailChecked");
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const { message, fetch, react, edit } = makeRefreshMessage({
        id: "mail-message-1",
        reactionEntries: [],
      });
      fetch.mockRejectedValueOnce(new Error("hydrate failed"));

      await expect(
        trackedMessageService.refreshFwaMatchChecklistMessage(message as any, {
          kind: "add",
          reactorUserId: "111111111111111111",
          reaction: {
            emoji: { id: "111", name: "alpha" },
            count: 1,
          },
        } as any),
      ).resolves.toBe(true);

      expect(fetch).toHaveBeenCalledTimes(1);
      expect(react).not.toHaveBeenCalled();
      expect(edit).toHaveBeenCalledTimes(1);
      expect(recordMailChecked).toHaveBeenCalledTimes(1);
      expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { messageId: "mail-message-1" },
          data: expect.objectContaining({
            metadata: expect.objectContaining({
              checkedClanTags: ["#PYPY"],
            }),
          }),
        }),
      );
      expect(errorSpy).toHaveBeenCalled();
    });

    it("keeps later Mail badge reactions moving when one reaction add fails", async () => {
      const finalRows = [
        makeMailRow({
          clanTag: "#PYPY",
          compactCopyLine: "Alpha | [ ] | Mail not checked",
          badgeEmojiInline: "<:alpha:111>",
          badgeEmojiId: "111",
          badgeEmojiName: "alpha",
          contextKey: "ctx-alpha",
        }),
        makeMailRow({
          clanTag: "#TWC",
          compactCopyLine: "Bravo | [ ] | Mail not checked",
          badgeEmojiInline: "<:bravo:222>",
          badgeEmojiId: "222",
          badgeEmojiName: "bravo",
          contextKey: "ctx-bravo",
        }),
      ];
      prismaMock.trackedMessage.findUnique.mockResolvedValue(
        makeMailTrackedChecklistRowWithRows(finalRows),
      );
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const { message, react, edit } = makeRefreshMessage({
        id: "mail-message-1",
        reactionEntries: [],
        reactFailures: ["<:alpha:111>"],
      });

      await expect(
        trackedMessageService.refreshFwaMatchChecklistMessage(message as any, null, {
          rows: finalRows as any,
          scopeKey: "fwa_match_mail|guild=guild-1|clan=all|rows=ctx-reconcile",
          expiresAt: new Date("2026-06-13T22:00:00.000Z"),
        }),
      ).resolves.toBe(true);

      expect(react).toHaveBeenCalledTimes(2);
      expect(react.mock.calls.map((call) => call[0])).toEqual([
        "<:alpha:111>",
        "<:bravo:222>",
      ]);
      expect(edit).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("failure=unknown_error"));
    });

    it("stays idempotent when all Mail bot reactions already exist", async () => {
      const finalRows = [
        makeMailRow({
          clanTag: "#PYPY",
          compactCopyLine: "Alpha | [ ] | Mail not checked",
          badgeEmojiInline: "<:alpha:111>",
          badgeEmojiId: "111",
          badgeEmojiName: "alpha",
          contextKey: "ctx-alpha",
        }),
        makeMailRow({
          clanTag: "#TWC",
          compactCopyLine: "Bravo | [ ] | Mail not checked",
          badgeEmojiInline: "<:bravo:222>",
          badgeEmojiId: "222",
          badgeEmojiName: "bravo",
          contextKey: "ctx-bravo",
        }),
      ];
      prismaMock.trackedMessage.findUnique.mockResolvedValue(
        makeMailTrackedChecklistRowWithRows(finalRows),
      );
      const { message, fetch, react, edit } = makeRefreshMessage({
        id: "mail-message-1",
        reactionEntries: [
          {
            emojiInline: "<:alpha:111>",
            count: 1,
            me: true,
          },
          {
            emojiInline: "<:bravo:222>",
            count: 1,
            me: true,
          },
        ],
      });

      await expect(trackedMessageService.refreshFwaMatchChecklistMessage(message as any)).resolves.toBe(true);
      await expect(trackedMessageService.refreshFwaMatchChecklistMessage(message as any)).resolves.toBe(true);

      expect(fetch).not.toHaveBeenCalled();
      expect(react).not.toHaveBeenCalled();
      expect(edit).toHaveBeenCalledTimes(2);
    });
  });

  it("does no reaction work when the final checklist rows have no eligible badges", async () => {
    prismaMock.trackedMessage.findUnique.mockResolvedValue({
      ...makeBasesTrackedChecklistRow(),
      metadata: {
        ...makeBasesTrackedChecklistRow().metadata,
        rows: [
          makeBasesRow({
            clanTag: "#PYPY",
            compactCopyLine: "Skip | 🔘 | Skipped this sync 😴",
            badgeEmojiInline: "<:alpha:111>",
            badgeEmojiId: "111",
            badgeEmojiName: "alpha",
            basesStatus: "skipped",
            warId: null,
            opponentTag: null,
            warStartTimeIso: null,
            contextKey: null,
          }),
        ],
      },
    } as any);

    const finalRows = [
      makeBasesRow({
        clanTag: "#PYPY",
        compactCopyLine: "Skip | 🔘 | Skipped this sync 😴",
        badgeEmojiInline: "<:alpha:111>",
        badgeEmojiId: "111",
        badgeEmojiName: "alpha",
        basesStatus: "skipped",
        warId: null,
        opponentTag: null,
        warStartTimeIso: null,
        contextKey: null,
      }),
    ];
    const stateServiceModule = await import("../src/services/FwaMatchChecklistStateService");
    vi.spyOn(stateServiceModule, "buildFwaMatchChecklistRenderStateForGuild").mockResolvedValue({
      rows: finalRows,
      scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-reconcile",
      expiresAt: new Date("2026-06-13T22:00:00.000Z"),
    } as any);

    const { message, fetch, react, edit } = makeRefreshMessage({
      id: "bases-message-1",
      reactionEntries: [],
    });

    await expect(trackedMessageService.refreshFwaMatchChecklistMessage(message as any)).resolves.toBe(true);

    expect(fetch).not.toHaveBeenCalled();
    expect(react).not.toHaveBeenCalled();
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit.mock.calls.at(-1)?.[0]?.content).toBe(
      buildFwaMatchBasesMessageContent({ rows: finalRows as any }),
    );
  });
});
