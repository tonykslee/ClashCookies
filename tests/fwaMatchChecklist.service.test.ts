import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const trackedMessageMock = vi.hoisted(() => ({
  createFwaMatchChecklistTrackedMessage: vi.fn().mockResolvedValue(undefined),
  refreshFwaMatchChecklistMessage: vi.fn().mockResolvedValue(true),
  getActiveByMessageId: vi.fn().mockResolvedValue({ status: "ACTIVE" }),
  replaceOlderFwaMatchChecklistMessages: vi.fn().mockResolvedValue(0),
  findCurrentFwaMatchChecklistAutoRefreshTargets: vi.fn().mockResolvedValue([]),
  findLatestActiveFwaBaseSwapTrackedMessageForClan: vi.fn().mockResolvedValue({ messageId: "swap-message" }),
}));
const prismaMock = vi.hoisted(() => ({ currentWar: { findUnique: vi.fn() } }));
const transactionMock = { currentWar: { findUnique: vi.fn() } };
const fwaChecklistRenderStateMock = vi.hoisted(() => ({
  buildFwaMatchChecklistRenderStateForGuild: vi.fn().mockResolvedValue({
    rows: [
      {
        clanTag: "#PYPY",
        compactCopyLine: "ðŸ“¬ | ðŸŸ¢ | RR vs `Bravo` (`#B1`)",
        badgeEmojiId: "111",
        badgeEmojiName: "rr",
        badgeEmojiInline: "<:rr:111>",
        contextKey: "ctx-rr",
      },
    ],
    scopeKey: "fwa_match_checklist|guild=guild-1|clan=all|rows=ctx-rr",
    checkedClanTags: ["#PYPY"],
    referenceId: "sync-message-1",
    syncNumber: null,
    emptyMessage: null,
  }),
}));

vi.mock("../src/services/TrackedMessageService", async () => {
  const actual = await vi.importActual<any>(
    "../src/services/TrackedMessageService",
  );
  return {
    ...actual,
    trackedMessageService: trackedMessageMock,
  };
});
vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

vi.mock("../src/services/CoCService", () => ({
  CoCService: vi.fn().mockImplementation(() => ({})),
}));

vi.mock("../src/services/FwaMatchChecklistStateService", () => ({
  buildFwaMatchChecklistRenderStateForGuild:
    fwaChecklistRenderStateMock.buildFwaMatchChecklistRenderStateForGuild,
}));

import {
  buildFwaMatchChecklistMessageContent,
  buildFwaMatchBasesMessageContent,
  buildFwaMatchChecklistRowsFromCopyView,
  handleFwaMatchChecklistRefreshButton,
  buildFwaBasesIncomingSections,
  handleFwaMatchChecklistNewPlayersButton,
  postFwaMatchChecklistMessage,
  publishFwaMatchChecklistMessageToChannel,
  refreshCurrentFwaMatchChecklistsAfterSavedMatch,
  refreshCurrentFwaBasesChecklistAfterBaseSwap,
} from "../src/services/FwaMatchChecklistService";

function buildRows() {
  return buildFwaMatchChecklistRowsFromCopyView({
    orderedTags: ["#PYPY", "#PYPL"],
    copyText:
      "ðŸ“¬ | ðŸŸ¢ | RR vs `Bravo` (`#B1`)\nðŸ“­ | ðŸ”´ | TWC vs `Delta` (`#D2`)",
    badgeByTag: new Map([
      ["#PYPY", "<:rr:111>"],
      ["#PYPL", "<:twc:222>"],
    ]),
  });
}

function buildMixedRows() {
  return buildFwaMatchChecklistRowsFromCopyView({
    orderedTags: ["#PYPY", "PYPL", "#MISS"],
    copyText:
      "ðŸ“¬ | ðŸŸ¢ | RR vs `Bravo` (`#B1`)\nðŸ“­ | ðŸ”´ | TWC vs `Delta` (`#D2`)\nðŸ“« | â | Missing badge (`#M9`)",
    badgeByTag: new Map([
      ["PYPY", "<:rr:111>"],
      ["#PYPL", "<:twc:222>"],
    ]),
  });
}

function buildBasesPublicationRows() {
  return [
    {
      clanTag: "#PYPY",
      compactCopyLine: "Alpha | ⚫ | ❌ Bases not checked",
      badgeEmojiId: "111",
      badgeEmojiName: "rr",
      badgeEmojiInline: "<:rr:111>",
      basesStatus: "not_checked",
      matchType: "BL",
      warId: 1001,
      opponentTag: "#OPP1",
      warStartTimeIso: "2026-05-13T18:00:00.000Z",
    },
    {
      clanTag: "#PYPL",
      compactCopyLine: "Beta | 🔘 | Skipped this sync 😴",
      badgeEmojiId: "222",
      badgeEmojiName: "twc",
      badgeEmojiInline: "<:twc:222>",
      basesStatus: "skipped",
      matchType: "UNKNOWN",
      warId: null,
      opponentTag: null,
      warStartTimeIso: null,
    },
  ] as const;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

function buildRefreshInteraction(messageId: string, guildId = "guild-1") {
  return {
    customId: "fwa-match-checklist-refresh",
    guildId,
    deferUpdate: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
    client: {} as any,
    message: {
      id: messageId,
      edit: vi.fn().mockResolvedValue(undefined),
      reactions: { cache: { values: () => [][Symbol.iterator]() } },
    },
  } as any;
}

async function flushManualRefreshMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}


describe("FWA match checklist service", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    // A skipped refresh must not leave a queued mock response for another test.
    vi.clearAllMocks();
    for (const mock of Object.values(trackedMessageMock)) mock.mockReset();
    fwaChecklistRenderStateMock.buildFwaMatchChecklistRenderStateForGuild.mockReset();
    prismaMock.currentWar.findUnique.mockReset();
    transactionMock.currentWar.findUnique.mockReset();
    trackedMessageMock.createFwaMatchChecklistTrackedMessage.mockResolvedValue(
      undefined,
    );
    trackedMessageMock.refreshFwaMatchChecklistMessage.mockResolvedValue(true);
    trackedMessageMock.getActiveByMessageId.mockResolvedValue({ status: "ACTIVE" });
    trackedMessageMock.replaceOlderFwaMatchChecklistMessages.mockResolvedValue(0);
    trackedMessageMock.findCurrentFwaMatchChecklistAutoRefreshTargets.mockResolvedValue([]);
    trackedMessageMock.findLatestActiveFwaBaseSwapTrackedMessageForClan.mockResolvedValue({ messageId: "swap-message" });
    fwaChecklistRenderStateMock.buildFwaMatchChecklistRenderStateForGuild.mockResolvedValue({
      rows: [{ clanTag: "#PYPY", compactCopyLine: "📬 | 🟢 | Clan", badgeEmojiId: "111", badgeEmojiName: "rr", badgeEmojiInline: "<:rr:111>", contextKey: "ctx-rr" }],
      scopeKey: "scope", checkedClanTags: [], referenceId: "sync-message-1", expiresAt: null, emptyMessage: null,
    });
    const currentWar = {
      warId: 1001398,
      startTime: new Date("2026-12-16T23:00:00.000Z"),
      opponentTag: "#2LYG2P28U",
      state: "inWar",
      matchType: "FWA",
      outcome: "LOSE",
      inferredMatchType: false,
    };
    prismaMock.currentWar.findUnique.mockResolvedValue(currentWar);
    transactionMock.currentWar.findUnique.mockResolvedValue(currentWar);
  });

  it("refreshes the existing exact-sync Bases row with the canonical base-swap link, idempotently", async () => {
    const warStartTime = new Date("2026-12-16T23:00:00.000Z");
    const metadata = {
      kind: "bases_checklist", createdByUserId: "u", createdAtIso: warStartTime.toISOString(), rows: [{
        clanTag: "#PYPY", compactCopyLine: "☐ | clan", badgeEmojiId: "1", badgeEmojiName: "rr", badgeEmojiInline: "<:rr:1>",
        warId: 1001398, warStartTimeIso: warStartTime.toISOString(), opponentTag: "#2LYG2P28U", basesStatus: "not_checked",
      }],
    };
    trackedMessageMock.findCurrentFwaMatchChecklistAutoRefreshTargets.mockResolvedValue([{
      guildId: "guild-1", channelId: "checklist-channel", messageId: "checklist-message", referenceId: "sync-1",
      syncIdentity: "sync-1", expiresAt: new Date(Date.now() + 60_000), status: "ACTIVE", metadata,
    }]);
    const message = { id: "checklist-message", reactions: { cache: { size: 1, values: () => [][Symbol.iterator]() } }, edit: vi.fn() };
    const client = { channels: { fetch: vi.fn().mockResolvedValue({ messages: { fetch: vi.fn().mockResolvedValue(message) } }) } } as any;
    const input = {
      client, guildId: "guild-1", clanTag: "#PYPY", syncMessageId: "sync-1", warId: 1001398, warStartTime,
      opponentTag: "#2LYG2P28U", baseSwapChannelId: "swap-channel", baseSwapMessageId: "swap-message",
    };
    expect(await refreshCurrentFwaBasesChecklistAfterBaseSwap(input)).toBe(true);
    expect(await refreshCurrentFwaBasesChecklistAfterBaseSwap(input)).toBe(true);
    expect(trackedMessageMock.refreshFwaMatchChecklistMessage).toHaveBeenCalledTimes(2);
    const latestRows = [{ ...metadata.rows[0], basesStatus: "all_good", compactCopyLine: "✅ | clan" }];
    const options = trackedMessageMock.refreshFwaMatchChecklistMessage.mock.calls[0][2];
    expect(await options.validateUpdate(transactionMock)).toBe(true);
    transactionMock.currentWar.findUnique.mockResolvedValueOnce(null);
    expect(await options.validateUpdate(transactionMock)).toBe(false);
    expect(trackedMessageMock.findLatestActiveFwaBaseSwapTrackedMessageForClan).toHaveBeenCalledOnce();
    const updatedRows = await options.updateRows(latestRows);
    expect(updatedRows[0]).toMatchObject({
      baseSwapJumpUrl: "https://discord.com/channels/guild-1/swap-channel/swap-message",
      basesStatus: "all_good",
      compactCopyLine: "✅ | clan",
    });
    expect(buildFwaMatchBasesMessageContent({ rows: updatedRows }))
      .toContain("[Base swap](https://discord.com/channels/guild-1/swap-channel/swap-message)");
  });

  it("rejects a delayed base-swap callback after a newer post is persisted", async () => {
    const warStartTime = new Date("2026-12-16T23:00:00.000Z");
    const metadata = {
      kind: "bases_checklist", createdByUserId: "u", createdAtIso: warStartTime.toISOString(), rows: [{
        clanTag: "#PYPY", compactCopyLine: "☐ | clan", badgeEmojiId: "1", badgeEmojiName: "rr", badgeEmojiInline: "<:rr:1>",
        warId: 1001398, warStartTimeIso: warStartTime.toISOString(), opponentTag: "#2LYG2P28U", basesStatus: "not_checked",
      }],
    };
    trackedMessageMock.findCurrentFwaMatchChecklistAutoRefreshTargets.mockResolvedValue([{
      guildId: "guild-1", channelId: "checklist-channel", messageId: "checklist-message", referenceId: "sync-1",
      syncIdentity: "sync-1", expiresAt: new Date(Date.now() + 60_000), status: "ACTIVE", metadata,
    }]);
    trackedMessageMock.findLatestActiveFwaBaseSwapTrackedMessageForClan.mockResolvedValue({ messageId: "newer-swap-message" });
    trackedMessageMock.refreshFwaMatchChecklistMessage.mockImplementationOnce(async (_message, _change, options) =>
      Boolean(await options.validateUpdate(transactionMock)));
    const message = { id: "checklist-message", reactions: { cache: { size: 1, values: () => [][Symbol.iterator]() } }, edit: vi.fn() };
    const client = { channels: { fetch: vi.fn().mockResolvedValue({ messages: { fetch: vi.fn().mockResolvedValue(message) } }) } } as any;

    expect(await refreshCurrentFwaBasesChecklistAfterBaseSwap({
      client, guildId: "guild-1", clanTag: "#PYPY", syncMessageId: "sync-1", warId: 1001398,
      warStartTime, opponentTag: "#2LYG2P28U", baseSwapChannelId: "swap-channel", baseSwapMessageId: "older-swap-message",
    })).toBe(false);
    expect(trackedMessageMock.findLatestActiveFwaBaseSwapTrackedMessageForClan).toHaveBeenCalledWith(expect.objectContaining({
      guildId: "guild-1", clanTag: "PYPY", database: transactionMock, syncMessageId: "sync-1", clanKind: "FWA",
    }));
  });

  it("rejects a delayed callback after the current war identity changes", async () => {
    const warStartTime = new Date("2026-12-16T23:00:00.000Z");
    const currentWar = { warId: 1001398, startTime: warStartTime, opponentTag: "#2LYG2P28U", state: "inWar", matchType: "FWA" };
    prismaMock.currentWar.findUnique.mockResolvedValueOnce(currentWar);
    transactionMock.currentWar.findUnique.mockResolvedValueOnce({
      ...currentWar,
      warId: 1001399,
    });
    trackedMessageMock.findCurrentFwaMatchChecklistAutoRefreshTargets.mockResolvedValue([{
      guildId: "guild-1", channelId: "checklist-channel", messageId: "checklist-message", referenceId: "sync-1",
      syncIdentity: "sync-1", expiresAt: new Date(Date.now() + 60_000), status: "ACTIVE", metadata: {
        kind: "bases_checklist", createdByUserId: "u", createdAtIso: warStartTime.toISOString(), rows: [{
          clanTag: "#PYPY", compactCopyLine: "☐ | clan", badgeEmojiId: "1", badgeEmojiName: "rr", badgeEmojiInline: "<:rr:1>",
          warId: 1001398, warStartTimeIso: warStartTime.toISOString(), opponentTag: "#2LYG2P28U", basesStatus: "not_checked",
        }],
      },
    }]);
    trackedMessageMock.refreshFwaMatchChecklistMessage.mockImplementationOnce(async (_message, _change, options) =>
      Boolean(await options.validateUpdate(transactionMock)));
    const message = { id: "checklist-message", reactions: { cache: { size: 1 } }, edit: vi.fn() };
    const client = { channels: { fetch: vi.fn().mockResolvedValue({ messages: { fetch: vi.fn().mockResolvedValue(message) } }) } } as any;

    expect(await refreshCurrentFwaBasesChecklistAfterBaseSwap({
      client, guildId: "guild-1", clanTag: "#PYPY", syncMessageId: "sync-1", warId: 1001398,
      warStartTime, opponentTag: "#2LYG2P28U", baseSwapChannelId: "swap-channel", baseSwapMessageId: "swap-message",
    })).toBe(false);
    expect(transactionMock.currentWar.findUnique).toHaveBeenCalledTimes(1);
    expect(transactionMock.currentWar.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { clanTag_guildId: { guildId: "guild-1", clanTag: "#PYPY" } },
    }));
    expect(prismaMock.currentWar.findUnique).not.toHaveBeenCalled();
    expect(trackedMessageMock.findLatestActiveFwaBaseSwapTrackedMessageForClan).not.toHaveBeenCalled();
  });

  it("skips missing or other-guild checklist targets without fetching Discord messages", async () => {
    const warStartTime = new Date("2026-12-16T23:00:00.000Z");
    const fetch = vi.fn();
    const input = {
      client: { channels: { fetch } } as any, guildId: "guild-1", clanTag: "#PYPY", syncMessageId: "sync-1", warId: 1001398, warStartTime,
      opponentTag: "#2LYG2P28U", baseSwapChannelId: "swap-channel", baseSwapMessageId: "swap-message",
    };
    expect(await refreshCurrentFwaBasesChecklistAfterBaseSwap(input)).toBe(false);
    expect(trackedMessageMock.findCurrentFwaMatchChecklistAutoRefreshTargets).toHaveBeenCalledWith(
      expect.any(Number), { guildId: "guild-1" },
    );
    trackedMessageMock.findCurrentFwaMatchChecklistAutoRefreshTargets.mockResolvedValueOnce([{ guildId: "other-guild" }]);
    expect(await refreshCurrentFwaBasesChecklistAfterBaseSwap(input)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    expect(trackedMessageMock.refreshFwaMatchChecklistMessage).not.toHaveBeenCalled();
  });

  it("skips an existing current-sync checklist whose clan row belongs to a stale war", async () => {
    const warStartTime = new Date("2026-12-16T23:00:00.000Z");
    prismaMock.currentWar.findUnique.mockResolvedValue({ warId: 1001398, startTime: warStartTime, opponentTag: "#2LYG2P28U", state: "inWar", matchType: "FWA" });
    trackedMessageMock.findCurrentFwaMatchChecklistAutoRefreshTargets.mockResolvedValue([{
      guildId: "guild-1", channelId: "checklist-channel", messageId: "checklist-message", referenceId: "sync-1",
      syncIdentity: "sync-1", expiresAt: new Date(Date.now() + 60_000), status: "ACTIVE", metadata: {
        kind: "bases_checklist", createdByUserId: "u", createdAtIso: warStartTime.toISOString(), rows: [{
          clanTag: "#PYPY", compactCopyLine: "clan", badgeEmojiId: "1", badgeEmojiName: "rr", badgeEmojiInline: "<:rr:1>",
          warId: 1001397, warStartTimeIso: warStartTime.toISOString(), opponentTag: "#2LYG2P28U",
        }],
      },
    }]);
    const message = { id: "checklist-message", reactions: { cache: { size: 0 } }, edit: vi.fn() };
    const staleRows = [{
      clanTag: "#PYPY", compactCopyLine: "clan", badgeEmojiId: "1", badgeEmojiName: "rr", badgeEmojiInline: "<:rr:1>",
      warId: 1001397, warStartTimeIso: warStartTime.toISOString(), opponentTag: "#2LYG2P28U",
    }];
    trackedMessageMock.refreshFwaMatchChecklistMessage.mockImplementationOnce(async (_message, _change, options) =>
      options.updateRows(staleRows) !== null);
    const result = await refreshCurrentFwaBasesChecklistAfterBaseSwap({
      client: { channels: { fetch: vi.fn().mockResolvedValue({ messages: { fetch: vi.fn().mockResolvedValue(message) } }) } } as any,
      guildId: "guild-1", clanTag: "#PYPY", syncMessageId: "sync-1", warId: 1001398,
      warStartTime, opponentTag: "#2LYG2P28U", baseSwapChannelId: "swap-channel", baseSwapMessageId: "swap-message",
    });
    expect(result).toBe(false);
    expect(trackedMessageMock.refreshFwaMatchChecklistMessage).toHaveBeenCalledWith(message, null, expect.objectContaining({
      expectedReferenceId: "sync-1",
      updateRows: expect.any(Function),
    }));
  });

  it("refreshes only the exact active current-sync Mail and Bases posts after a saved match", async () => {
    const expiry = new Date(Date.now() + 60_000);
    const targets = ["mail", "bases"].map((view, index) => ({
      guildId: "guild-1", channelId: `channel-${index}`, messageId: `${view}-message`,
      referenceId: "sync-604", syncIdentity: "sync-604", status: "ACTIVE", expiresAt: expiry,
      metadata: { kind: view === "mail" ? "mail_checklist" : "bases_checklist", createdByUserId: "u", createdAtIso: "2026-12-16T22:00:00.000Z", rows: [{ clanTag: "#LQQ99UV8", compactCopyLine: "📬 | 🔘 | ☐ | Clan", badgeEmojiInline: "", matchType: "UNKNOWN", outcome: "UNKNOWN", warId: 1001398, opponentTag: "#2LYG2P28U", warStartTimeIso: "2026-12-16T23:00:00.000Z" }] },
    }));
    trackedMessageMock.findCurrentFwaMatchChecklistAutoRefreshTargets.mockResolvedValue([
      ...targets,
      { ...targets[0], messageId: "old-sync", referenceId: "sync-old", syncIdentity: "sync-604" },
      { ...targets[1], guildId: "other-guild", messageId: "other-guild-post" },
      { ...targets[1], messageId: "expired", expiresAt: new Date(Date.now() - 1) },
    ]);
    const fetch = vi.fn(async (messageId: string) => ({
      id: messageId, reactions: { cache: { values: () => [][Symbol.iterator]() } }, edit: vi.fn(),
    }));
    const client = { channels: { fetch: vi.fn(async (channelId: string) => ({ messages: { fetch } })) } } as any;
    fwaChecklistRenderStateMock.buildFwaMatchChecklistRenderStateForGuild.mockImplementation(async ({ viewType }: any) => ({
      viewType, scopeKey: "scope", referenceId: "sync-604", expiresAt: expiry,
      rows: [{ clanTag: "#LQQ99UV8", compactCopyLine: "📬 | 🔴 | Clan", badgeEmojiId: null,
        badgeEmojiName: null, badgeEmojiInline: "", matchType: "FWA", outcome: "LOSE",
        warId: 1001398, opponentTag: "#2LYG2P28U", warStartTimeIso: "2026-12-16T23:00:00.000Z" }],
    }));
    const result = await refreshCurrentFwaMatchChecklistsAfterSavedMatch(client, {
      guildId: "guild-1", clanTag: "#LQQ99UV8", warId: 1001398,
      warStartTime: new Date("2026-12-16T23:00:00.000Z"), opponentTag: "#2LYG2P28U",
      matchType: "FWA", outcome: "LOSE", inferredMatchType: false,
    });
    expect(result).toEqual({ updated: 2, failed: 0, skipped: 0 });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.map(([id]) => id).sort()).toEqual(["bases-message", "mail-message"]);
    expect(trackedMessageMock.findCurrentFwaMatchChecklistAutoRefreshTargets)
      .toHaveBeenNthCalledWith(1, expect.any(Number), { guildId: "guild-1" });
    expect(trackedMessageMock.findCurrentFwaMatchChecklistAutoRefreshTargets)
      .toHaveBeenNthCalledWith(2, expect.any(Number), { guildId: "guild-1", syncReference: "sync-604" });
    expect(trackedMessageMock.refreshFwaMatchChecklistMessage).toHaveBeenCalledTimes(2);
    for (const [, , options] of trackedMessageMock.refreshFwaMatchChecklistMessage.mock.calls) {
      expect(options.rows[0]).toMatchObject({ matchType: "FWA", outcome: "LOSE" });
      expect(options.rows[0].compactCopyLine).toContain("🔴");
    }
    expect(trackedMessageMock.createFwaMatchChecklistTrackedMessage).not.toHaveBeenCalled();
  });

  it("keeps a saved match independent when one checklist edit fails", async () => {
    const expiry = new Date(Date.now() + 60_000);
    trackedMessageMock.findCurrentFwaMatchChecklistAutoRefreshTargets.mockResolvedValue(["mail", "bases"].map((view) => ({
      guildId: "guild-1", channelId: "channel", messageId: `${view}-message`, referenceId: "sync-604",
      syncIdentity: "sync-604", status: "ACTIVE", expiresAt: expiry,
      metadata: { kind: view === "mail" ? "mail_checklist" : "bases_checklist", createdByUserId: "u", createdAtIso: "2026-12-16T22:00:00.000Z", rows: [{ clanTag: "#LQQ99UV8", compactCopyLine: "📬 | 🔘 | ☐ | Clan", badgeEmojiInline: "", matchType: "UNKNOWN", outcome: "UNKNOWN", warId: 1001398, opponentTag: "#2LYG2P28U", warStartTimeIso: "2026-12-16T23:00:00.000Z" }] },
    })));
    const client = { channels: { fetch: vi.fn(async () => ({ messages: { fetch: vi.fn(async (id: string) => ({ id })) } })) } } as any;
    trackedMessageMock.refreshFwaMatchChecklistMessage.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    fwaChecklistRenderStateMock.buildFwaMatchChecklistRenderStateForGuild.mockImplementation(async ({ viewType }: any) => ({
      viewType, scopeKey: "scope", referenceId: "sync-604", expiresAt: expiry,
      rows: [{ clanTag: "#LQQ99UV8", matchType: "FWA", outcome: "LOSE", warId: 1001398,
        opponentTag: "#2LYG2P28U", warStartTimeIso: "2026-12-16T23:00:00.000Z" }],
    }));
    const result = await refreshCurrentFwaMatchChecklistsAfterSavedMatch(client, {
      guildId: "guild-1", clanTag: "#LQQ99UV8", warId: 1001398,
      warStartTime: new Date("2026-12-16T23:00:00.000Z"), opponentTag: "#2LYG2P28U",
      matchType: "FWA", outcome: "LOSE", inferredMatchType: false,
    });
    expect(result).toEqual({ updated: 1, failed: 1, skipped: 0 });
    expect(prismaMock.currentWar.findUnique).toHaveBeenCalled();
  });

  it("builds checklist content with the mail checklist header and body", () => {
    const content = buildFwaMatchChecklistMessageContent({
      rows: buildRows(),
      checkedClanTags: ["#PYPY"],
    });

    expect(content).toContain("# Clan Mail Checklist");
    expect(content).toContain(
      "React with your clan's badge to indicate that the in-game mails have been sent.",
    );
    expect(content).toContain("RR vs `Bravo` (`#B1`)");
    expect(content).toContain("TWC vs `Delta` (`#D2`)");
  });

  it("builds bases content with issue details", () => {
    const content = buildFwaMatchBasesMessageContent({
      rows: [
        {
          clanTag: "#PYPY",
          compactCopyLine: "Alpha | ⚫ | ⚠️ Bases checked - issues found",
          badgeEmojiId: null,
          badgeEmojiName: null,
          badgeEmojiInline: "",
        },
        {
          clanTag: "#PYPL",
          compactCopyLine: "Beta | 🔘 | ❌ Bases not checked",
          badgeEmojiId: null,
          badgeEmojiName: null,
          badgeEmojiInline: "",
        },
      ],
    });

    expect(content).toContain("# Clan Bases Checklist");
    expect(content).toContain("Alpha | ⚫ | ⚠️ Bases checked - issues found");
    expect(content).toContain("Beta | 🔘 | ❌ Bases not checked");
    expect(content).not.toContain("War bases:");
    expect(content).not.toContain("Base errors:");
    expect(content.split("\n").filter((line) => line.length === 0)).toHaveLength(1);
  });

  it("normalizes mixed badge tag formats and leaves missing badges empty", () => {
    const rows = buildMixedRows();

    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      clanTag: "#PYPY",
      badgeEmojiInline: "<:rr:111>",
    });
    expect(rows[1]).toMatchObject({
      clanTag: "#PYPL",
      badgeEmojiInline: "<:twc:222>",
    });
    expect(rows[2]).toMatchObject({
      clanTag: "MISS",
      badgeEmojiInline: "",
    });
  });


  it("publishes a public checklist with reactions and tracked-message persistence", async () => {
    const react = vi.fn().mockResolvedValue(undefined);
    const pin = vi.fn().mockResolvedValue(undefined);
    const editReply = vi.fn().mockResolvedValue(undefined);
    const fetchReply = vi.fn().mockResolvedValue({ id: "message-1", react, pin });
    const expiresAt = new Date("2026-05-13T00:30:00.000Z");
    const interaction = {
      guildId: "guild-1",
      channelId: "channel-1",
      user: { id: "user-1" },
      editReply,
      fetchReply,
    } as any;

    await postFwaMatchChecklistMessage({
      interaction,
      isPublic: true,
      rows: buildRows(),
      clanTag: null,
      scopeKey: "scope-key",
      checkedClanTags: ["#PYPY"],
      expiresAt,
    });

    const payload = editReply.mock.calls[0]?.[0] as any;
    expect(String(payload?.content ?? "")).toContain("# Clan Mail Checklist");
    const refreshButton = payload?.components?.[0]?.toJSON?.().components?.[0];
    expect(refreshButton?.label).toBe("Refresh");
    expect(fetchReply).toHaveBeenCalledTimes(1);
    expect(
      trackedMessageMock.createFwaMatchChecklistTrackedMessage,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: "message-1",
        clanTag: null,
        expiresAt,
        metadata: expect.objectContaining({
          kind: "mail_checklist",
          scopeKey: "scope-key",
          checkedClanTags: ["#PYPY"],
          createdByUserId: "user-1",
          createdAtIso: expect.any(String),
          rows: expect.any(Array),
        }),
      }),
    );
    expect(react).toHaveBeenCalledWith("<:rr:111>");
    expect(react).toHaveBeenCalledWith("<:twc:222>");
    expect(pin).not.toHaveBeenCalled();
  });

  it("shows a known sync number in Mail content and omits an unknown one", () => {
    const known = buildFwaMatchChecklistMessageContent({
      rows: buildRows(),
      checkedClanTags: [],
      syncNumber: 604,
    });
    const unknown = buildFwaMatchChecklistMessageContent({
      rows: buildRows(),
      checkedClanTags: [],
      syncNumber: null,
    });
    expect(known).toContain("Sync #604");
    expect(unknown).not.toMatch(/Sync #/);
  });

  it("reacts to each configured badge row even when badge keys use mixed tag formats", async () => {
    const react = vi.fn().mockResolvedValue(undefined);
    const pin = vi.fn().mockResolvedValue(undefined);
    const editReply = vi.fn().mockResolvedValue(undefined);
    const fetchReply = vi.fn().mockResolvedValue({ id: "message-1", react, pin });
    const interaction = {
      guildId: "guild-1",
      channelId: "channel-1",
      user: { id: "user-1" },
      editReply,
      fetchReply,
    } as any;

    await postFwaMatchChecklistMessage({
      interaction,
      isPublic: true,
      rows: buildMixedRows(),
      clanTag: null,
      scopeKey: "scope-key",
      checkedClanTags: ["#PYPY"],
    });

    expect(react).toHaveBeenCalledWith("<:rr:111>");
    expect(react).toHaveBeenCalledWith("<:twc:222>");
    expect(react).toHaveBeenCalledTimes(2);
    expect(pin).not.toHaveBeenCalled();
    expect(
      trackedMessageMock.replaceOlderFwaMatchChecklistMessages,
    ).not.toHaveBeenCalled();
  });


  it("renders a private checklist snapshot without reactions or tracked-message writes", async () => {
    const react = vi.fn().mockResolvedValue(undefined);
    const editReply = vi.fn().mockResolvedValue(undefined);
    const fetchReply = vi.fn().mockResolvedValue({ id: "message-1", react });
    const interaction = {
      guildId: "guild-1",
      channelId: "channel-1",
      user: { id: "user-1" },
      editReply,
      fetchReply,
    } as any;

    await postFwaMatchChecklistMessage({
      interaction,
      isPublic: false,
      rows: buildRows(),
      clanTag: null,
      scopeKey: "scope-key",
      checkedClanTags: ["#PYPY"],
    });

    expect(editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("# Clan Mail Checklist"),
      }),
    );
    expect(editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining(
          `${buildRows()[0].compactCopyLine.split(" | ").slice(0, 2).join(" | ")} | ✅ | RR vs \`Bravo\` (\`#B1\`)`,
        ),
      }),
    );
    expect(fetchReply).not.toHaveBeenCalled();
    expect(
      trackedMessageMock.createFwaMatchChecklistTrackedMessage,
    ).not.toHaveBeenCalled();
    expect(react).not.toHaveBeenCalled();
  });

  it("refreshes a public checklist message in place without clearing reactions", async () => {
    const react = vi.fn().mockResolvedValue(undefined);
    const deferUpdate = vi.fn().mockResolvedValue(undefined);
    const followUp = vi.fn().mockResolvedValue(undefined);
    const edit = vi.fn().mockResolvedValue(undefined);
    const interaction = {
      customId: "fwa-match-checklist-refresh",
      guildId: "guild-1",
      deferUpdate,
      followUp,
      client: {} as any,
      message: {
        id: "message-1",
        reactions: {
          cache: {
            values: () =>
              [
                {
                  emoji: { id: "111", name: "rr" },
                  count: 2,
                },
                {
                  emoji: { id: "222", name: "twc" },
                  count: 1,
                },
              ][Symbol.iterator](),
          },
        },
        edit,
        react,
      },
    } as any;

    fwaChecklistRenderStateMock.buildFwaMatchChecklistRenderStateForGuild.mockResolvedValueOnce(
      {
        rows: [
          {
            clanTag: "#PYPY",
            compactCopyLine: "ðŸ“¬ | ðŸŸ¢ | RR vs `Charlie` (`#C3`)",
            badgeEmojiId: "111",
            badgeEmojiName: "rr",
            badgeEmojiInline: "<:rr:111>",
            contextKey: "ctx-rr",
          },
        ],
        scopeKey: "fwa_match_checklist|guild=guild-1|clan=all|rows=ctx-rr",
        checkedClanTags: ["#PYPY"],
        referenceId: "sync-message-1",
        expiresAt: new Date("2026-05-13T22:00:00.000Z"),
        emptyMessage: null,
      },
    );
    trackedMessageMock.refreshFwaMatchChecklistMessage.mockResolvedValueOnce(true);
    trackedMessageMock.getActiveByMessageId.mockResolvedValueOnce({
      status: "ACTIVE",
    });

    await handleFwaMatchChecklistRefreshButton(interaction);

    expect(deferUpdate).toHaveBeenCalledTimes(1);
    expect(edit).not.toHaveBeenCalled();
    expect(
      fwaChecklistRenderStateMock.buildFwaMatchChecklistRenderStateForGuild,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        cocService: expect.any(Object),
        guildId: "guild-1",
        client: expect.any(Object),
        warLookupCache: expect.any(Map),
      }),
    );
    expect(trackedMessageMock.refreshFwaMatchChecklistMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: "message-1" }),
      null,
      expect.objectContaining({
        rows: [
          expect.objectContaining({
            compactCopyLine: expect.stringContaining("Charlie"),
          }),
        ],
        scopeKey: "fwa_match_checklist|guild=guild-1|clan=all|rows=ctx-rr",
        expiresAt: new Date("2026-05-13T22:00:00.000Z"),
      }),
    );
    expect(react).not.toHaveBeenCalled();
    expect(followUp).not.toHaveBeenCalled();
  });

  it("anchors manual Mail refresh to the tracked checklist sync and persists exact rows", async () => {
    const deferUpdate = vi.fn().mockResolvedValue(undefined);
    const followUp = vi.fn().mockResolvedValue(undefined);
    const edit = vi.fn().mockResolvedValue(undefined);
    const trackedRow = {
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
      warStartTimeIso: "2026-05-13T18:00:00.000Z",
    };
    const interaction = {
      customId: "fwa-match-checklist-refresh",
      guildId: "guild-1",
      deferUpdate,
      followUp,
      client: {} as any,
      message: {
        id: "message-1",
        reactions: { cache: { values: () => [][Symbol.iterator]() } },
        edit,
      },
    } as any;
    trackedMessageMock.getActiveByMessageId.mockResolvedValueOnce({
      status: "ACTIVE",
      referenceId: "old-sync",
      metadata: {
        kind: "mail_checklist",
        createdByUserId: "user-1",
        createdAtIso: "2026-05-13T18:01:00.000Z",
        referenceId: "old-sync",
        scopeKey: "old-scope",
        rows: [trackedRow],
      },
    } as any);
    const refreshedRows = [{ ...trackedRow }];
    fwaChecklistRenderStateMock.buildFwaMatchChecklistRenderStateForGuild.mockResolvedValueOnce({
      viewType: "Mail",
      rows: refreshedRows,
      scopeKey: "old-scope",
      expiresAt: new Date("2026-05-13T22:00:00.000Z"),
      emptyMessage: null,
    });
    let persistedRows: unknown;
    trackedMessageMock.refreshFwaMatchChecklistMessage.mockImplementationOnce(
      async (_message, _actor, options) => {
        persistedRows = options.rows;
        return true;
      },
    );

    await handleFwaMatchChecklistRefreshButton(interaction);

    expect(
      fwaChecklistRenderStateMock.buildFwaMatchChecklistRenderStateForGuild,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        viewType: "Mail",
        syncMessageId: "old-sync",
        previousSyncIdentity: "old-sync",
        previousRows: [
          expect.objectContaining({
            clanTag: "#PYPY",
            contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
            warId: "1001",
            opponentTag: "#OPP1",
            warStartTimeIso: "2026-05-13T18:00:00.000Z",
          }),
        ],
      }),
    );
    expect(persistedRows).toEqual(refreshedRows);
    expect((persistedRows as any[])[0]).toMatchObject({
      compactCopyLine: "📭 | 🟢 | A vs `Opponent` (`#OPP1`) ⚠️",
      contextKey: "clan=#PYPY|war=1001|opponent=OPP1",
      warId: 1001,
      opponentTag: "#OPP1",
    });
  });

  it("refreshes an unknown mail row into a confirmed row on a later refresh", async () => {
    const react = vi.fn().mockResolvedValue(undefined);
    const deferUpdate = vi.fn().mockResolvedValue(undefined);
    const followUp = vi.fn().mockResolvedValue(undefined);
    const edit = vi.fn().mockResolvedValue(undefined);
    const interaction = {
      customId: "fwa-match-checklist-refresh",
      guildId: "guild-1",
      deferUpdate,
      followUp,
      client: {} as any,
      message: {
        id: "message-1",
        reactions: {
          cache: {
            values: () => [][Symbol.iterator](),
          },
        },
        edit,
        react,
      },
    } as any;

    fwaChecklistRenderStateMock.buildFwaMatchChecklistRenderStateForGuild
      .mockResolvedValueOnce({
        rows: [
          {
            clanTag: "#PYPY",
            compactCopyLine: "📭 | 🔘 | ☐ | A vs `-`",
            badgeEmojiId: "111",
            badgeEmojiName: "rr",
            badgeEmojiInline: "<:rr:111>",
            contextKey: "ctx-rr-unknown",
          },
        ],
        scopeKey: "fwa_match_checklist|guild=guild-1|clan=all|rows=ctx-rr-unknown",
        checkedClanTags: [],
        referenceId: "sync-message-1",
        expiresAt: new Date("2026-05-13T22:00:00.000Z"),
        emptyMessage: null,
      })
      .mockResolvedValueOnce({
        rows: [
          {
            clanTag: "#PYPY",
            compactCopyLine: "📬 | 🔘 | ☐ | A vs `Opponent` (`#PYPL`)",
            badgeEmojiId: "111",
            badgeEmojiName: "rr",
            badgeEmojiInline: "<:rr:111>",
            contextKey: "ctx-rr-confirmed",
          },
        ],
        scopeKey: "fwa_match_checklist|guild=guild-1|clan=all|rows=ctx-rr-confirmed",
        checkedClanTags: [],
        referenceId: "sync-message-1",
        expiresAt: new Date("2026-05-13T22:00:00.000Z"),
        emptyMessage: null,
      });
    trackedMessageMock.refreshFwaMatchChecklistMessage.mockResolvedValue(true);
    trackedMessageMock.getActiveByMessageId.mockResolvedValue({
      status: "ACTIVE",
    });

    await handleFwaMatchChecklistRefreshButton(interaction);
    await handleFwaMatchChecklistRefreshButton(interaction);

    expect(trackedMessageMock.refreshFwaMatchChecklistMessage).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ id: "message-1" }),
      null,
      expect.objectContaining({
        rows: [
          expect.objectContaining({
            compactCopyLine: "📭 | 🔘 | ☐ | A vs `-`",
          }),
        ],
      }),
    );
    expect(trackedMessageMock.refreshFwaMatchChecklistMessage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ id: "message-1" }),
      null,
      expect.objectContaining({
        rows: [
          expect.objectContaining({
            compactCopyLine: "📬 | 🔘 | ☐ | A vs `Opponent` (`#PYPL`)",
          }),
        ],
      }),
    );
  });

  it("refreshes a public bases checklist message in place with the bases render path", async () => {
    const deferUpdate = vi.fn().mockResolvedValue(undefined);
    const followUp = vi.fn().mockResolvedValue(undefined);
    const edit = vi.fn().mockResolvedValue(undefined);
    const interaction = {
      customId: "fwa-match-checklist-refresh",
      guildId: "guild-1",
      deferUpdate,
      followUp,
      client: {} as any,
      message: {
        id: "message-1",
        edit,
        reactions: {
          cache: {
            values: () => [].values(),
          },
        },
      },
    } as any;

    trackedMessageMock.getActiveByMessageId.mockResolvedValueOnce({
      status: "ACTIVE",
      referenceId: "sync-message-1",
      metadata: {
        kind: "bases_checklist",
      },
    } as any);
    fwaChecklistRenderStateMock.buildFwaMatchChecklistRenderStateForGuild.mockResolvedValueOnce({
      viewType: "Bases",
      rows: [
        {
          clanTag: "#PYPY",
          compactCopyLine: "Alpha | ⚫ | ❌ Bases not checked",
          badgeEmojiId: "111",
          badgeEmojiName: "rr",
          badgeEmojiInline: "<:rr:111>",
          warId: 1001,
          opponentTag: "#OPP1",
          warStartTimeIso: "2026-05-13T18:00:00.000Z",
          detailLines: null,
        },
      ],
      scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-rr",
      checkedClanTags: [],
      referenceId: "sync-message-1",
      expiresAt: new Date("2026-05-13T22:00:00.000Z"),
      emptyMessage: null,
    });
    trackedMessageMock.refreshFwaMatchChecklistMessage.mockResolvedValueOnce(true);

    await handleFwaMatchChecklistRefreshButton(interaction);

    expect(deferUpdate).toHaveBeenCalledTimes(1);
    expect(
      fwaChecklistRenderStateMock.buildFwaMatchChecklistRenderStateForGuild,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        viewType: "Bases",
        syncMessageId: "sync-message-1",
      }),
    );
    expect(
      trackedMessageMock.refreshFwaMatchChecklistMessage,
    ).toHaveBeenCalledWith(
      expect.objectContaining({ id: "message-1" }),
      null,
      expect.objectContaining({
        rows: [
          expect.objectContaining({
            compactCopyLine: expect.stringContaining("Bases not checked"),
          }),
        ],
        scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-rr",
        expiresAt: new Date("2026-05-13T22:00:00.000Z"),
      }),
    );
    expect(edit).not.toHaveBeenCalled();
    expect(followUp).not.toHaveBeenCalled();
  });

  it("refreshes a referenceId-null Bases checklist with the current-war unscoped state", async () => {
    const deferUpdate = vi.fn().mockResolvedValue(undefined);
    const followUp = vi.fn().mockResolvedValue(undefined);
    const edit = vi.fn().mockResolvedValue(undefined);
    const interaction = {
      customId: "fwa-match-checklist-refresh",
      guildId: "guild-1",
      deferUpdate,
      followUp,
      client: {} as any,
      message: {
        id: "manual-bases-message",
        edit,
        reactions: { cache: { values: () => [][Symbol.iterator]() } },
      },
    } as any;

    trackedMessageMock.getActiveByMessageId.mockResolvedValueOnce({
      status: "ACTIVE",
      referenceId: null,
      metadata: { kind: "bases_checklist" },
    } as any);
    fwaChecklistRenderStateMock.buildFwaMatchChecklistRenderStateForGuild.mockResolvedValueOnce({
      viewType: "Bases",
      rows: [{
        clanTag: "#PYPY",
        compactCopyLine: "Alpha | ⚫ | ⚠️ Bases checked - issues found",
        basesStatus: "issues",
        badgeEmojiId: "111",
        badgeEmojiName: "rr",
        badgeEmojiInline: "<:rr:111>",
        warId: 1001,
        opponentTag: "#OPP1",
        warStartTimeIso: "2026-05-13T18:00:00.000Z",
      }],
      scopeKey: "fwa_match_bases|guild=guild-1|clan=all|rows=ctx-rr",
      checkedClanTags: [],
      referenceId: null,
      expiresAt: new Date("2026-05-13T22:00:00.000Z"),
      emptyMessage: null,
    });
    trackedMessageMock.refreshFwaMatchChecklistMessage.mockResolvedValueOnce(true);

    await handleFwaMatchChecklistRefreshButton(interaction);

    expect(fwaChecklistRenderStateMock.buildFwaMatchChecklistRenderStateForGuild).toHaveBeenCalledWith(
      expect.objectContaining({ viewType: "Bases", syncMessageId: null }),
    );
    expect(trackedMessageMock.refreshFwaMatchChecklistMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: "manual-bases-message" }),
      null,
      expect.objectContaining({
        rows: [expect.objectContaining({ basesStatus: "issues" })],
      }),
    );
  });

  it("returns a clear failure response when a checklist refresh can no longer be applied", async () => {
    const deferUpdate = vi.fn().mockResolvedValue(undefined);
    const followUp = vi.fn().mockResolvedValue(undefined);
    const edit = vi.fn().mockResolvedValue(undefined);
    const interaction = {
      customId: "fwa-match-checklist-refresh",
      guildId: "guild-1",
      deferUpdate,
      followUp,
      message: {
        id: "message-1",
        edit,
        reactions: {
          cache: {
            values: () => [].values(),
          },
        },
      },
    } as any;

    trackedMessageMock.refreshFwaMatchChecklistMessage.mockResolvedValueOnce(false);
    trackedMessageMock.getActiveByMessageId
      .mockResolvedValueOnce({ status: "ACTIVE" })
      .mockResolvedValueOnce({ status: "EXPIRED" });

    await handleFwaMatchChecklistRefreshButton(interaction);

    expect(deferUpdate).toHaveBeenCalledTimes(1);
    expect(edit.mock.calls.at(-1)?.[0]?.components?.[0]?.toJSON?.().components?.[0]?.label).toBe(
      "Expired",
    );
    expect(followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        ephemeral: true,
        content: "This checklist post can no longer be refreshed.",
      }),
    );
  });

  it("reports a transient refresh error without changing the public button", async () => {
    const deferUpdate = vi.fn().mockResolvedValue(undefined);
    const followUp = vi.fn().mockResolvedValue(undefined);
    const edit = vi.fn().mockResolvedValue(undefined);
    const interaction = {
      customId: "fwa-match-checklist-refresh",
      guildId: "guild-1",
      deferUpdate,
      followUp,
      client: {} as any,
      message: {
        id: "message-1",
        edit,
        reactions: {
          cache: {
            values: () => [].values(),
          },
        },
      },
    } as any;

    fwaChecklistRenderStateMock.buildFwaMatchChecklistRenderStateForGuild.mockRejectedValueOnce(
      new Error("temporary render failure"),
    );
    trackedMessageMock.getActiveByMessageId.mockResolvedValueOnce({
      status: "ACTIVE",
    });

    await handleFwaMatchChecklistRefreshButton(interaction);

    expect(deferUpdate).toHaveBeenCalledTimes(1);
    expect(edit).not.toHaveBeenCalled();
    expect(followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        ephemeral: true,
        content: "This checklist post could not be refreshed. Please try again.",
      }),
    );
  });

  it("does not report expiration when an active refresh fails after Discord was edited", async () => {
    const deferUpdate = vi.fn().mockResolvedValue(undefined);
    const followUp = vi.fn().mockResolvedValue(undefined);
    const edit = vi.fn().mockResolvedValue(undefined);
    const interaction = {
      customId: "fwa-match-checklist-refresh",
      guildId: "guild-1",
      deferUpdate,
      followUp,
      client: {} as any,
      message: {
        id: "message-1",
        edit,
        reactions: { cache: { values: () => [].values() } },
      },
    } as any;

    trackedMessageMock.refreshFwaMatchChecklistMessage.mockResolvedValueOnce(false);
    trackedMessageMock.getActiveByMessageId
      .mockResolvedValueOnce({ status: "ACTIVE" })
      .mockResolvedValueOnce({ status: "ACTIVE" });

    await handleFwaMatchChecklistRefreshButton(interaction);

    expect(edit).not.toHaveBeenCalled();
    expect(followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        ephemeral: true,
        content: "This checklist post could not be refreshed. Please try again.",
      }),
    );
  });

  it("times out preparation without refreshing or allowing late state to write", async () => {
    vi.useFakeTimers();
    const interaction = buildRefreshInteraction("prepare-timeout-message");
    const state = deferred<unknown>();
    trackedMessageMock.getActiveByMessageId.mockResolvedValueOnce({ status: "ACTIVE" });
    fwaChecklistRenderStateMock.buildFwaMatchChecklistRenderStateForGuild.mockReturnValueOnce(
      state.promise,
    );

    const refresh = handleFwaMatchChecklistRefreshButton(interaction);
    await flushManualRefreshMicrotasks();
    await vi.advanceTimersByTimeAsync(30_000);
    await refresh;

    expect(trackedMessageMock.refreshFwaMatchChecklistMessage).not.toHaveBeenCalled();
    expect(interaction.message.edit).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        ephemeral: true,
        content: "Checklist refresh preparation timed out. Please try again.",
      }),
    );

    state.resolve({});
    await flushManualRefreshMicrotasks();
    expect(trackedMessageMock.refreshFwaMatchChecklistMessage).not.toHaveBeenCalled();
    expect(interaction.message.edit).not.toHaveBeenCalled();
  });

  it("blocks a duplicate refresh for the same message while the first build is pending", async () => {
    const firstInteraction = buildRefreshInteraction("duplicate-message");
    const secondInteraction = buildRefreshInteraction("duplicate-message");
    const state = deferred<unknown>();
    trackedMessageMock.getActiveByMessageId.mockResolvedValue({ status: "ACTIVE" });
    fwaChecklistRenderStateMock.buildFwaMatchChecklistRenderStateForGuild.mockReturnValueOnce(
      state.promise,
    );

    const firstRefresh = handleFwaMatchChecklistRefreshButton(firstInteraction);
    await flushManualRefreshMicrotasks();
    await handleFwaMatchChecklistRefreshButton(secondInteraction);

    expect(
      fwaChecklistRenderStateMock.buildFwaMatchChecklistRenderStateForGuild,
    ).toHaveBeenCalledTimes(1);
    expect(trackedMessageMock.refreshFwaMatchChecklistMessage).not.toHaveBeenCalled();
    expect(secondInteraction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        ephemeral: true,
        content: "This checklist is already refreshing. Please wait for it to finish.",
      }),
    );

    state.resolve({});
    await firstRefresh;
    expect(trackedMessageMock.refreshFwaMatchChecklistMessage).toHaveBeenCalledTimes(1);
  });

  it("allows independent checklist messages to refresh concurrently", async () => {
    const firstInteraction = buildRefreshInteraction("independent-message-1");
    const secondInteraction = buildRefreshInteraction("independent-message-2");
    const firstState = deferred<unknown>();
    const secondState = deferred<unknown>();
    trackedMessageMock.getActiveByMessageId.mockResolvedValue({ status: "ACTIVE" });
    fwaChecklistRenderStateMock.buildFwaMatchChecklistRenderStateForGuild
      .mockReturnValueOnce(firstState.promise)
      .mockReturnValueOnce(secondState.promise);

    const firstRefresh = handleFwaMatchChecklistRefreshButton(firstInteraction);
    const secondRefresh = handleFwaMatchChecklistRefreshButton(secondInteraction);
    await vi.waitFor(() => {
      expect(
        fwaChecklistRenderStateMock.buildFwaMatchChecklistRenderStateForGuild,
      ).toHaveBeenCalledTimes(2);
    });

    firstState.resolve({});
    secondState.resolve({});
    await Promise.all([firstRefresh, secondRefresh]);
    expect(trackedMessageMock.refreshFwaMatchChecklistMessage).toHaveBeenCalledTimes(2);
  });

  it("keeps a timed-out write guarded until the original write settles", async () => {
    vi.useFakeTimers();
    const firstInteraction = buildRefreshInteraction("apply-timeout-message");
    const secondInteraction = buildRefreshInteraction("apply-timeout-message");
    const write = deferred<boolean>();
    trackedMessageMock.refreshFwaMatchChecklistMessage
      .mockReturnValueOnce(write.promise)
      .mockResolvedValueOnce(true);

    const firstRefresh = handleFwaMatchChecklistRefreshButton(firstInteraction);
    await flushManualRefreshMicrotasks();
    await vi.advanceTimersByTimeAsync(30_000);
    await firstRefresh;
    expect(firstInteraction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        ephemeral: true,
        content: "Checklist refresh is still processing. Please wait before trying again.",
      }),
    );

    await handleFwaMatchChecklistRefreshButton(secondInteraction);
    expect(secondInteraction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        ephemeral: true,
        content: "This checklist is already refreshing. Please wait for it to finish.",
      }),
    );
    expect(trackedMessageMock.refreshFwaMatchChecklistMessage).toHaveBeenCalledTimes(1);

    write.resolve(true);
    await flushManualRefreshMicrotasks();
    await handleFwaMatchChecklistRefreshButton(secondInteraction);
    expect(trackedMessageMock.refreshFwaMatchChecklistMessage).toHaveBeenCalledTimes(2);
  });

  it("reports a rejected write and releases the guard for a later retry", async () => {
    const firstInteraction = buildRefreshInteraction("rejected-write-message");
    const secondInteraction = buildRefreshInteraction("rejected-write-message");
    trackedMessageMock.refreshFwaMatchChecklistMessage
      .mockRejectedValueOnce(new Error("write failed"))
      .mockResolvedValueOnce(true);

    await handleFwaMatchChecklistRefreshButton(firstInteraction);
    expect(firstInteraction.message.edit).not.toHaveBeenCalled();
    expect(firstInteraction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        ephemeral: true,
        content: "This checklist post could not be refreshed. Please try again.",
      }),
    );

    await handleFwaMatchChecklistRefreshButton(secondInteraction);
    expect(trackedMessageMock.refreshFwaMatchChecklistMessage).toHaveBeenCalledTimes(2);
  });

  it("treats an initial tracked-message lookup rejection as temporary", async () => {
    const interaction = buildRefreshInteraction("lookup-rejection-message");
    trackedMessageMock.getActiveByMessageId.mockRejectedValueOnce(new Error("db unavailable"));

    await handleFwaMatchChecklistRefreshButton(interaction);

    expect(interaction.message.edit).not.toHaveBeenCalled();
    expect(trackedMessageMock.refreshFwaMatchChecklistMessage).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        ephemeral: true,
        content: "This checklist post could not be refreshed. Please try again.",
      }),
    );
  });

  it("does not pin a public checklist or report pin permissions", async () => {
    const react = vi.fn().mockResolvedValue(undefined);
    const pin = vi.fn().mockRejectedValue({ code: 50013 });
    const followUp = vi.fn().mockResolvedValue(undefined);
    const editReply = vi.fn().mockResolvedValue(undefined);
    const fetchReply = vi.fn().mockResolvedValue({ id: "message-1", react, pin });
    const interaction = {
      guildId: "guild-1",
      channelId: "channel-1",
      user: { id: "user-1" },
      editReply,
      fetchReply,
      followUp,
    } as any;

    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await postFwaMatchChecklistMessage({
      interaction,
      isPublic: true,
      rows: buildRows(),
      clanTag: null,
      scopeKey: "scope-key",
      checkedClanTags: ["#PYPY"],
    });

    expect(pin).not.toHaveBeenCalled();
    expect(followUp).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("publishes a public bases checklist with reactions and tracked-message persistence", async () => {
    const react = vi.fn().mockResolvedValue(undefined);
    const pin = vi.fn().mockResolvedValue(undefined);
    const interaction = {
      guildId: "guild-1",
      channelId: "channel-1",
      user: { id: "user-1" },
      editReply: vi.fn().mockResolvedValue(undefined),
      fetchReply: vi.fn().mockResolvedValue({
        id: "message-1",
        react,
        pin,
      }),
      followUp: vi.fn().mockResolvedValue(undefined),
    } as any;

    await postFwaMatchChecklistMessage({
      interaction,
      isPublic: true,
      viewType: "Bases",
      rows: [
        {
          clanTag: "#PYPY",
          compactCopyLine: "Alpha | ⚫ | ❌ Bases not checked",
          badgeEmojiId: "111",
          badgeEmojiName: "rr",
          badgeEmojiInline: "<:rr:111>",
          warId: 1001,
          opponentTag: "#OPP1",
          warStartTimeIso: "2026-05-13T18:00:00.000Z",
        },
      ],
      clanTag: null,
      scopeKey: "scope-key",
      checkedClanTags: [],
    });

    expect(trackedMessageMock.createFwaMatchChecklistTrackedMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          kind: "bases_checklist",
          rows: expect.arrayContaining([
            expect.objectContaining({
              badgeEmojiInline: "<:rr:111>",
              warId: 1001,
              opponentTag: "#OPP1",
              warStartTimeIso: "2026-05-13T18:00:00.000Z",
            }),
          ]),
        }),
      }),
    );
    expect(react).toHaveBeenCalledWith("<:rr:111>");
    expect(pin).not.toHaveBeenCalled();
    expect(
      trackedMessageMock.replaceOlderFwaMatchChecklistMessages,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: "message-1",
        resolveMessageForCleanup: expect.any(Function),
      }),
    );
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("# Clan Bases Checklist"),
        components: expect.any(Array),
      }),
    );
    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    expect(payload.components?.[0]?.toJSON?.().components?.[0]?.label).toBe("Refresh");
  });

  it("does not add a clan badge reaction for a skipped bases row", async () => {
    const react = vi.fn().mockResolvedValue(undefined);
    const pin = vi.fn().mockResolvedValue(undefined);
    const interaction = {
      guildId: "guild-1",
      channelId: "channel-1",
      user: { id: "user-1" },
      editReply: vi.fn().mockResolvedValue(undefined),
      fetchReply: vi.fn().mockResolvedValue({
        id: "message-1",
        react,
        pin,
      }),
      followUp: vi.fn().mockResolvedValue(undefined),
    } as any;

    await postFwaMatchChecklistMessage({
      interaction,
      isPublic: true,
      viewType: "Bases",
      rows: [
        {
          clanTag: "#PYPY",
          compactCopyLine: "Alpha | ⚫ | Skipped this sync 😴",
          badgeEmojiId: "111",
          badgeEmojiName: "rr",
          badgeEmojiInline: "<:rr:111>",
          basesStatus: "skipped",
          matchType: "UNKNOWN",
          warId: null,
          opponentTag: null,
          warStartTimeIso: null,
        },
      ],
      clanTag: null,
      scopeKey: "scope-key",
      checkedClanTags: [],
    });

    expect(react).not.toHaveBeenCalled();
    expect(pin).not.toHaveBeenCalled();
    expect(trackedMessageMock.createFwaMatchChecklistTrackedMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          kind: "bases_checklist",
          rows: expect.arrayContaining([
            expect.objectContaining({
              basesStatus: "skipped",
              matchType: "UNKNOWN",
              badgeEmojiInline: "<:rr:111>",
            }),
          ]),
        }),
      }),
    );
  });

  it("reacts only to active bases rows while preserving skipped badge metadata", async () => {
    const react = vi.fn().mockResolvedValue(undefined);
    const pin = vi.fn().mockResolvedValue(undefined);
    const interaction = {
      guildId: "guild-1",
      channelId: "channel-1",
      user: { id: "user-1" },
      editReply: vi.fn().mockResolvedValue(undefined),
      fetchReply: vi.fn().mockResolvedValue({
        id: "message-1",
        react,
        pin,
      }),
      followUp: vi.fn().mockResolvedValue(undefined),
    } as any;

    await postFwaMatchChecklistMessage({
      interaction,
      isPublic: true,
      viewType: "Bases",
      rows: buildBasesPublicationRows() as any,
      clanTag: null,
      scopeKey: "scope-key",
      checkedClanTags: [],
    });

    expect(react).toHaveBeenCalledTimes(1);
    expect(react).toHaveBeenCalledWith("<:rr:111>");
    expect(react).not.toHaveBeenCalledWith("<:twc:222>");
    expect(trackedMessageMock.createFwaMatchChecklistTrackedMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          rows: expect.arrayContaining([
            expect.objectContaining({
              clanTag: "#PYPL",
              basesStatus: "skipped",
              matchType: "UNKNOWN",
              badgeEmojiInline: "<:twc:222>",
            }),
          ]),
        }),
      }),
    );
    expect(pin).not.toHaveBeenCalled();
  });

  it("publishes a mail checklist directly to a channel with reactions and tracked kind without pinning", async () => {
    const react = vi.fn().mockResolvedValue(undefined);
    const pin = vi.fn().mockResolvedValue(undefined);
    const send = vi.fn().mockResolvedValue({
      id: "mail-message-1",
      react,
      pin,
    });

    const publishResult = await publishFwaMatchChecklistMessageToChannel({
      viewType: "Mail",
      channel: { send },
      guildId: "guild-1",
      channelId: "checklist-channel",
      rows: buildRows(),
      clanTag: null,
      scopeKey: "scope-key",
      checkedClanTags: ["#PYPY"],
      createdByUserId: "system",
      referenceId: "sync-message-1",
      syncNumber: 604,
      expiresAt: new Date("2026-05-13T00:30:00.000Z"),
    });

    expect(publishResult).toEqual({
      messageId: "mail-message-1",
      sent: true,
      finalized: true,
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("# Clan Mail Checklist\nSync #604"),
        embeds: [],
        components: expect.any(Array),
      }),
    );
    expect(trackedMessageMock.createFwaMatchChecklistTrackedMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        guildId: "guild-1",
        channelId: "checklist-channel",
        messageId: "mail-message-1",
        referenceId: "sync-message-1",
        metadata: expect.objectContaining({
          kind: "mail_checklist",
          syncNumber: 604,
          checkedClanTags: ["#PYPY"],
        }),
      }),
    );
    expect(react).toHaveBeenCalledWith("<:rr:111>");
    expect(react).toHaveBeenCalledWith("<:twc:222>");
    expect(pin).not.toHaveBeenCalled();
  });

  it("publishes a bases checklist directly to a channel with reactions and tracked kind without pinning", async () => {
    const react = vi.fn().mockResolvedValue(undefined);
    const pin = vi.fn().mockResolvedValue(undefined);
    const send = vi.fn().mockResolvedValue({
      id: "bases-message-1",
      react,
      pin,
    });
    const rows = [
      {
        clanTag: "#PYPY",
        compactCopyLine: "Alpha | ⚫ | ❌ Bases not checked",
        badgeEmojiId: "111",
        badgeEmojiName: "rr",
        badgeEmojiInline: "<:rr:111>",
        warId: 1001,
        opponentTag: "#OPP1",
        warStartTimeIso: "2026-05-13T18:00:00.000Z",
      },
    ];

    const publishResult = await publishFwaMatchChecklistMessageToChannel({
      viewType: "Bases",
      channel: { send },
      guildId: "guild-1",
      channelId: "checklist-channel",
      rows,
      clanTag: null,
      scopeKey: "bases-scope-key",
      checkedClanTags: [],
      createdByUserId: "system",
      referenceId: "sync-message-1",
      expiresAt: new Date("2026-05-13T00:30:00.000Z"),
    });

    expect(publishResult).toEqual({
      messageId: "bases-message-1",
      sent: true,
      finalized: true,
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("# Clan Bases Checklist"),
        embeds: [],
        components: expect.any(Array),
      }),
    );
    expect(trackedMessageMock.createFwaMatchChecklistTrackedMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        guildId: "guild-1",
        channelId: "checklist-channel",
        messageId: "bases-message-1",
        referenceId: "sync-message-1",
        metadata: expect.objectContaining({
          kind: "bases_checklist",
          rows: expect.arrayContaining([
            expect.objectContaining({
              badgeEmojiInline: "<:rr:111>",
              warId: 1001,
            }),
          ]),
        }),
      }),
    );
    expect(react).toHaveBeenCalledWith("<:rr:111>");
    expect(pin).not.toHaveBeenCalled();
  });

  describe("Bases incoming-player reachability", () => {
    const incomingRows = (count: number) => [
      {
        clanTag: "#PYPY",
        compactCopyLine: `RR | x | ❌ Bases not checked · Check ${count} new players (see New players)`,
        badgeEmojiId: "1",
        badgeEmojiName: "rr",
        badgeEmojiInline: "<:rr:1>",
        contextKey: "ctx",
        detailLines: Array.from({ length: count }, (_, i) => `#${i + 1} Player${i} (#T${i})`),
      },
    ] as any;

    it("private Bases previews deliver every incoming player through ephemeral follow-ups (no button exists)", async () => {
      const editReply = vi.fn().mockResolvedValue(undefined);
      const followUp = vi.fn().mockResolvedValue(undefined);
      const rows = incomingRows(150);
      await postFwaMatchChecklistMessage({
        interaction: { guildId: "guild-1", channelId: "channel-1", user: { id: "u" }, editReply, followUp, fetchReply: vi.fn() } as any,
        isPublic: false,
        viewType: "Bases",
        rows,
        clanTag: null,
        scopeKey: "s",
        checkedClanTags: [],
      });
      expect(editReply.mock.calls[0][0].components).toEqual([]);
      const delivered = followUp.mock.calls.map(([payload]) => payload.content as string).join("\n");
      expect(followUp.mock.calls.every(([payload]) => payload.ephemeral === true && payload.content.length <= 2000)).toBe(true);
      for (let i = 0; i < 150; i += 1) expect(delivered).toContain(`Player${i} (#T${i})`);
    });

    it("the New players button is limited to the exact active Bases tracked message", async () => {
      trackedMessageMock.getActiveByMessageId.mockResolvedValueOnce({
        status: "ACTIVE",
        guildId: "guild-1",
        referenceId: null,
        metadata: { kind: "mail_checklist", viewType: "Mail", rows: [] },
      });
      const editReply = vi.fn().mockResolvedValue(undefined);
      await handleFwaMatchChecklistNewPlayersButton({
        customId: "fwa-match-checklist-new-players",
        guildId: "guild-1",
        message: { id: "m1" },
        client: {},
        deferReply: vi.fn().mockResolvedValue(undefined),
        editReply,
        followUp: vi.fn(),
      } as any);
      expect(editReply).toHaveBeenCalledWith({ content: "This button only applies to the Bases checklist." });
    });

    it("groups full detail lines per clan without dropping any", () => {
      const sections = buildFwaBasesIncomingSections(incomingRows(30));
      expect(sections).toHaveLength(1);
      expect(sections[0].lines).toHaveLength(30);
    });
  });
});
