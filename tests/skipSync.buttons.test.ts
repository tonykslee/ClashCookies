import { beforeEach, describe, expect, it, vi } from "vitest";
import { EmbedBuilder } from "discord.js";

const prismaMock = vi.hoisted(() => ({
  currentWar: { update: vi.fn(), updateMany: vi.fn(), upsert: vi.fn() },
  clanWarHistory: { deleteMany: vi.fn() },
  trackedClan: { findFirst: vi.fn() },
}));
vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

const skipMock = vi.hoisted(() => ({
  resolveSkipSyncTarget: vi.fn(),
  recordSkipSync: vi.fn(),
  undoSkipSync: vi.fn(),
}));
vi.mock("../src/services/SkipSyncService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/services/SkipSyncService")>()),
  ...skipMock,
}));

import {
  buildFwaMatchCopyComponentsForTest,
  clearFwaMatchCopyPayloadsForTest,
  handleFwaMatchSkipSyncActionButton,
  handleFwaMatchSkipSyncConfirmButton,
  handleFwaMatchSkipSyncUndoButton,
  setFwaMatchCopyPayloadForTest,
} from "../src/commands/Fwa";
import {
  buildMatchSkipSyncActionCustomId,
  buildMatchSkipSyncConfirmCustomId,
  buildMatchSkipSyncUndoCustomId,
  parseMatchSkipSyncConfirmCustomId,
  parseMatchSkipSyncUndoCustomId,
} from "../src/commands/fwa/customIds";
import { CoCService } from "../src/services/CoCService";
import { encodeSkipSyncToken } from "../src/services/SkipSyncService";

const TAG = "R80L8VYG";
const target = { syncNumber: 598, syncTime: new Date("2026-12-04T14:00:00.000Z") };
const syncToken = encodeSkipSyncToken(target);
const base = { userId: "owner-1", key: "skip-key", tag: TAG };

const payload = (view: Record<string, unknown>) => ({
  userId: "owner-1",
  guildId: "guild-1",
  includePostButton: false,
  currentScope: "single" as const,
  currentTag: TAG,
  allianceView: { embed: new EmbedBuilder(), copyText: "" },
  allianceViewIsScoped: true,
  revisionDraftByTag: {},
  singleViews: { [TAG]: { embed: new EmbedBuilder(), copyText: "", ...view } },
});

function interaction(customId: string) {
  return {
    customId,
    user: { id: "owner-1" },
    guildId: "guild-1",
    message: { embeds: [] },
    client: {},
    deferred: false,
    replied: false,
    reply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    deferUpdate: vi.fn().mockResolvedValue(undefined),
    deleteReply: vi.fn().mockResolvedValue(undefined),
  } as any;
}

const text = (target: any) =>
  [...target.reply.mock.calls, ...target.followUp.mock.calls]
    .map(([message]: any) => message.content)
    .join(" | ");

describe("SKIP sync buttons", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("COC_API_TOKEN", "test-token");
    vi.spyOn(CoCService.prototype, "getCurrentWar").mockResolvedValue({
      state: "notInWar",
    } as any);
    clearFwaMatchCopyPayloadsForTest();
    setFwaMatchCopyPayloadForTest(
      "skip-key",
      payload({
        skipSyncAction: { tag: TAG },
        undoSkipSyncAction: { tag: TAG, syncToken },
      }) as any,
    );
    skipMock.resolveSkipSyncTarget.mockResolvedValue({ ok: true, target });
  });

  it("names the sync in the prompt and binds Confirm to it", async () => {
    const click = interaction(buildMatchSkipSyncActionCustomId(base));
    await handleFwaMatchSkipSyncActionButton(click);

    const [message] = click.reply.mock.calls[0];
    expect(message.content).toContain("Record SKIP for sync #598");
    const confirmId = message.components[0].toJSON().components[0].custom_id;
    expect(parseMatchSkipSyncConfirmCustomId(confirmId)).toEqual({ ...base, syncToken });
    expect(confirmId.length).toBeLessThanOrEqual(100);
  });

  it("shows why no sync can be skipped, without a Confirm button", async () => {
    skipMock.resolveSkipSyncTarget.mockResolvedValue({
      ok: false,
      reason: "sync_number_unavailable",
    });
    const click = interaction(buildMatchSkipSyncActionCustomId(base));
    await handleFwaMatchSkipSyncActionButton(click);

    expect(text(click)).toContain("no confirmed sync number");
    expect(click.reply.mock.calls[0][0].components).toBeUndefined();
  });

  it("binds the view's Undo button to the recorded sync", () => {
    const view = payload({ undoSkipSyncAction: { tag: TAG, syncToken } });
    const ids = buildFwaMatchCopyComponentsForTest(view as any, "owner-1", "skip-key", "embed")
      .flatMap((row: any) => row.toJSON().components)
      .map((button: any) => button.custom_id as string);

    expect(ids.map((id) => parseMatchSkipSyncUndoCustomId(id)).find(Boolean)).toEqual({
      ...base,
      syncToken,
    });
  });

  it.each([
    ["Confirm", handleFwaMatchSkipSyncConfirmButton, buildMatchSkipSyncConfirmCustomId],
    ["Undo", handleFwaMatchSkipSyncUndoButton, buildMatchSkipSyncUndoCustomId],
  ])("declines an old %s button that names no sync", async (_name, handler, build) => {
    const click = interaction(build(base));
    await handler(click);

    expect(text(click)).toContain("out of date");
    expect(skipMock.recordSkipSync).not.toHaveBeenCalled();
    expect(skipMock.undoSkipSync).not.toHaveBeenCalled();
  });

  it("passes the bound sync and a fresh live war to Confirm and reports a decline", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({ name: "Rocky Road" });
    skipMock.recordSkipSync.mockResolvedValue({ status: "declined", reason: "sync_changed" });
    const click = interaction(buildMatchSkipSyncConfirmCustomId({ ...base, syncToken }));

    await handleFwaMatchSkipSyncConfirmButton(click);

    expect(skipMock.recordSkipSync).toHaveBeenCalledWith({
      guildId: "guild-1",
      clanTag: TAG,
      clanName: "Rocky Road",
      syncToken,
      liveWar: { state: "notInWar" },
    });
    expect(text(click)).toContain("SKIP not recorded. A newer sync has started");
    expect(prismaMock.currentWar.upsert).not.toHaveBeenCalled();
    expect(prismaMock.currentWar.updateMany).not.toHaveBeenCalled();
  });

  it("sends a failed live lookup to Confirm as unverified", async () => {
    vi.spyOn(CoCService.prototype, "getCurrentWar").mockRejectedValue(new Error("503"));
    skipMock.recordSkipSync.mockResolvedValue({
      status: "declined",
      reason: "live_war_unverified",
    });
    const click = interaction(buildMatchSkipSyncConfirmCustomId({ ...base, syncToken }));

    await handleFwaMatchSkipSyncConfirmButton(click);

    expect(skipMock.recordSkipSync.mock.calls[0][0].liveWar).toBeNull();
    expect(text(click)).toContain("could not be checked");
  });

  it("undoes only through the bound service call", async () => {
    skipMock.undoSkipSync.mockResolvedValue({ status: "declined", reason: "sync_changed" });
    const click = interaction(buildMatchSkipSyncUndoCustomId({ ...base, syncToken }));

    await handleFwaMatchSkipSyncUndoButton(click);

    expect(skipMock.undoSkipSync).toHaveBeenCalledWith({
      guildId: "guild-1",
      clanTag: TAG,
      syncToken,
    });
    expect(text(click)).toContain("Undo not applied");
    expect(prismaMock.clanWarHistory.deleteMany).not.toHaveBeenCalled();
    expect(prismaMock.currentWar.updateMany).not.toHaveBeenCalled();
  });
});
