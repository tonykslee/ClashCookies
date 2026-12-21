import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmbedBuilder } from "discord.js";
import {
  buildFwaMailConfirmCustomId,
  buildFwaMailConfirmNoPingCustomId,
  buildFwaMailOutcomeSelectionCustomId,
  buildFwaMatchSendMailCustomId,
  buildMatchSyncActionCustomId,
  buildMatchTypeActionCustomId,
  buildOutcomeActionCustomId,
  parseOutcomeActionCustomId,
} from "../src/commands/fwa/customIds";
import {
  handleFwaMailConfirmButton,
  handleFwaMailConfirmNoPingButton,
  handleFwaMailOutcomeSelectionButton,
  handleFwaMatchSendMailButton,
  handleFwaOutcomeActionButton,
  handleFwaMatchSyncActionButton,
  handleFwaMatchTypeActionButton,
  buildDraftFromOutcomeToggleForTest,
  buildFwaMatchCopyComponentsForTest,
  buildFwaMailSendClaimKeyForTest,
  buildFwaMatchTypeConfirmationUpsertInputForTest,
  clearFwaMailPreviewPayloadsForTest,
  clearFwaMatchCopyPayloadsForTest,
  setFwaMatchCopyPayloadForTest,
  resolveFwaOutcomeActionTargetForTest,
  setFwaMailConfirmRuntimeFactoryForTest,
  setFwaMailPreviewPayloadForTest,
} from "../src/commands/Fwa";
import { prisma } from "../src/prisma";
import { CoCService } from "../src/services/CoCService";
import { CommandPermissionService } from "../src/services/CommandPermissionService";
import { WarEventLogService } from "../src/services/WarEventLogService";
import { trackedMessageService } from "../src/services/TrackedMessageService";
import {
  encodeCurrentWarToken,
  toCurrentWarIdentity,
} from "../src/services/ActiveWarIdentityReconciliationService";

const prismaMock = vi.hoisted(() => ({
  currentWar: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    createMany: vi.fn(),
    upsert: vi.fn(),
  },
  trackedClan: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
  },
  trackedClanGuildConfig: { findUnique: vi.fn(), upsert: vi.fn() },
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

const pointsSyncMock = vi.hoisted(() => ({
  getCurrentSyncForClan: vi.fn(),
  markConfirmedByClanMail: vi.fn(),
  markNeedsValidation: vi.fn(),
  clearNeedsValidation: vi.fn(),
}));

vi.mock("../src/services/PointsSyncService", () => ({
  PointsSyncService: vi.fn().mockImplementation(() => pointsSyncMock),
}));

vi.mock("../src/services/FwaSourceOfTruthService", () => ({
  getSourceOfTruthSync: vi.fn().mockResolvedValue(0),
}));

const lifecycleMock = vi.hoisted(() => ({
  acquireSendClaim: vi.fn(),
  finalizeSendClaim: vi.fn(),
  releaseSendClaim: vi.fn(),
  getLifecycleForWar: vi.fn(),
}));

vi.mock("../src/services/WarMailLifecycleService", () => ({
  WarMailLifecycleService: vi
    .fn()
    .mockImplementation(() => lifecycleMock),
}));

const repWorkActivityMock = vi.hoisted(() => ({
  recordMailSent: vi.fn(),
}));

vi.mock("../src/services/RepWorkActivityService", () => ({
  repWorkActivityService: repWorkActivityMock,
}));

function buildRenderedMail(overrides?: Partial<{
  mailChannelId: string | null;
  clanRoleId: string | null;
  warId: number | null;
  opponentTag: string | null;
  warStartMs: number | null;
  freezeRefresh: boolean;
  matchType: "FWA" | "BL" | "MM" | "UNKNOWN";
  expectedOutcome: "WIN" | "LOSE" | "UNKNOWN" | null;
  unavailableReasons: string[];
  planText: string;
  mailBlockedReason: string | null;
}>) {
  return {
    embed: new EmbedBuilder().setTitle("Mail preview"),
    planText: overrides?.planText ?? "Plan body",
    inferredMatchType: false,
    mailChannelId: overrides?.mailChannelId ?? "mail-channel-1",
    clanRoleId: overrides?.clanRoleId ?? "123456789",
    warId: overrides?.warId ?? 1000110,
    opponentTag: overrides?.opponentTag ?? "2LYPLQQUC",
    warStartMs:
      overrides?.warStartMs ?? new Date("2026-07-12T15:22:26.000Z").getTime(),
    freezeRefresh: overrides?.freezeRefresh ?? false,
    unavailableReasons: overrides?.unavailableReasons ?? [],
    matchType: overrides?.matchType ?? "FWA",
    expectedOutcome: overrides?.expectedOutcome ?? "WIN",
    mailRevisionDecision: {
      mailBlockedReason: overrides?.mailBlockedReason ?? null,
      effectiveRevisionFields: {
        warId: String(overrides?.warId ?? 1000110),
        opponentTag: overrides?.opponentTag ?? "2LYPLQQUC",
        matchType: overrides?.matchType ?? "FWA",
        expectedOutcome:
          (overrides?.matchType ?? "FWA") === "FWA"
            ? overrides?.expectedOutcome ?? "WIN"
            : null,
      },
    },
  } as any;
}

function buildCurrentWarRow(overrides?: Partial<Record<string, unknown>>) {
  return {
    warId: 1000110,
    state: "preparation",
    startTime: new Date("2026-07-12T15:22:26.000Z"),
    updatedAt: new Date("2026-07-12T15:24:26.000Z"),
    opponentTag: "#2LYPLQQUC",
    matchType: "FWA",
    inferredMatchType: false,
    outcome: "WIN",
    fwaPoints: null,
    opponentFwaPoints: null,
    endTime: null,
    opponentName: "Opponent",
    clanStars: null,
    opponentStars: null,
    ...overrides,
  } as any;
}

function createInteraction(params: {
  customId: string;
  send: ReturnType<typeof vi.fn>;
}) {
  const editReply = vi.fn().mockResolvedValue(undefined);
  const reply = vi.fn().mockResolvedValue(undefined);
  const deleteReply = vi.fn().mockResolvedValue(undefined);
  const followUp = vi.fn().mockResolvedValue(undefined);
  const interaction: any = {
    customId: params.customId,
    user: { id: "owner-1" },
    guildId: "guild-1",
    channelId: "command-channel-1",
    inGuild: () => true,
    memberPermissions: {
      has: () => true,
    },
    message: { embeds: [] },
    client: {
      channels: {
        fetch: vi.fn().mockResolvedValue({
          id: "mail-channel-1",
          isTextBased: () => true,
          send: params.send,
          messages: { fetch: vi.fn() },
        }),
      },
    },
    isButton: () => true,
    deferred: false,
    replied: false,
    deferUpdate: vi.fn().mockImplementation(async () => {
      interaction.deferred = true;
    }),
    editReply,
    reply,
    deleteReply,
    followUp,
  };
  return interaction;
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let refreshNotifySpy: ReturnType<typeof vi.fn>;
let confirmRuntimeFactorySpy: ReturnType<typeof vi.fn>;
let confirmRuntimeRenderSpy: ReturnType<typeof vi.fn>;
let confirmRuntimeRefreshSpy: ReturnType<typeof vi.fn>;

async function seedConfirmPayloadAndRenderer(input?: {
  previewKey?: string;
  rendered?: ReturnType<typeof buildRenderedMail>;
  currentWarRow?: ReturnType<typeof buildCurrentWarRow>;
  retryCurrentWarRow?: ReturnType<typeof buildCurrentWarRow>;
}) {
  const previewKey = input?.previewKey ?? "preview-key";
  setFwaMailPreviewPayloadForTest(previewKey, {
    userId: "owner-1",
    guildId: "guild-1",
    tag: "R80L8VYG",
    revisionOverride: null,
  });
  confirmRuntimeRenderSpy.mockResolvedValueOnce(
    input?.rendered ?? buildRenderedMail(),
  );
  prismaMock.currentWar.findUnique.mockResolvedValueOnce(
    input?.currentWarRow ?? buildCurrentWarRow(),
  );
  if (input?.retryCurrentWarRow) {
    prismaMock.currentWar.findUnique.mockResolvedValueOnce(
      input.retryCurrentWarRow,
    );
  }
  return previewKey;
}

describe("fwa mail confirm button", () => {
  let pollSpy: ReturnType<typeof vi.spyOn>;
  let refreshBattleDayPostsSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("GUILD_ID", "guild-1");
    prismaMock.trackedClanGuildConfig.findUnique.mockResolvedValue(null);
    prismaMock.trackedClanGuildConfig.upsert.mockResolvedValue({} as never);
    clearFwaMailPreviewPayloadsForTest();
    clearFwaMatchCopyPayloadsForTest();
    lifecycleMock.acquireSendClaim.mockResolvedValue({ result: "acquired" });
    lifecycleMock.finalizeSendClaim.mockResolvedValue(true);
    lifecycleMock.releaseSendClaim.mockResolvedValue(true);
    pointsSyncMock.markNeedsValidation.mockResolvedValue(undefined);
    pointsSyncMock.clearNeedsValidation.mockResolvedValue(undefined);
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    confirmRuntimeRenderSpy = vi.fn().mockResolvedValue(buildRenderedMail());
    confirmRuntimeRefreshSpy = vi.fn().mockResolvedValue(true);
    confirmRuntimeFactorySpy = vi.fn(() => ({
      render: confirmRuntimeRenderSpy,
      refreshCurrentNotifyPost: confirmRuntimeRefreshSpy,
    }));
    refreshNotifySpy = confirmRuntimeRefreshSpy;
    setFwaMailConfirmRuntimeFactoryForTest(confirmRuntimeFactorySpy);
    pollSpy = vi.spyOn(WarEventLogService.prototype, "poll").mockResolvedValue(
      undefined,
    );
    refreshBattleDayPostsSpy = vi
      .spyOn(WarEventLogService.prototype, "refreshBattleDayPosts")
      .mockResolvedValue(undefined);
    vi.spyOn(globalThis, "setInterval").mockImplementation((() => 1) as any);
  });

  it.each([
    [true, handleFwaMailConfirmButton, buildFwaMailConfirmCustomId("owner-1", "preview-key")],
    [false, handleFwaMailConfirmNoPingButton, buildFwaMailConfirmNoPingCustomId("owner-1", "preview-key")],
  ])("rejects non-guild final mail confirmations (pingRole=%s)", async (_pingRole, handler, customId) => {
    const interaction = createInteraction({
      customId,
      send: vi.fn(),
    });
    interaction.guildId = null;
    interaction.inGuild = () => false;

    const permissionSpy = vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget");
    await handler(interaction as any);

    expect(permissionSpy).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content:
        "You do not have permission to send war mail. Default access is `/fwa leader-role` + Administrator.",
    });
  });

  it("denies final confirmation when mail-send permission was revoked after opening the preview", async () => {
    const previewKey = await seedConfirmPayloadAndRenderer();
    const send = vi.fn();
    const interaction = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });
    const permissionSpy = vi
      .spyOn(CommandPermissionService.prototype, "canUseAnyTarget")
      .mockResolvedValue(false);

    await handleFwaMailConfirmButton(interaction as any);

    expect(permissionSpy).toHaveBeenCalledWith(["fwa:mail:send"], interaction);
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content:
        "You do not have permission to send war mail. Default access is `/fwa leader-role` + Administrator.",
    });
    expect(interaction.deferUpdate).not.toHaveBeenCalled();
    expect(confirmRuntimeRenderSpy).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(lifecycleMock.acquireSendClaim).not.toHaveBeenCalled();
    expect(prisma.currentWar.updateMany).not.toHaveBeenCalled();
  });

  afterEach(() => {
    setFwaMailConfirmRuntimeFactoryForTest(null);
    clearFwaMailPreviewPayloadsForTest();
    clearFwaMatchCopyPayloadsForTest();
    pollSpy.mockRestore();
    refreshBattleDayPostsSpy.mockRestore();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([0, -1])(
    "blocks invalid war ID %s before send",
    async (invalidWarId) => {
      const previewKey = await seedConfirmPayloadAndRenderer({
        rendered: buildRenderedMail({ warId: invalidWarId }),
      });
      const send = vi.fn();
      const interaction = createInteraction({
        customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
        send,
      });

      await handleFwaMailConfirmButton(interaction as any);

      expect(send).not.toHaveBeenCalled();
      expect(prisma.currentWar.updateMany).not.toHaveBeenCalled();
      expect(prisma.currentWar.update).not.toHaveBeenCalled();
      expect(prisma.currentWar.upsert).not.toHaveBeenCalled();
      expect(pointsSyncMock.getCurrentSyncForClan).not.toHaveBeenCalled();
      expect(lifecycleMock.acquireSendClaim).not.toHaveBeenCalled();
      expect(lifecycleMock.finalizeSendClaim).not.toHaveBeenCalled();
      expect(lifecycleMock.releaseSendClaim).not.toHaveBeenCalled();
      expect(repWorkActivityMock.recordMailSent).not.toHaveBeenCalled();
      expect(pointsSyncMock.markConfirmedByClanMail).not.toHaveBeenCalled();
      expect(prismaMock.trackedClan.update).not.toHaveBeenCalled();
      expect(pollSpy).not.toHaveBeenCalled();
      expect(refreshBattleDayPostsSpy).not.toHaveBeenCalled();
      expect(refreshNotifySpy).not.toHaveBeenCalled();
      expect(globalThis.setInterval).not.toHaveBeenCalled();
      expect(interaction.editReply).toHaveBeenLastCalledWith({
        content:
          "Cannot send mail because the active war changed. Please run /fwa match again.",
        embeds: [],
        components: [],
      });
    },
  );

  it("fails closed when the active war changes before send", async () => {
    const previewKey = await seedConfirmPayloadAndRenderer({
      currentWarRow: buildCurrentWarRow({
        warId: 1000999,
        opponentTag: "#2OLDTAG",
      }),
    });
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 1 });
    const send = vi.fn();
    const interaction = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });

    await handleFwaMailConfirmButton(interaction as any);

    expect(interaction.deferUpdate).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(prisma.currentWar.update).not.toHaveBeenCalled();
    expect(prisma.currentWar.updateMany).not.toHaveBeenCalled();
    expect(prisma.currentWar.upsert).not.toHaveBeenCalled();
    expect(pointsSyncMock.getCurrentSyncForClan).not.toHaveBeenCalled();
    expect(lifecycleMock.acquireSendClaim).not.toHaveBeenCalled();
    expect(lifecycleMock.finalizeSendClaim).not.toHaveBeenCalled();
    expect(lifecycleMock.releaseSendClaim).not.toHaveBeenCalled();
    expect(repWorkActivityMock.recordMailSent).not.toHaveBeenCalled();
    expect(pointsSyncMock.markConfirmedByClanMail).not.toHaveBeenCalled();
    expect(prismaMock.trackedClan.update).not.toHaveBeenCalled();
    expect(pollSpy).not.toHaveBeenCalled();
    expect(refreshBattleDayPostsSpy).not.toHaveBeenCalled();
    expect(refreshNotifySpy).not.toHaveBeenCalled();
    expect(globalThis.setInterval).not.toHaveBeenCalled();

    expect(interaction.editReply).toHaveBeenLastCalledWith({
      content:
        "Cannot send mail because the active war changed. Please run /fwa match again.",
      embeds: [],
      components: [],
    });
    expect(prismaMock.currentWar.findUnique).toHaveBeenCalledWith({
      where: {
        clanTag_guildId: {
          guildId: "guild-1",
          clanTag: "#R80L8VYG",
        },
      },
      select: expect.objectContaining({
        state: true,
        warId: true,
        startTime: true,
        opponentTag: true,
      }),
    });
  });

  it("retries once when the same physical war still exists after a guarded update miss", async () => {
    const previewKey = await seedConfirmPayloadAndRenderer({
      currentWarRow: buildCurrentWarRow({
        opponentTag: "2LYPLQQUC",
        updatedAt: new Date("2026-07-12T15:24:26.000Z"),
      }),
      retryCurrentWarRow: buildCurrentWarRow({
        opponentTag: "2LYPLQQUC",
        updatedAt: new Date("2026-07-12T15:24:27.000Z"),
      }),
    });
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.trackedClan.findUnique.mockResolvedValueOnce({
      mailConfig: null,
    });
    prismaMock.trackedClan.update.mockResolvedValueOnce({});
    pointsSyncMock.getCurrentSyncForClan.mockResolvedValueOnce(null);
    pointsSyncMock.markConfirmedByClanMail.mockResolvedValueOnce(undefined);
    lifecycleMock.getLifecycleForWar.mockResolvedValueOnce(null);
    repWorkActivityMock.recordMailSent.mockResolvedValueOnce(undefined);
    const sentMessage = {
      id: "sent-retry",
      delete: vi.fn().mockResolvedValue(undefined),
    };
    const send = vi.fn().mockResolvedValue(sentMessage);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const interaction = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });

    await handleFwaMailConfirmButton(interaction as any);

    expect(send).toHaveBeenCalledTimes(1);
    expect(prisma.currentWar.updateMany).toHaveBeenCalledTimes(2);
    expect(prisma.currentWar.update).not.toHaveBeenCalled();
    expect(prisma.currentWar.upsert).not.toHaveBeenCalled();
    expect(lifecycleMock.acquireSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.finalizeSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.releaseSendClaim).not.toHaveBeenCalled();
    expect(
      lifecycleMock.acquireSendClaim.mock.invocationCallOrder[0],
    ).toBeLessThan(prisma.currentWar.updateMany.mock.invocationCallOrder[0]);
    expect(repWorkActivityMock.recordMailSent).toHaveBeenCalledTimes(1);
    expect(pointsSyncMock.markConfirmedByClanMail).toHaveBeenCalledTimes(1);
    expect(prismaMock.trackedClanGuildConfig.upsert).toHaveBeenCalledTimes(1);
    expect(pollSpy).not.toHaveBeenCalled();
    expect(refreshBattleDayPostsSpy).not.toHaveBeenCalled();
    expect(refreshNotifySpy).toHaveBeenCalledTimes(1);
    expect(globalThis.setInterval).toHaveBeenCalledTimes(1);
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[fwa-mail] event=pre_send_guard guild=guild-1 clan=#R80L8VYG war_id=1000110 war_start=2026-07-12T15:22:26.000Z opponent=#2LYPLQQUC stored_opponent_tag_form=bare result=retry_owned reason=revision_changed initial_update_count=0 retry_update_count=1 interaction_channel_id=command-channel-1 interaction_user_id=owner-1",
      ),
    );
  });

  it("sends, finalizes, and replies when checklist discovery never resolves", async () => {
    const previewKey = await seedConfirmPayloadAndRenderer();
    prismaMock.currentWar.findUnique.mockImplementation(async () => buildCurrentWarRow());
    prismaMock.currentWar.updateMany.mockResolvedValue({ count: 1 });
    vi.spyOn(trackedMessageService, "findCurrentFwaMatchChecklistAutoRefreshTargets")
      .mockReturnValue(new Promise(() => undefined));
    prismaMock.trackedClan.findUnique.mockResolvedValue({ mailConfig: null });
    prismaMock.trackedClan.update.mockResolvedValue({});
    pointsSyncMock.getCurrentSyncForClan.mockResolvedValue(null);
    pointsSyncMock.markConfirmedByClanMail.mockResolvedValue(undefined);
    lifecycleMock.getLifecycleForWar.mockResolvedValue(null);
    repWorkActivityMock.recordMailSent.mockResolvedValue(undefined);
    const sentMessage = { id: "sent-checklist-hung", delete: vi.fn() };
    const send = vi.fn().mockResolvedValue(sentMessage);
    const interaction = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });

    await handleFwaMailConfirmButton(interaction as any);

    expect(send).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.finalizeSendClaim).toHaveBeenCalledTimes(1);
    expect(interaction.followUp).toHaveBeenCalledWith(expect.objectContaining({
      ephemeral: true,
      content: expect.stringContaining("War mail sent to <#mail-channel-1>"),
    }));
  });

  it("treats a second zero-row retry as a same-war conflict instead of identity drift", async () => {
    const previewKey = await seedConfirmPayloadAndRenderer({
      currentWarRow: buildCurrentWarRow({
        opponentTag: "2LYPLQQUC",
        updatedAt: new Date("2026-07-12T15:24:26.000Z"),
      }),
      retryCurrentWarRow: buildCurrentWarRow({
        opponentTag: "2LYPLQQUC",
        updatedAt: new Date("2026-07-12T15:24:27.000Z"),
      }),
    });
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.trackedClan.findUnique.mockResolvedValueOnce({
      mailConfig: null,
    });
    prismaMock.trackedClan.update.mockResolvedValueOnce({});
    pointsSyncMock.getCurrentSyncForClan.mockResolvedValueOnce(null);
    pointsSyncMock.markConfirmedByClanMail.mockResolvedValueOnce(undefined);
    lifecycleMock.getLifecycleForWar.mockResolvedValueOnce(null);
    repWorkActivityMock.recordMailSent.mockResolvedValueOnce(undefined);
    const send = vi.fn();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const interaction = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });

    await handleFwaMailConfirmButton(interaction as any);

    expect(prisma.currentWar.updateMany).toHaveBeenCalledTimes(2);
    expect(prismaMock.currentWar.findUnique).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
    expect(prisma.currentWar.update).not.toHaveBeenCalled();
    expect(prisma.currentWar.upsert).not.toHaveBeenCalled();
    expect(lifecycleMock.acquireSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.finalizeSendClaim).not.toHaveBeenCalled();
    expect(lifecycleMock.releaseSendClaim).toHaveBeenCalledTimes(1);
    expect(repWorkActivityMock.recordMailSent).not.toHaveBeenCalled();
    expect(pointsSyncMock.markConfirmedByClanMail).not.toHaveBeenCalled();
    expect(prismaMock.trackedClan.update).not.toHaveBeenCalled();
    expect(pollSpy).not.toHaveBeenCalled();
    expect(refreshBattleDayPostsSpy).not.toHaveBeenCalled();
    expect(refreshNotifySpy).not.toHaveBeenCalled();
    expect(globalThis.setInterval).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[fwa-mail] event=pre_send_guard guild=guild-1 clan=#R80L8VYG war_id=1000110 war_start=2026-07-12T15:22:26.000Z opponent=#2LYPLQQUC stored_opponent_tag_form=bare result=conflict reason=revision_changed initial_update_count=0 retry_update_count=0 interaction_channel_id=command-channel-1 interaction_user_id=owner-1",
      ),
    );
    expect(interaction.editReply).toHaveBeenLastCalledWith({
      content:
        "War data refreshed while mail was being sent. Please try Send Mail again.",
      embeds: [],
      components: [],
    });
  });

  it("returns the administrator response when a same-war conflict cannot release the send lock", async () => {
    const previewKey = await seedConfirmPayloadAndRenderer({
      currentWarRow: buildCurrentWarRow({
        opponentTag: "2LYPLQQUC",
        updatedAt: new Date("2026-07-12T15:24:26.000Z"),
      }),
      retryCurrentWarRow: buildCurrentWarRow({
        opponentTag: "2LYPLQQUC",
        updatedAt: new Date("2026-07-12T15:24:27.000Z"),
      }),
    });
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 0 });
    lifecycleMock.releaseSendClaim.mockResolvedValueOnce(false);
    const send = vi.fn();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const interaction = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });

    await handleFwaMailConfirmButton(interaction as any);

    expect(prisma.currentWar.updateMany).toHaveBeenCalledTimes(2);
    expect(prismaMock.currentWar.findUnique).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
    expect(prisma.currentWar.update).not.toHaveBeenCalled();
    expect(prisma.currentWar.upsert).not.toHaveBeenCalled();
    expect(lifecycleMock.acquireSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.finalizeSendClaim).not.toHaveBeenCalled();
    expect(lifecycleMock.releaseSendClaim).toHaveBeenCalledTimes(1);
    expect(repWorkActivityMock.recordMailSent).not.toHaveBeenCalled();
    expect(pointsSyncMock.markConfirmedByClanMail).not.toHaveBeenCalled();
    expect(prismaMock.trackedClan.update).not.toHaveBeenCalled();
    expect(pollSpy).not.toHaveBeenCalled();
    expect(refreshBattleDayPostsSpy).not.toHaveBeenCalled();
    expect(refreshNotifySpy).not.toHaveBeenCalled();
    expect(globalThis.setInterval).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[fwa-mail] event=pre_send_guard guild=guild-1 clan=#R80L8VYG war_id=1000110 war_start=2026-07-12T15:22:26.000Z opponent=#2LYPLQQUC stored_opponent_tag_form=bare result=conflict reason=revision_changed initial_update_count=0 retry_update_count=0 interaction_channel_id=command-channel-1 interaction_user_id=owner-1",
      ),
    );
    expect(interaction.editReply).toHaveBeenLastCalledWith({
      content:
        "War data refreshed, but the send lock could not be released. Please contact an administrator.",
      embeds: [],
      components: [],
    });
  });

  it("returns the administrator response when a same-war conflict release rejects", async () => {
    const previewKey = await seedConfirmPayloadAndRenderer({
      currentWarRow: buildCurrentWarRow({
        opponentTag: "2LYPLQQUC",
        updatedAt: new Date("2026-07-12T15:24:26.000Z"),
      }),
      retryCurrentWarRow: buildCurrentWarRow({
        opponentTag: "2LYPLQQUC",
        updatedAt: new Date("2026-07-12T15:24:27.000Z"),
      }),
    });
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 0 });
    lifecycleMock.releaseSendClaim.mockRejectedValueOnce(new Error("release boom"));
    const send = vi.fn();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const interaction = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });

    await handleFwaMailConfirmButton(interaction as any);

    expect(prisma.currentWar.updateMany).toHaveBeenCalledTimes(2);
    expect(prismaMock.currentWar.findUnique).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
    expect(prisma.currentWar.update).not.toHaveBeenCalled();
    expect(prisma.currentWar.upsert).not.toHaveBeenCalled();
    expect(lifecycleMock.acquireSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.finalizeSendClaim).not.toHaveBeenCalled();
    expect(lifecycleMock.releaseSendClaim).toHaveBeenCalledTimes(1);
    expect(repWorkActivityMock.recordMailSent).not.toHaveBeenCalled();
    expect(pointsSyncMock.markConfirmedByClanMail).not.toHaveBeenCalled();
    expect(prismaMock.trackedClan.update).not.toHaveBeenCalled();
    expect(pollSpy).not.toHaveBeenCalled();
    expect(refreshBattleDayPostsSpy).not.toHaveBeenCalled();
    expect(refreshNotifySpy).not.toHaveBeenCalled();
    expect(globalThis.setInterval).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[fwa-mail] event=pre_send_guard guild=guild-1 clan=#R80L8VYG war_id=1000110 war_start=2026-07-12T15:22:26.000Z opponent=#2LYPLQQUC stored_opponent_tag_form=bare result=conflict reason=revision_changed initial_update_count=0 retry_update_count=0 interaction_channel_id=command-channel-1 interaction_user_id=owner-1",
      ),
    );
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[fwa-mail] event=mail_send_claim_release guild=guild-1 clan=#R80L8VYG war_id=1000110 war_start=2026-07-12T15:22:26.000Z opponent=#2LYPLQQUC mail_channel_id=mail-channel-1 result=failed reason=currentWar_update_no_rows error=release boom",
      ),
    );
    expect(interaction.editReply).toHaveBeenLastCalledWith({
      content:
        "War data refreshed, but the send lock could not be released. Please contact an administrator.",
      embeds: [],
      components: [],
    });
  });

  it("records a raw-tag transition as a retry-owned guard when the reread normalizes the stored opponent tag", async () => {
    const previewKey = await seedConfirmPayloadAndRenderer({
      currentWarRow: buildCurrentWarRow({
        opponentTag: "2LYPLQQUC",
        updatedAt: new Date("2026-07-12T15:24:26.000Z"),
      }),
      retryCurrentWarRow: buildCurrentWarRow({
        opponentTag: "#2LYPLQQUC",
        updatedAt: new Date("2026-07-12T15:24:27.000Z"),
      }),
    });
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.trackedClan.findUnique.mockResolvedValueOnce({
      mailConfig: null,
    });
    prismaMock.trackedClan.update.mockResolvedValueOnce({});
    pointsSyncMock.getCurrentSyncForClan.mockResolvedValueOnce(null);
    pointsSyncMock.markConfirmedByClanMail.mockResolvedValueOnce(undefined);
    lifecycleMock.getLifecycleForWar.mockResolvedValueOnce(null);
    repWorkActivityMock.recordMailSent.mockResolvedValueOnce(undefined);
    const send = vi.fn().mockResolvedValue({
      id: "sent-raw-transition",
      delete: vi.fn().mockResolvedValue(undefined),
    });
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const interaction = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });

    await handleFwaMailConfirmButton(interaction as any);

    expect(prisma.currentWar.updateMany).toHaveBeenCalledTimes(2);
    const firstUpdate = prismaMock.currentWar.updateMany.mock.calls[0]?.[0] as
      | { where?: Record<string, unknown>; data?: Record<string, unknown> }
      | undefined;
    const secondUpdate = prismaMock.currentWar.updateMany.mock.calls[1]?.[0] as
      | { where?: Record<string, unknown>; data?: Record<string, unknown> }
      | undefined;
    expect(firstUpdate?.where).toMatchObject({
      opponentTag: "2LYPLQQUC",
    });
    expect(firstUpdate?.data).toMatchObject({
      opponentTag: "#2LYPLQQUC",
    });
    expect(secondUpdate?.where).toMatchObject({
      opponentTag: "#2LYPLQQUC",
    });
    expect(secondUpdate?.data).toMatchObject({
      opponentTag: "#2LYPLQQUC",
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.acquireSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.finalizeSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.releaseSendClaim).not.toHaveBeenCalled();
    expect(repWorkActivityMock.recordMailSent).toHaveBeenCalledTimes(1);
    expect(pointsSyncMock.markConfirmedByClanMail).toHaveBeenCalledTimes(1);
    expect(prismaMock.trackedClanGuildConfig.upsert).toHaveBeenCalledTimes(1);
    expect(pollSpy).not.toHaveBeenCalled();
    expect(refreshBattleDayPostsSpy).not.toHaveBeenCalled();
    expect(refreshNotifySpy).toHaveBeenCalledTimes(1);
    expect(globalThis.setInterval).toHaveBeenCalledTimes(1);
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[fwa-mail] event=pre_send_guard guild=guild-1 clan=#R80L8VYG war_id=1000110 war_start=2026-07-12T15:22:26.000Z opponent=#2LYPLQQUC stored_opponent_tag_form=canonical result=retry_owned reason=raw_tag_form_changed initial_update_count=0 retry_update_count=1 interaction_channel_id=command-channel-1 interaction_user_id=owner-1",
      ),
    );
  });

  it("skips sending when the reread points to a different physical war", async () => {
    const previewKey = await seedConfirmPayloadAndRenderer({
      currentWarRow: buildCurrentWarRow({
        opponentTag: "2LYPLQQUC",
        updatedAt: new Date("2026-07-12T15:24:26.000Z"),
      }),
      retryCurrentWarRow: buildCurrentWarRow({
        warId: 1000999,
        startTime: new Date("2026-07-12T16:22:26.000Z"),
        opponentTag: "#2OLDTAG",
        updatedAt: new Date("2026-07-12T15:24:27.000Z"),
      }),
    });
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 0 });
    const send = vi.fn();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const interaction = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });

    await handleFwaMailConfirmButton(interaction as any);

    expect(send).not.toHaveBeenCalled();
    expect(prisma.currentWar.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.currentWar.update).not.toHaveBeenCalled();
    expect(prisma.currentWar.upsert).not.toHaveBeenCalled();
    expect(lifecycleMock.acquireSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.finalizeSendClaim).not.toHaveBeenCalled();
    expect(lifecycleMock.releaseSendClaim).toHaveBeenCalledTimes(1);
    expect(
      lifecycleMock.acquireSendClaim.mock.invocationCallOrder[0],
    ).toBeLessThan(prisma.currentWar.updateMany.mock.invocationCallOrder[0]);
    expect(repWorkActivityMock.recordMailSent).not.toHaveBeenCalled();
    expect(pointsSyncMock.markConfirmedByClanMail).not.toHaveBeenCalled();
    expect(prismaMock.trackedClan.update).not.toHaveBeenCalled();
    expect(pollSpy).not.toHaveBeenCalled();
    expect(refreshBattleDayPostsSpy).not.toHaveBeenCalled();
    expect(refreshNotifySpy).not.toHaveBeenCalled();
    expect(globalThis.setInterval).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[fwa-mail] event=pre_send_guard guild=guild-1 clan=#R80L8VYG war_id=1000110 war_start=2026-07-12T15:22:26.000Z opponent=#2LYPLQQUC stored_opponent_tag_form=canonical result=stale reason=identity_changed initial_update_count=0 interaction_channel_id=command-channel-1 interaction_user_id=owner-1",
      ),
    );
    expect(interaction.editReply).toHaveBeenLastCalledWith({
      content:
        "Cannot send mail because the active war changed. Please run /fwa match again.",
      embeds: [],
      components: [],
    });
  });

  it("returns the administrator response when a stale physical-war branch cannot release the send lock", async () => {
    const previewKey = await seedConfirmPayloadAndRenderer({
      currentWarRow: buildCurrentWarRow({
        opponentTag: "2LYPLQQUC",
        updatedAt: new Date("2026-07-12T15:24:26.000Z"),
      }),
      retryCurrentWarRow: buildCurrentWarRow({
        warId: 1000999,
        startTime: new Date("2026-07-12T16:22:26.000Z"),
        opponentTag: "#2OLDTAG",
        updatedAt: new Date("2026-07-12T15:24:27.000Z"),
      }),
    });
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 0 });
    lifecycleMock.releaseSendClaim.mockResolvedValueOnce(false);
    const send = vi.fn();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const interaction = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });

    await handleFwaMailConfirmButton(interaction as any);

    expect(send).not.toHaveBeenCalled();
    expect(prisma.currentWar.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.currentWar.update).not.toHaveBeenCalled();
    expect(prisma.currentWar.upsert).not.toHaveBeenCalled();
    expect(lifecycleMock.acquireSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.finalizeSendClaim).not.toHaveBeenCalled();
    expect(lifecycleMock.releaseSendClaim).toHaveBeenCalledTimes(1);
    expect(repWorkActivityMock.recordMailSent).not.toHaveBeenCalled();
    expect(pointsSyncMock.markConfirmedByClanMail).not.toHaveBeenCalled();
    expect(prismaMock.trackedClan.update).not.toHaveBeenCalled();
    expect(pollSpy).not.toHaveBeenCalled();
    expect(refreshBattleDayPostsSpy).not.toHaveBeenCalled();
    expect(refreshNotifySpy).not.toHaveBeenCalled();
    expect(globalThis.setInterval).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[fwa-mail] event=pre_send_guard guild=guild-1 clan=#R80L8VYG war_id=1000110 war_start=2026-07-12T15:22:26.000Z opponent=#2LYPLQQUC stored_opponent_tag_form=canonical result=stale reason=identity_changed initial_update_count=0 interaction_channel_id=command-channel-1 interaction_user_id=owner-1",
      ),
    );
    expect(interaction.editReply).toHaveBeenLastCalledWith({
      content:
        "The active war changed, but the previous send lock could not be released. Please contact an administrator.",
      embeds: [],
      components: [],
    });
  });

  it("returns the administrator response when a stale physical-war release rejects", async () => {
    const previewKey = await seedConfirmPayloadAndRenderer({
      currentWarRow: buildCurrentWarRow({
        opponentTag: "2LYPLQQUC",
        updatedAt: new Date("2026-07-12T15:24:26.000Z"),
      }),
      retryCurrentWarRow: buildCurrentWarRow({
        warId: 1000999,
        startTime: new Date("2026-07-12T16:22:26.000Z"),
        opponentTag: "#2OLDTAG",
        updatedAt: new Date("2026-07-12T15:24:27.000Z"),
      }),
    });
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 0 });
    lifecycleMock.releaseSendClaim.mockRejectedValueOnce(new Error("release boom"));
    const send = vi.fn();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const interaction = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });

    await handleFwaMailConfirmButton(interaction as any);

    expect(send).not.toHaveBeenCalled();
    expect(prisma.currentWar.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.currentWar.update).not.toHaveBeenCalled();
    expect(prisma.currentWar.upsert).not.toHaveBeenCalled();
    expect(lifecycleMock.acquireSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.finalizeSendClaim).not.toHaveBeenCalled();
    expect(lifecycleMock.releaseSendClaim).toHaveBeenCalledTimes(1);
    expect(repWorkActivityMock.recordMailSent).not.toHaveBeenCalled();
    expect(pointsSyncMock.markConfirmedByClanMail).not.toHaveBeenCalled();
    expect(prismaMock.trackedClan.update).not.toHaveBeenCalled();
    expect(pollSpy).not.toHaveBeenCalled();
    expect(refreshBattleDayPostsSpy).not.toHaveBeenCalled();
    expect(refreshNotifySpy).not.toHaveBeenCalled();
    expect(globalThis.setInterval).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[fwa-mail] event=pre_send_guard guild=guild-1 clan=#R80L8VYG war_id=1000110 war_start=2026-07-12T15:22:26.000Z opponent=#2LYPLQQUC stored_opponent_tag_form=canonical result=stale reason=identity_changed initial_update_count=0 interaction_channel_id=command-channel-1 interaction_user_id=owner-1",
      ),
    );
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[fwa-mail] event=mail_send_claim_release guild=guild-1 clan=#R80L8VYG war_id=1000110 war_start=2026-07-12T15:22:26.000Z opponent=#2LYPLQQUC mail_channel_id=mail-channel-1 result=failed reason=currentWar_update_no_rows error=release boom",
      ),
    );
    expect(interaction.editReply).toHaveBeenLastCalledWith({
      content:
        "The active war changed, but the previous send lock could not be released. Please contact an administrator.",
      embeds: [],
      components: [],
    });
  });

  it("returns a temporary database error when the initial guarded update throws", async () => {
    const previewKey = await seedConfirmPayloadAndRenderer();
    prismaMock.currentWar.updateMany.mockRejectedValueOnce(new Error("db boom"));
    const send = vi.fn();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const interaction = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });

    await handleFwaMailConfirmButton(interaction as any);

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[fwa-mail] event=pre_send_guard guild=guild-1 clan=#R80L8VYG war_id=1000110 war_start=2026-07-12T15:22:26.000Z opponent=#2LYPLQQUC stored_opponent_tag_form=canonical result=failed reason=db_error initial_update_count=0 interaction_channel_id=command-channel-1 interaction_user_id=owner-1 error=db boom",
      ),
    );
    expect(send).not.toHaveBeenCalled();
    expect(prisma.currentWar.update).not.toHaveBeenCalled();
    expect(prisma.currentWar.upsert).not.toHaveBeenCalled();
    expect(lifecycleMock.acquireSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.finalizeSendClaim).not.toHaveBeenCalled();
    expect(lifecycleMock.releaseSendClaim).toHaveBeenCalledTimes(1);
    expect(
      lifecycleMock.acquireSendClaim.mock.invocationCallOrder[0],
    ).toBeLessThan(prisma.currentWar.updateMany.mock.invocationCallOrder[0]);
    expect(repWorkActivityMock.recordMailSent).not.toHaveBeenCalled();
    expect(pointsSyncMock.markConfirmedByClanMail).not.toHaveBeenCalled();
    expect(prismaMock.trackedClan.update).not.toHaveBeenCalled();
    expect(pollSpy).not.toHaveBeenCalled();
    expect(refreshBattleDayPostsSpy).not.toHaveBeenCalled();
    expect(refreshNotifySpy).not.toHaveBeenCalled();
    expect(globalThis.setInterval).not.toHaveBeenCalled();

    expect(interaction.editReply).toHaveBeenLastCalledWith({
      content:
        "Could not verify the active war due to a temporary database error. Please try Send Mail again.",
      embeds: [],
      components: [],
    });
  });

  it("returns a temporary database error when the reread after a zero-row guarded update fails", async () => {
    const previewKey = await seedConfirmPayloadAndRenderer();
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.currentWar.findUnique.mockRejectedValueOnce(new Error("reread boom"));
    const send = vi.fn();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const interaction = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });

    await handleFwaMailConfirmButton(interaction as any);

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[fwa-mail] event=pre_send_guard guild=guild-1 clan=#R80L8VYG war_id=1000110 war_start=2026-07-12T15:22:26.000Z opponent=#2LYPLQQUC stored_opponent_tag_form=canonical result=failed reason=db_error initial_update_count=0 interaction_channel_id=command-channel-1 interaction_user_id=owner-1 error=reread boom",
      ),
    );
    expect(send).not.toHaveBeenCalled();
    expect(prisma.currentWar.update).not.toHaveBeenCalled();
    expect(prisma.currentWar.upsert).not.toHaveBeenCalled();
    expect(lifecycleMock.acquireSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.finalizeSendClaim).not.toHaveBeenCalled();
    expect(lifecycleMock.releaseSendClaim).toHaveBeenCalledTimes(1);
    expect(
      lifecycleMock.acquireSendClaim.mock.invocationCallOrder[0],
    ).toBeLessThan(prisma.currentWar.updateMany.mock.invocationCallOrder[0]);
    expect(repWorkActivityMock.recordMailSent).not.toHaveBeenCalled();
    expect(pointsSyncMock.markConfirmedByClanMail).not.toHaveBeenCalled();
    expect(prismaMock.trackedClan.update).not.toHaveBeenCalled();
    expect(pollSpy).not.toHaveBeenCalled();
    expect(refreshBattleDayPostsSpy).not.toHaveBeenCalled();
    expect(refreshNotifySpy).not.toHaveBeenCalled();
    expect(globalThis.setInterval).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenLastCalledWith({
      content:
        "Could not verify the active war due to a temporary database error. Please try Send Mail again.",
      embeds: [],
      components: [],
    });
  });

  it("returns the administrator response when a reread database error cannot release the send lock", async () => {
    const previewKey = await seedConfirmPayloadAndRenderer();
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.currentWar.findUnique.mockRejectedValueOnce(new Error("reread boom"));
    lifecycleMock.releaseSendClaim.mockResolvedValueOnce(false);
    const send = vi.fn();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const interaction = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });

    await handleFwaMailConfirmButton(interaction as any);

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[fwa-mail] event=pre_send_guard guild=guild-1 clan=#R80L8VYG war_id=1000110 war_start=2026-07-12T15:22:26.000Z opponent=#2LYPLQQUC stored_opponent_tag_form=canonical result=failed reason=db_error initial_update_count=0 interaction_channel_id=command-channel-1 interaction_user_id=owner-1 error=reread boom",
      ),
    );
    expect(send).not.toHaveBeenCalled();
    expect(prisma.currentWar.update).not.toHaveBeenCalled();
    expect(prisma.currentWar.upsert).not.toHaveBeenCalled();
    expect(lifecycleMock.acquireSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.finalizeSendClaim).not.toHaveBeenCalled();
    expect(lifecycleMock.releaseSendClaim).toHaveBeenCalledTimes(1);
    expect(repWorkActivityMock.recordMailSent).not.toHaveBeenCalled();
    expect(pointsSyncMock.markConfirmedByClanMail).not.toHaveBeenCalled();
    expect(prismaMock.trackedClan.update).not.toHaveBeenCalled();
    expect(pollSpy).not.toHaveBeenCalled();
    expect(refreshBattleDayPostsSpy).not.toHaveBeenCalled();
    expect(refreshNotifySpy).not.toHaveBeenCalled();
    expect(globalThis.setInterval).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenLastCalledWith({
      content:
        "Could not verify the active war, and the send lock could not be released. Please contact an administrator.",
      embeds: [],
      components: [],
    });
  });

  it("returns the administrator response when a reread database error release rejects", async () => {
    const previewKey = await seedConfirmPayloadAndRenderer();
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.currentWar.findUnique.mockRejectedValueOnce(new Error("reread boom"));
    lifecycleMock.releaseSendClaim.mockRejectedValueOnce(new Error("release boom"));
    const send = vi.fn();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const interaction = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });

    await handleFwaMailConfirmButton(interaction as any);

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[fwa-mail] event=pre_send_guard guild=guild-1 clan=#R80L8VYG war_id=1000110 war_start=2026-07-12T15:22:26.000Z opponent=#2LYPLQQUC stored_opponent_tag_form=canonical result=failed reason=db_error initial_update_count=0 interaction_channel_id=command-channel-1 interaction_user_id=owner-1 error=reread boom",
      ),
    );
    expect(send).not.toHaveBeenCalled();
    expect(prisma.currentWar.update).not.toHaveBeenCalled();
    expect(prisma.currentWar.upsert).not.toHaveBeenCalled();
    expect(lifecycleMock.acquireSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.finalizeSendClaim).not.toHaveBeenCalled();
    expect(lifecycleMock.releaseSendClaim).toHaveBeenCalledTimes(1);
    expect(repWorkActivityMock.recordMailSent).not.toHaveBeenCalled();
    expect(pointsSyncMock.markConfirmedByClanMail).not.toHaveBeenCalled();
    expect(prismaMock.trackedClan.update).not.toHaveBeenCalled();
    expect(pollSpy).not.toHaveBeenCalled();
    expect(refreshBattleDayPostsSpy).not.toHaveBeenCalled();
    expect(refreshNotifySpy).not.toHaveBeenCalled();
    expect(globalThis.setInterval).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenLastCalledWith({
      content:
        "Could not verify the active war, and the send lock could not be released. Please contact an administrator.",
      embeds: [],
      components: [],
    });
  });

  it("returns a temporary database error when the retry CAS throws after reread confirms the same war", async () => {
    const previewKey = await seedConfirmPayloadAndRenderer({
      currentWarRow: buildCurrentWarRow({
        opponentTag: "2LYPLQQUC",
        updatedAt: new Date("2026-07-12T15:24:26.000Z"),
      }),
      retryCurrentWarRow: buildCurrentWarRow({
        opponentTag: "2LYPLQQUC",
        updatedAt: new Date("2026-07-12T15:24:27.000Z"),
      }),
    });
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.currentWar.updateMany.mockRejectedValueOnce(new Error("retry boom"));
    const send = vi.fn();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const interaction = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });

    await handleFwaMailConfirmButton(interaction as any);

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[fwa-mail] event=pre_send_guard guild=guild-1 clan=#R80L8VYG war_id=1000110 war_start=2026-07-12T15:22:26.000Z opponent=#2LYPLQQUC stored_opponent_tag_form=bare result=failed reason=db_error initial_update_count=0 retry_update_count=0 interaction_channel_id=command-channel-1 interaction_user_id=owner-1 error=retry boom",
      ),
    );
    expect(send).not.toHaveBeenCalled();
    expect(prisma.currentWar.update).not.toHaveBeenCalled();
    expect(prisma.currentWar.upsert).not.toHaveBeenCalled();
    expect(lifecycleMock.acquireSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.finalizeSendClaim).not.toHaveBeenCalled();
    expect(lifecycleMock.releaseSendClaim).toHaveBeenCalledTimes(1);
    expect(
      lifecycleMock.acquireSendClaim.mock.invocationCallOrder[0],
    ).toBeLessThan(prisma.currentWar.updateMany.mock.invocationCallOrder[0]);
    expect(repWorkActivityMock.recordMailSent).not.toHaveBeenCalled();
    expect(pointsSyncMock.markConfirmedByClanMail).not.toHaveBeenCalled();
    expect(prismaMock.trackedClan.update).not.toHaveBeenCalled();
    expect(pollSpy).not.toHaveBeenCalled();
    expect(refreshBattleDayPostsSpy).not.toHaveBeenCalled();
    expect(refreshNotifySpy).not.toHaveBeenCalled();
    expect(globalThis.setInterval).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenLastCalledWith({
      content:
        "Could not verify the active war due to a temporary database error. Please try Send Mail again.",
      embeds: [],
      components: [],
    });
  });

  it("fails closed when the send claim cannot be acquired", async () => {
    const previewKey = await seedConfirmPayloadAndRenderer();
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 1 });
    lifecycleMock.acquireSendClaim.mockRejectedValueOnce(new Error("acquire boom"));
    const send = vi.fn();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const interaction = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });

    await handleFwaMailConfirmButton(interaction as any);

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[fwa-mail] event=mail_send_claim guild=guild-1 clan=#R80L8VYG war_id=1000110 war_start=2026-07-12T15:22:26.000Z opponent=#2LYPLQQUC result=failed reason=acquire_error error=acquire boom",
      ),
    );
    expect(send).not.toHaveBeenCalled();
    expect(prisma.currentWar.updateMany).not.toHaveBeenCalled();
    expect(prisma.currentWar.update).not.toHaveBeenCalled();
    expect(prisma.currentWar.upsert).not.toHaveBeenCalled();
    expect(lifecycleMock.acquireSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.finalizeSendClaim).not.toHaveBeenCalled();
    expect(lifecycleMock.releaseSendClaim).not.toHaveBeenCalled();
    expect(repWorkActivityMock.recordMailSent).not.toHaveBeenCalled();
    expect(pointsSyncMock.markConfirmedByClanMail).not.toHaveBeenCalled();
    expect(prismaMock.trackedClan.update).not.toHaveBeenCalled();
    expect(pollSpy).not.toHaveBeenCalled();
    expect(refreshBattleDayPostsSpy).not.toHaveBeenCalled();
    expect(refreshNotifySpy).not.toHaveBeenCalled();
    expect(globalThis.setInterval).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenLastCalledWith({
      content: "Failed to reserve war mail send. Please try again.",
      embeds: [],
      components: [],
    });
  });

  it("logs discord send failures after a successful guard and keeps retry available", async () => {
    const previewKey = await seedConfirmPayloadAndRenderer();
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 1 });
    const send = vi.fn().mockRejectedValueOnce(new Error("send boom"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const interaction = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });

    await handleFwaMailConfirmButton(interaction as any);

    expect(prisma.currentWar.updateMany).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(
      prisma.currentWar.updateMany.mock.invocationCallOrder[0],
    ).toBeLessThan(send.mock.invocationCallOrder[0]);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[fwa-mail] event=discord_send_failed guild=guild-1 clan=#R80L8VYG war_id=1000110 war_start=2026-07-12T15:22:26.000Z opponent=#2LYPLQQUC mail_channel_id=mail-channel-1 interaction_channel_id=command-channel-1 interaction_user_id=owner-1 result=failed error=send boom",
      ),
    );
    expect(lifecycleMock.acquireSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.finalizeSendClaim).not.toHaveBeenCalled();
    expect(lifecycleMock.releaseSendClaim).toHaveBeenCalledTimes(1);
    expect(
      lifecycleMock.acquireSendClaim.mock.invocationCallOrder[0],
    ).toBeLessThan(prisma.currentWar.updateMany.mock.invocationCallOrder[0]);
    expect(repWorkActivityMock.recordMailSent).not.toHaveBeenCalled();
    expect(pointsSyncMock.markConfirmedByClanMail).not.toHaveBeenCalled();
    expect(prismaMock.trackedClan.update).not.toHaveBeenCalled();
    expect(pollSpy).not.toHaveBeenCalled();
    expect(refreshBattleDayPostsSpy).not.toHaveBeenCalled();
    expect(refreshNotifySpy).not.toHaveBeenCalled();
    expect(globalThis.setInterval).not.toHaveBeenCalled();
    expect(
      lifecycleMock.releaseSendClaim.mock.invocationCallOrder[0],
    ).toBeGreaterThan(send.mock.invocationCallOrder[0]);
    const failureReply = interaction.editReply.mock.calls[
      interaction.editReply.mock.calls.length - 1
    ]?.[0] as
      | { content?: string; components?: unknown[] }
      | undefined;
    expect(failureReply).toMatchObject({
      content: "Failed to send war mail.",
      embeds: [],
    });
    expect(failureReply?.components).toEqual(expect.any(Array));
    expect(failureReply?.components?.length).toBeGreaterThan(0);
  });

  it("fails closed when lifecycle finalization fails after the message is sent", async () => {
    const previewKey = await seedConfirmPayloadAndRenderer();
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 1 });
    lifecycleMock.finalizeSendClaim.mockResolvedValueOnce(false);
    const send = vi.fn().mockResolvedValue({
      id: "sent-finalize-failed",
      delete: vi.fn().mockResolvedValue(undefined),
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const interaction = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });

    await handleFwaMailConfirmButton(interaction as any);

    expect(send).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.acquireSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.finalizeSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.releaseSendClaim).not.toHaveBeenCalled();
    expect(
      lifecycleMock.acquireSendClaim.mock.invocationCallOrder[0],
    ).toBeLessThan(prisma.currentWar.updateMany.mock.invocationCallOrder[0]);
    expect(
      prisma.currentWar.updateMany.mock.invocationCallOrder[0],
    ).toBeLessThan(send.mock.invocationCallOrder[0]);
    expect(
      send.mock.invocationCallOrder[0],
    ).toBeLessThan(lifecycleMock.finalizeSendClaim.mock.invocationCallOrder[0]);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[fwa-mail] event=send_claim_finalize_failed_after_send guild=guild-1 clan=#R80L8VYG war_id=1000110 war_start=2026-07-12T15:22:26.000Z opponent=#2LYPLQQUC mail_channel_id=mail-channel-1 message_id=sent-finalize-failed interaction_channel_id=command-channel-1 interaction_user_id=owner-1 result=orphaned_public_message",
      ),
    );
    expect(repWorkActivityMock.recordMailSent).not.toHaveBeenCalled();
    expect(pointsSyncMock.markConfirmedByClanMail).not.toHaveBeenCalled();
    expect(prismaMock.trackedClan.update).not.toHaveBeenCalled();
    expect(refreshBattleDayPostsSpy).not.toHaveBeenCalled();
    expect(refreshNotifySpy).not.toHaveBeenCalled();
    expect(globalThis.setInterval).not.toHaveBeenCalled();
    const failureReply = interaction.editReply.mock.calls[
      interaction.editReply.mock.calls.length - 1
    ]?.[0] as
      | { content?: string; components?: unknown[] }
      | undefined;
    expect(failureReply).toMatchObject({
      content:
        "War mail was posted, but tracking could not be finalized. Please contact an administrator.",
      embeds: [],
    });
    expect(failureReply?.components).toEqual([]);
  });

  it("keeps the command safe when releasing a claim fails after send throws", async () => {
    const previewKey = await seedConfirmPayloadAndRenderer();
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 1 });
    lifecycleMock.releaseSendClaim.mockRejectedValueOnce(new Error("release boom"));
    const send = vi.fn().mockRejectedValueOnce(new Error("send boom"));
    const interaction = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });

    await handleFwaMailConfirmButton(interaction as any);

    expect(send).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.acquireSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.finalizeSendClaim).not.toHaveBeenCalled();
    expect(lifecycleMock.releaseSendClaim).toHaveBeenCalledTimes(1);
    expect(
      lifecycleMock.acquireSendClaim.mock.invocationCallOrder[0],
    ).toBeLessThan(prisma.currentWar.updateMany.mock.invocationCallOrder[0]);
    expect(
      prisma.currentWar.updateMany.mock.invocationCallOrder[0],
    ).toBeLessThan(send.mock.invocationCallOrder[0]);
    expect(repWorkActivityMock.recordMailSent).not.toHaveBeenCalled();
    expect(pointsSyncMock.markConfirmedByClanMail).not.toHaveBeenCalled();
    expect(prismaMock.trackedClan.update).not.toHaveBeenCalled();
    expect(refreshBattleDayPostsSpy).not.toHaveBeenCalled();
    expect(refreshNotifySpy).not.toHaveBeenCalled();
    expect(globalThis.setInterval).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenLastCalledWith({
      content:
        "Failed to send war mail, and the send lock could not be released. Please contact an administrator.",
      embeds: [],
      components: [],
    });
  });

  it("does not require a CoC API token when a custom confirm renderer is installed", async () => {
    const originalApiToken = process.env.COC_API_TOKEN;
    delete process.env.COC_API_TOKEN;
    try {
      const previewKey = "preview-no-coc-token";
      setFwaMailPreviewPayloadForTest(previewKey, {
        userId: "owner-1",
        guildId: "guild-1",
        tag: "R80L8VYG",
        revisionOverride: null,
      });
      const fakeRender = vi.fn().mockResolvedValue(buildRenderedMail());
      const fakeRefresh = vi.fn().mockResolvedValue(true);
      const runtimeFactory = vi.fn(() => ({
        render: fakeRender,
        refreshCurrentNotifyPost: fakeRefresh,
      }));
      setFwaMailConfirmRuntimeFactoryForTest(runtimeFactory);
      prismaMock.currentWar.findUnique.mockResolvedValueOnce(
        buildCurrentWarRow(),
      );
      prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 1 });
      prismaMock.trackedClan.findUnique.mockResolvedValueOnce({
        mailConfig: null,
      });
      prismaMock.trackedClan.update.mockResolvedValueOnce({});
      pointsSyncMock.getCurrentSyncForClan.mockResolvedValueOnce(null);
      pointsSyncMock.markConfirmedByClanMail.mockResolvedValueOnce(undefined);
      lifecycleMock.getLifecycleForWar.mockResolvedValueOnce(null);
      repWorkActivityMock.recordMailSent.mockResolvedValueOnce(undefined);
      const send = vi.fn().mockResolvedValue({
        id: "sent-no-token",
        delete: vi.fn().mockResolvedValue(undefined),
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const interaction = createInteraction({
        customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
        send,
      });

      await handleFwaMailConfirmButton(interaction as any);

      expect(runtimeFactory).toHaveBeenCalledTimes(1);
      expect(fakeRender).toHaveBeenCalledTimes(1);
      expect(fakeRender).toHaveBeenCalledWith(
        "guild-1",
        "R80L8VYG",
        expect.objectContaining({
          fetchReason: "pre_fwa_validation",
          revisionOverride: null,
          targetedWarReconcileClient: interaction.client,
        }),
      );
      expect(fakeRefresh).toHaveBeenCalledTimes(1);
      expect(fakeRefresh).toHaveBeenCalledWith("guild-1", "R80L8VYG");
      expect(send).toHaveBeenCalledTimes(1);
      expect(prisma.currentWar.updateMany).toHaveBeenCalledTimes(1);
      expect(lifecycleMock.acquireSendClaim).toHaveBeenCalledTimes(1);
      expect(lifecycleMock.finalizeSendClaim).toHaveBeenCalledTimes(1);
      expect(lifecycleMock.releaseSendClaim).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalledWith(
        expect.stringContaining("COC_API_TOKEN missing"),
      );
    } finally {
      if (originalApiToken === undefined) {
        delete process.env.COC_API_TOKEN;
      } else {
        process.env.COC_API_TOKEN = originalApiToken;
      }
    }
  });

  it("creates one shared CoC dependency in the default mail-confirm runtime", async () => {
    const sharedCoc = {
      getCurrentWar: vi.fn().mockResolvedValue(null),
    };
    const renderQueryRaw = vi.fn().mockResolvedValue([
      {
        tag: "#R80L8VYG",
        name: "Clan",
        mailChannelId: "mail-channel-1",
        clanRoleId: "123456789",
      },
    ]);
    const refreshSpy = vi.fn().mockResolvedValue(true);
    const cocServiceConstructorSpy = vi.fn(() => sharedCoc);
    const captured = {
      cocService: null as unknown,
    };

    vi.resetModules();
    vi.doMock("../src/prisma", () => ({
      prisma: {
        $queryRaw: renderQueryRaw,
      },
    }));
    vi.doMock("../src/services/CoCService", () => ({
      CoCService: cocServiceConstructorSpy,
    }));
    vi.doMock("../src/services/FwaSourceOfTruthService", () => ({
      getSourceOfTruthSync: vi.fn().mockResolvedValue(0),
    }));
    vi.doMock("../src/services/WarEventLogService", () => ({
      WarEventLogService: vi.fn().mockImplementation((client, cocService) => {
        captured.cocService = cocService;
        return {
          refreshCurrentNotifyPost: refreshSpy,
        };
      }),
    }));

    const { createFwaMailConfirmRuntimeDefaultForTest } = await import(
      "../src/commands/Fwa"
    );
    const fakeClient = { id: "client-1" } as any;
    const runtime = createFwaMailConfirmRuntimeDefaultForTest(fakeClient);

    await runtime.render("guild-1", "R80L8VYG", {
      fetchReason: "pre_fwa_validation",
      targetedWarReconcileClient: fakeClient,
    }).catch(() => undefined);
    expect(cocServiceConstructorSpy).toHaveBeenCalledTimes(1);
    expect(sharedCoc.getCurrentWar).toHaveBeenCalledTimes(1);

    await runtime.refreshCurrentNotifyPost("guild-1", "R80L8VYG");
    expect(captured.cocService).toBe(sharedCoc);
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    vi.resetModules();
  });

  it("prevents two concurrent confirmations from producing two public posts", async () => {
    const previewKey = "preview-concurrent";
    setFwaMailPreviewPayloadForTest(previewKey, {
      userId: "owner-1",
      guildId: "guild-1",
      tag: "R80L8VYG",
      revisionOverride: null,
    });
    const currentWarState = buildCurrentWarRow();
    const rereadUpdatedAts: string[] = [];
    prismaMock.currentWar.findUnique.mockImplementation(async () => {
      rereadUpdatedAts.push(currentWarState.updatedAt.toISOString());
      return {
        ...currentWarState,
        updatedAt: new Date(currentWarState.updatedAt.getTime()),
      };
    });
    prismaMock.currentWar.updateMany.mockImplementation(async ({ data }) => {
      currentWarState.channelId = String(data.channelId ?? "mail-channel-1");
      currentWarState.matchType = String(data.matchType ?? currentWarState.matchType);
      currentWarState.inferredMatchType = Boolean(data.inferredMatchType);
      currentWarState.outcome = data.outcome ?? currentWarState.outcome;
      currentWarState.updatedAt = new Date(
        currentWarState.updatedAt.getTime() + 1000,
      );
      return { count: 1 };
    });
    const sentMessage = {
      id: "sent-concurrent",
      delete: vi.fn().mockResolvedValue(undefined),
      edit: vi.fn().mockResolvedValue(undefined),
      embeds: [],
    };
    const sendStarted = createDeferred<void>();
    const sendRelease = createDeferred<typeof sentMessage>();
    const send = vi.fn().mockImplementation(() => {
      sendStarted.resolve();
      return sendRelease.promise;
    });
    const oldMessageEdit = vi.fn().mockResolvedValue(undefined);
    const oldChannel = {
      id: "old-channel",
      isTextBased: () => true,
      messages: {
        fetch: vi.fn().mockResolvedValue({
          id: "old-message",
          edit: oldMessageEdit,
          embeds: [],
        }),
      },
    };
    const mailChannel = {
      id: "mail-channel-1",
      isTextBased: () => true,
      send,
      messages: { fetch: vi.fn() },
    };
    prismaMock.trackedClan.findUnique.mockResolvedValue({ mailConfig: null });
    prismaMock.trackedClan.update.mockResolvedValue({});
    pointsSyncMock.getCurrentSyncForClan.mockResolvedValue(null);
    pointsSyncMock.markConfirmedByClanMail.mockResolvedValue(undefined);
    lifecycleMock.getLifecycleForWar.mockResolvedValue({
      status: "POSTED",
      channelId: "old-channel",
      messageId: "old-message",
    });
    let claimAcquired = false;
    lifecycleMock.acquireSendClaim.mockImplementation(async () => {
      if (claimAcquired) {
        return { result: "already_in_flight" as const };
      }
      claimAcquired = true;
      return { result: "acquired" as const };
    });
    repWorkActivityMock.recordMailSent.mockResolvedValue(undefined);
    const interactionOne = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });
    const interactionTwo = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });
    interactionOne.client.channels.fetch = vi
      .fn()
      .mockImplementation(async (channelId: string) =>
        channelId === "old-channel" ? oldChannel : mailChannel,
      );
    interactionTwo.client.channels.fetch = vi
      .fn()
      .mockImplementation(async (channelId: string) =>
        channelId === "old-channel" ? oldChannel : mailChannel,
      );

    const firstRun = handleFwaMailConfirmButton(interactionOne as any);
    await sendStarted.promise;
    const secondRun = handleFwaMailConfirmButton(interactionTwo as any);
    sendRelease.resolve(sentMessage);
    await Promise.all([firstRun, secondRun]);

    expect(rereadUpdatedAts).toEqual([
      "2026-07-12T15:24:26.000Z",
      "2026-07-12T15:24:27.000Z",
      "2026-07-12T15:24:27.000Z",
    ]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(prisma.currentWar.updateMany).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.acquireSendClaim).toHaveBeenCalledTimes(2);
    expect(lifecycleMock.finalizeSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.releaseSendClaim).not.toHaveBeenCalled();
    expect(repWorkActivityMock.recordMailSent).toHaveBeenCalledTimes(1);
    expect(pointsSyncMock.markConfirmedByClanMail).toHaveBeenCalledTimes(1);
    expect(prismaMock.trackedClanGuildConfig.upsert).toHaveBeenCalledTimes(1);
    expect(oldMessageEdit).toHaveBeenCalledTimes(1);
    expect(sentMessage.edit).not.toHaveBeenCalled();
    expect(interactionOne.followUp).toHaveBeenCalledTimes(1);
    expect(interactionTwo.followUp).not.toHaveBeenCalled();
    expect(interactionTwo.editReply).toHaveBeenLastCalledWith({
      content: "War mail is already being sent for this war.",
      embeds: [],
      components: [],
    });
  });

  it("omits matchType from the guarded update when the rendered match is UNKNOWN", async () => {
    const previewKey = await seedConfirmPayloadAndRenderer({
      rendered: buildRenderedMail({
        matchType: "UNKNOWN",
        expectedOutcome: "UNKNOWN",
      }),
    });
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.trackedClan.findUnique.mockResolvedValueOnce({
      mailConfig: null,
    });
    prismaMock.trackedClan.update.mockResolvedValueOnce({});
    pointsSyncMock.getCurrentSyncForClan.mockResolvedValueOnce(null);
    pointsSyncMock.markConfirmedByClanMail.mockResolvedValueOnce(undefined);
    lifecycleMock.getLifecycleForWar.mockResolvedValueOnce(null);
    repWorkActivityMock.recordMailSent.mockResolvedValueOnce(undefined);
    const sentMessage = {
      id: "sent-unknown",
      delete: vi.fn().mockResolvedValue(undefined),
    };
    const send = vi.fn().mockResolvedValue(sentMessage);
    const interaction = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });

    await handleFwaMailConfirmButton(interaction as any);

    const updateCall = prismaMock.currentWar.updateMany.mock.calls[0]?.[0] as
      | { data?: Record<string, unknown> }
      | undefined;
    expect(updateCall?.data).toMatchObject({
      channelId: "mail-channel-1",
      inferredMatchType: true,
      outcome: null,
      updatedAt: expect.any(Date),
    });
    expect(updateCall?.data).not.toHaveProperty("matchType");
    expect(sentMessage.delete).not.toHaveBeenCalled();
    expect(prisma.currentWar.update).not.toHaveBeenCalled();
    expect(prisma.currentWar.upsert).not.toHaveBeenCalled();
    expect(lifecycleMock.acquireSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.finalizeSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.releaseSendClaim).not.toHaveBeenCalled();
    expect(
      lifecycleMock.acquireSendClaim.mock.invocationCallOrder[0],
    ).toBeLessThan(prisma.currentWar.updateMany.mock.invocationCallOrder[0]);
    expect(repWorkActivityMock.recordMailSent).toHaveBeenCalledTimes(1);
    expect(pointsSyncMock.markConfirmedByClanMail).toHaveBeenCalledTimes(1);
    expect(prismaMock.trackedClanGuildConfig.upsert).toHaveBeenCalledTimes(1);
    expect(pollSpy).not.toHaveBeenCalled();
    expect(refreshBattleDayPostsSpy).not.toHaveBeenCalled();
    expect(refreshNotifySpy).toHaveBeenCalledTimes(1);
    expect(globalThis.setInterval).toHaveBeenCalledTimes(1);
    const acquireCall = lifecycleMock.acquireSendClaim.mock.calls[0]?.[0] as
      | { sendKey?: string }
      | undefined;
    expect(acquireCall?.sendKey).toBe(
      buildFwaMailSendClaimKeyForTest({
        guildId: "guild-1",
        clanTag: "R80L8VYG",
        warId: 1000110,
        warStartTime: new Date("2026-07-12T15:22:26.000Z"),
        opponentTag: "2LYPLQQUC",
        revision: {
          warId: "1000110",
          opponentTag: "2LYPLQQUC",
          matchType: "UNKNOWN",
          expectedOutcome: null,
        },
      }),
    );
  });

  it("fails closed during final confirmation when FWA expected outcome is unresolved", async () => {
    const previewKey = await seedConfirmPayloadAndRenderer({
      rendered: buildRenderedMail({
        matchType: "FWA",
        expectedOutcome: "UNKNOWN",
        mailBlockedReason:
          "FWA expected outcome is unresolved. Wait for sync parity evidence before sending mail.",
      }),
    });
    const send = vi.fn();
    const interaction = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });

    await handleFwaMailConfirmButton(interaction as any);

    expect(send).not.toHaveBeenCalled();
    expect(lifecycleMock.acquireSendClaim).not.toHaveBeenCalled();
    expect(lifecycleMock.finalizeSendClaim).not.toHaveBeenCalled();
    expect(lifecycleMock.releaseSendClaim).not.toHaveBeenCalled();
    expect(prismaMock.currentWar.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.currentWar.update).not.toHaveBeenCalled();
    expect(prismaMock.currentWar.upsert).not.toHaveBeenCalled();
    expect(pointsSyncMock.markConfirmedByClanMail).not.toHaveBeenCalled();
    expect(prismaMock.trackedClan.update).not.toHaveBeenCalled();
    expect(repWorkActivityMock.recordMailSent).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenLastCalledWith({
      content:
        "Cannot send mail: :warning: FWA expected outcome is unresolved. Wait for sync parity evidence before sending mail.",
      embeds: [],
      components: expect.any(Array),
    });
  });

  it("uses bare opponent tags in the guarded update and posts the pinging confirmation", async () => {
    const previewKey = await seedConfirmPayloadAndRenderer({
      currentWarRow: buildCurrentWarRow({ opponentTag: "2LYPLQQUC" }),
    });
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.trackedClan.findUnique.mockResolvedValueOnce({
      mailConfig: null,
    });
    prismaMock.trackedClan.update.mockResolvedValueOnce({});
    pointsSyncMock.getCurrentSyncForClan.mockResolvedValueOnce(null);
    pointsSyncMock.markConfirmedByClanMail.mockResolvedValueOnce(undefined);
    lifecycleMock.getLifecycleForWar.mockResolvedValueOnce(null);
    repWorkActivityMock.recordMailSent.mockResolvedValueOnce(undefined);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const sentMessage = {
      id: "sent-1",
      delete: vi.fn().mockResolvedValue(undefined),
    };
    const send = vi.fn().mockResolvedValue(sentMessage);
    const interaction = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });

    await handleFwaMailConfirmButton(interaction as any);

    const pingSendPayload = send.mock.calls[0]?.[0] as
      | {
          content?: string;
          allowedMentions?: { roles?: string[] } | undefined;
          embeds?: unknown[];
          components?: unknown[];
        }
      | undefined;
    expect(pingSendPayload?.content ?? "").toContain("<@&123456789>");
    expect(pingSendPayload?.allowedMentions).toEqual({ roles: ["123456789"] });
    expect(pingSendPayload?.embeds?.[0]).toEqual(expect.any(EmbedBuilder));
    expect(pingSendPayload?.components).toEqual(expect.any(Array));
    expect(
      prisma.currentWar.updateMany.mock.invocationCallOrder[0],
    ).toBeLessThan(send.mock.invocationCallOrder[0]);
    expect(
      lifecycleMock.acquireSendClaim.mock.invocationCallOrder[0],
    ).toBeLessThan(prisma.currentWar.updateMany.mock.invocationCallOrder[0]);
    expect(prisma.currentWar.updateMany).toHaveBeenCalledWith({
      where: {
        guildId: "guild-1",
        clanTag: "#R80L8VYG",
        warId: 1000110,
        startTime: new Date("2026-07-12T15:22:26.000Z"),
        opponentTag: "2LYPLQQUC",
        updatedAt: new Date("2026-07-12T15:24:26.000Z"),
        state: {
          in: ["preparation", "inWar"],
        },
      },
      data: {
        channelId: "mail-channel-1",
        matchType: "FWA",
        inferredMatchType: false,
        outcome: "WIN",
        opponentTag: "#2LYPLQQUC",
        updatedAt: expect.any(Date),
      },
    });
    expect(prisma.currentWar.update).not.toHaveBeenCalled();
    expect(prisma.currentWar.upsert).not.toHaveBeenCalled();
    expect(lifecycleMock.acquireSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.finalizeSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.releaseSendClaim).not.toHaveBeenCalled();
    expect(repWorkActivityMock.recordMailSent).toHaveBeenCalledTimes(1);
    expect(pointsSyncMock.markConfirmedByClanMail).toHaveBeenCalledTimes(1);
    expect(prismaMock.trackedClanGuildConfig.upsert).toHaveBeenCalledTimes(1);
    expect(
      lifecycleMock.finalizeSendClaim.mock.invocationCallOrder[0],
    ).toBeLessThan(repWorkActivityMock.recordMailSent.mock.invocationCallOrder[0]);
    expect(
      lifecycleMock.finalizeSendClaim.mock.invocationCallOrder[0],
    ).toBeLessThan(pointsSyncMock.markConfirmedByClanMail.mock.invocationCallOrder[0]);
    expect(
      lifecycleMock.finalizeSendClaim.mock.invocationCallOrder[0],
    ).toBeLessThan(prismaMock.trackedClanGuildConfig.upsert.mock.invocationCallOrder[0]);
    expect(refreshNotifySpy).toHaveBeenCalledTimes(1);
    expect(globalThis.setInterval).toHaveBeenCalledTimes(1);
    expect(sentMessage.delete).not.toHaveBeenCalled();
    expect(interaction.deleteReply).toHaveBeenCalledTimes(1);
    expect(interaction.followUp).toHaveBeenCalledTimes(1);
    const acquireCall = lifecycleMock.acquireSendClaim.mock.calls[0]?.[0] as
      | { sendKey?: string }
      | undefined;
    expect(acquireCall?.sendKey).toBe(
      buildFwaMailSendClaimKeyForTest({
        guildId: "guild-1",
        clanTag: "R80L8VYG",
        warId: 1000110,
        warStartTime: new Date("2026-07-12T15:22:26.000Z"),
        opponentTag: "2LYPLQQUC",
        revision: {
          warId: "1000110",
          opponentTag: "2LYPLQQUC",
          matchType: "FWA",
          expectedOutcome: "WIN",
        },
      }),
    );
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[fwa-mail] event=pre_send_guard guild=guild-1 clan=#R80L8VYG war_id=1000110 war_start=2026-07-12T15:22:26.000Z opponent=#2LYPLQQUC stored_opponent_tag_form=bare result=owned reason=exact_identity initial_update_count=1 interaction_channel_id=command-channel-1 interaction_user_id=owner-1",
      ),
    );
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[fwa-mail] event=mail_posted guild=guild-1 clan=#R80L8VYG war_id=1000110 war_start=2026-07-12T15:22:26.000Z opponent=#2LYPLQQUC mail_channel_id=mail-channel-1 message_id=sent-1 interaction_channel_id=command-channel-1 interaction_user_id=owner-1 ping_role=yes result=posted",
      ),
    );
  });

  it("sends without pinging on the no-ping confirmation path", async () => {
    const previewKey = "preview-no-ping";
    setFwaMailPreviewPayloadForTest(previewKey, {
      userId: "owner-1",
      guildId: "guild-1",
      tag: "R80L8VYG",
      revisionOverride: null,
    });
    prismaMock.currentWar.findUnique.mockResolvedValueOnce(buildCurrentWarRow());
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.trackedClan.findUnique.mockResolvedValueOnce({
      mailConfig: null,
    });
    prismaMock.trackedClan.update.mockResolvedValueOnce({});
    pointsSyncMock.getCurrentSyncForClan.mockResolvedValueOnce(null);
    pointsSyncMock.markConfirmedByClanMail.mockResolvedValueOnce(undefined);
    lifecycleMock.getLifecycleForWar.mockResolvedValueOnce(null);
    repWorkActivityMock.recordMailSent.mockResolvedValueOnce(undefined);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const sentMessage = {
      id: "sent-2",
      delete: vi.fn().mockResolvedValue(undefined),
    };
    const send = vi.fn().mockResolvedValue(sentMessage);
    const interaction = createInteraction({
      customId: buildFwaMailConfirmNoPingCustomId("owner-1", previewKey),
      send,
    });

    await handleFwaMailConfirmNoPingButton(interaction as any);

    const noPingPayload = send.mock.calls[0]?.[0] as
      | {
          content?: string;
          allowedMentions?: { roles?: string[] } | undefined;
          embeds?: unknown[];
          components?: unknown[];
        }
      | undefined;
    expect(noPingPayload?.content ?? "").not.toContain("<@&123456789>");
    expect(noPingPayload?.allowedMentions).toBeUndefined();
    expect(noPingPayload?.embeds?.[0]).toEqual(expect.any(EmbedBuilder));
    expect(noPingPayload?.components).toEqual(expect.any(Array));
    expect(
      prisma.currentWar.updateMany.mock.invocationCallOrder[0],
    ).toBeLessThan(send.mock.invocationCallOrder[0]);
    expect(
      send.mock.invocationCallOrder[0],
    ).toBeLessThan(lifecycleMock.finalizeSendClaim.mock.invocationCallOrder[0]);
    expect(prisma.currentWar.updateMany).toHaveBeenCalledWith({
      where: {
        guildId: "guild-1",
        clanTag: "#R80L8VYG",
        warId: 1000110,
        startTime: new Date("2026-07-12T15:22:26.000Z"),
        opponentTag: "#2LYPLQQUC",
        updatedAt: new Date("2026-07-12T15:24:26.000Z"),
        state: {
          in: ["preparation", "inWar"],
        },
      },
      data: {
        channelId: "mail-channel-1",
        matchType: "FWA",
        inferredMatchType: false,
        outcome: "WIN",
        opponentTag: "#2LYPLQQUC",
        updatedAt: expect.any(Date),
      },
    });
    expect(prisma.currentWar.update).not.toHaveBeenCalled();
    expect(prisma.currentWar.upsert).not.toHaveBeenCalled();
    expect(lifecycleMock.acquireSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.finalizeSendClaim).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.releaseSendClaim).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledTimes(1);
    const followUpContent = String(
      (interaction.followUp.mock.calls[0]?.[0] as { content?: string } | undefined)
        ?.content ?? "",
    );
    expect(followUpContent).toContain("without ping");
    expect(
      lifecycleMock.finalizeSendClaim.mock.invocationCallOrder[0],
    ).toBeLessThan(prismaMock.trackedClanGuildConfig.upsert.mock.invocationCallOrder[0]);
    const noPingAcquireCall = lifecycleMock.acquireSendClaim.mock.calls[0]?.[0] as
      | { sendKey?: string }
      | undefined;
    expect(noPingAcquireCall?.sendKey).toBe(
      buildFwaMailSendClaimKeyForTest({
        guildId: "guild-1",
        clanTag: "R80L8VYG",
        warId: 1000110,
        warStartTime: new Date("2026-07-12T15:22:26.000Z"),
        opponentTag: "2LYPLQQUC",
        revision: {
          warId: "1000110",
          opponentTag: "2LYPLQQUC",
          matchType: "FWA",
          expectedOutcome: "WIN",
        },
      }),
    );
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[fwa-mail] event=pre_send_guard guild=guild-1 clan=#R80L8VYG war_id=1000110 war_start=2026-07-12T15:22:26.000Z opponent=#2LYPLQQUC stored_opponent_tag_form=canonical result=owned reason=exact_identity initial_update_count=1 interaction_channel_id=command-channel-1 interaction_user_id=owner-1",
      ),
    );
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "[fwa-mail] event=mail_posted guild=guild-1 clan=#R80L8VYG war_id=1000110 war_start=2026-07-12T15:22:26.000Z opponent=#2LYPLQQUC mail_channel_id=mail-channel-1 message_id=sent-2 interaction_channel_id=command-channel-1 interaction_user_id=owner-1 ping_role=no result=posted",
      ),
    );
  });

  it("seeds identity on create only for match confirmation", () => {
    const identityPatch = {
      sameWar: true,
      patch: {
        state: "preparation",
        prepStartTime: new Date("2026-07-11T15:22:26.000Z"),
        startTime: new Date("2026-07-12T15:22:26.000Z"),
        endTime: new Date("2026-07-13T15:22:26.000Z"),
        opponentTag: "2LYPLQQUC",
        opponentName: "Opponent",
        clanName: "Rocky Road",
        warId: 1000110,
        updatedAt: new Date("2026-07-12T15:24:26.000Z"),
      },
    } as const;
    const upsertInput = buildFwaMatchTypeConfirmationUpsertInputForTest({
      guildId: "guild-1",
      channelId: "command-channel-1",
      tag: "R80L8VYG",
      matchType: "MM",
      expectedOutcome: null,
      identityPatch,
    });

    expect(upsertInput.where).toEqual({
      clanTag_guildId: {
        guildId: "guild-1",
        clanTag: "#R80L8VYG",
      },
    });
    expect(upsertInput.create).toEqual(
      expect.objectContaining({
        guildId: "guild-1",
        clanTag: "#R80L8VYG",
        channelId: "command-channel-1",
        notify: false,
        matchType: "MM",
        inferredMatchType: false,
        outcome: null,
        state: "preparation",
        prepStartTime: new Date("2026-07-11T15:22:26.000Z"),
        startTime: new Date("2026-07-12T15:22:26.000Z"),
        endTime: new Date("2026-07-13T15:22:26.000Z"),
        opponentTag: "#2LYPLQQUC",
        opponentName: "Opponent",
        clanName: "Rocky Road",
        warId: 1000110,
      }),
    );
    expect(upsertInput.update).toEqual({
      matchType: "MM",
      inferredMatchType: false,
      outcome: null,
      updatedAt: expect.any(Date),
    });
  });

  it("derives a deterministic send key from the canonical active-war revision", () => {
    const base = buildFwaMailSendClaimKeyForTest({
      guildId: "guild-1",
      clanTag: "R80L8VYG",
      warId: 1000110,
      warStartTime: new Date("2026-07-12T15:22:26.000Z"),
      opponentTag: "2LYPLQQUC",
      revision: {
        warId: "1000110",
        opponentTag: "2LYPLQQUC",
        matchType: "FWA",
        expectedOutcome: "WIN",
      },
    });
    const same = buildFwaMailSendClaimKeyForTest({
      guildId: "guild-1",
      clanTag: "R80L8VYG",
      warId: 1000110,
      warStartTime: new Date("2026-07-12T15:22:26.000Z"),
      opponentTag: "2LYPLQQUC",
      revision: {
        warId: "1000110",
        opponentTag: "2LYPLQQUC",
        matchType: "FWA",
        expectedOutcome: "WIN",
      },
    });
    const different = buildFwaMailSendClaimKeyForTest({
      guildId: "guild-1",
      clanTag: "R80L8VYG",
      warId: 1000110,
      warStartTime: new Date("2026-07-12T15:22:26.000Z"),
      opponentTag: "2LYPLQQUC",
      revision: {
        warId: "1000110",
        opponentTag: "2LYPLQQUC",
        matchType: "FWA",
        expectedOutcome: "LOSE",
      },
    });

    expect(base).toBe(same);
    expect(base).not.toBe(different);
    expect(base).toMatch(/^wml:[0-9a-f]{64}$/);
  });

  it("defers before slow permission I/O and renders the selected outcome into the preview", async () => {
    const previewKey = "outcome-preview-key";
    setFwaMailPreviewPayloadForTest(previewKey, {
      userId: "owner-1",
      guildId: "guild-1",
      tag: "R80L8VYG",
      revisionOverride: null,
    });
    const unresolved = buildRenderedMail({
      expectedOutcome: "UNKNOWN",
      mailBlockedReason:
        "FWA expected outcome is unresolved. Wait for sync parity evidence before sending mail.",
    });
    unresolved.mailRevisionDecision.confirmedRevisionBaseline = null;
    unresolved.mailRevisionDecision.liveRevisionFields = {
      warId: "1000110",
      opponentTag: "2LYPLQQUC",
      matchType: "FWA",
      expectedOutcome: "UNKNOWN",
    };
    const selected = buildRenderedMail({ expectedOutcome: "WIN" });
    confirmRuntimeRenderSpy
      .mockReset()
      .mockResolvedValueOnce(unresolved)
      .mockResolvedValueOnce(selected);

    const permissionDeferred = createDeferred<boolean>();
    const permissionSpy = vi
      .spyOn(CommandPermissionService.prototype, "canUseAnyTarget")
      .mockReturnValue(permissionDeferred.promise as any);
    const interaction = createInteraction({
      customId: buildFwaMailOutcomeSelectionCustomId({
        userId: "owner-1",
        key: previewKey,
        outcome: "WIN",
      }),
      send: vi.fn(),
    });

    const pending = handleFwaMailOutcomeSelectionButton(interaction);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(interaction.deferUpdate).toHaveBeenCalledTimes(1);
    expect(permissionSpy).toHaveBeenCalled();
    expect(interaction.reply).not.toHaveBeenCalled();

    permissionDeferred.resolve(true);
    await pending;

    expect(interaction.editReply).toHaveBeenCalled();
    expect(interaction.update).toBeUndefined();
    expect(confirmRuntimeRenderSpy).toHaveBeenCalledTimes(2);
  });

  it("denies mail-preview outcome selection through the existing mail-send permission policy", async () => {
    vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget").mockResolvedValue(
      false,
    );
    const interaction = createInteraction({
      customId: buildFwaMailOutcomeSelectionCustomId({
        userId: "owner-1",
        key: "permission-preview-key",
        outcome: "LOSE",
      }),
      send: vi.fn(),
    });

    await handleFwaMailOutcomeSelectionButton(interaction);

    expect(interaction.deferUpdate).toHaveBeenCalledTimes(1);
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ ephemeral: true }),
    );
  });

  it("denies match-card manual outcome selection through the same policy", async () => {
    setFwaMatchCopyPayloadForTest("match-outcome-key", {
      userId: "owner-1",
      guildId: "guild-1",
      includePostButton: false,
      currentScope: "single",
      currentTag: "R80L8VYG",
      allianceView: {} as any,
      allianceViewIsScoped: true,
      revisionDraftByTag: {},
      singleViews: {
        R80L8VYG: {
          matchTypeCurrent: "FWA",
          inferredMatchType: false,
          effectiveRevisionFields: {
            warId: "1000110",
            opponentTag: "2LYPLQQUC",
            matchType: "FWA",
            expectedOutcome: "UNKNOWN",
          },
        },
      } as any,
    } as any);
    vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget").mockResolvedValue(
      false,
    );
    const interaction = createInteraction({
      customId: buildOutcomeActionCustomId({
        userId: "owner-1",
        key: "match-outcome-key",
        tag: "R80L8VYG",
        currentOutcome: "WIN",
      }),
      send: vi.fn(),
    });

    await handleFwaOutcomeActionButton(interaction);

    expect(interaction.deferUpdate).toHaveBeenCalledTimes(1);
    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ ephemeral: true }),
    );
  });

  it("uses the keyed newer explicit view when an older inferred view is open", async () => {
    const buildView = (inferredMatchType: boolean) => ({
      matchTypeCurrent: "FWA",
      inferredMatchType,
      effectiveRevisionFields: {
        warId: "1000110",
        opponentTag: "2LYPLQQUC",
        matchType: "FWA",
        expectedOutcome: "UNKNOWN",
      },
    });
    const basePayload = {
      userId: "owner-1",
      guildId: "guild-1",
      includePostButton: false,
      currentScope: "single",
      currentTag: "R80L8VYG",
      allianceView: {} as any,
      allianceViewIsScoped: true,
      revisionDraftByTag: {},
    };
    setFwaMatchCopyPayloadForTest("older-inferred", {
      ...basePayload,
      singleViews: { R80L8VYG: buildView(true) },
    } as any);
    setFwaMatchCopyPayloadForTest("newer-explicit", {
      ...basePayload,
      singleViews: { R80L8VYG: buildView(false) },
    } as any);
    vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget").mockResolvedValue(
      false,
    );

    const interaction = createInteraction({
      customId: buildOutcomeActionCustomId({
        userId: "owner-1",
        key: "newer-explicit",
        tag: "R80L8VYG",
        currentOutcome: "WIN",
      }),
      send: vi.fn(),
    });

    await handleFwaOutcomeActionButton(interaction);

    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        ephemeral: true,
        content: expect.stringContaining("permission"),
      }),
    );
    expect(interaction.followUp).not.toHaveBeenCalledWith(
      expect.objectContaining({
        content: "Confirm the FWA match type before selecting an outcome.",
      }),
    );
  });

  it("resolves a keyed manual outcome action against its originating view", () => {
    const buildView = (inferredMatchType: boolean) => ({
      matchTypeCurrent: "FWA",
      inferredMatchType,
      effectiveRevisionFields: {
        warId: "1000110",
        opponentTag: "2LYPLQQUC",
        matchType: "FWA",
        expectedOutcome: "UNKNOWN",
      },
    });
    const basePayload = {
      userId: "owner-1",
      guildId: "guild-1",
      includePostButton: false,
      currentScope: "single",
      currentTag: "R80L8VYG",
      allianceView: {} as any,
      allianceViewIsScoped: true,
      revisionDraftByTag: {},
    };
    setFwaMatchCopyPayloadForTest("older-inferred", {
      ...basePayload,
      singleViews: { R80L8VYG: buildView(true) },
    } as any);
    setFwaMatchCopyPayloadForTest("newer-explicit", {
      ...basePayload,
      singleViews: { R80L8VYG: buildView(false) },
    } as any);

    const parsed = parseOutcomeActionCustomId(
      buildOutcomeActionCustomId({
        userId: "owner-1",
        key: "newer-explicit",
        tag: "R80L8VYG",
        currentOutcome: "WIN",
      }),
    );
    expect(parsed).toEqual({
      userId: "owner-1",
      key: "newer-explicit",
      tag: "R80L8VYG",
      currentOutcome: "WIN",
    });
    expect(resolveFwaOutcomeActionTargetForTest(parsed as any)?.key).toBe(
      "newer-explicit",
    );
    expect(
      resolveFwaOutcomeActionTargetForTest(parsed as any)?.view.inferredMatchType,
    ).toBe(false);
  });

  it("scopes Reverse Outcome drafts to the newer confirmed view", () => {
    const olderView = {
      matchTypeCurrent: "FWA",
      inferredMatchType: true,
      effectiveRevisionFields: {
        warId: "1000110",
        opponentTag: "2LYPLQQUC",
        matchType: "FWA",
        expectedOutcome: "UNKNOWN",
      },
    };
    const newerView = {
      matchTypeCurrent: "FWA",
      inferredMatchType: false,
      outcomeAction: {
        tag: "R80L8VYG",
        currentOutcome: "WIN" as const,
      },
      confirmedRevisionBaseline: {
        warId: "1000110",
        opponentTag: "2LYPLQQUC",
        matchType: "FWA" as const,
        expectedOutcome: "UNKNOWN" as const,
      },
      effectiveRevisionFields: {
        warId: "1000110",
        opponentTag: "2LYPLQQUC",
        matchType: "FWA" as const,
        expectedOutcome: "WIN" as const,
      },
    };
    const basePayload = {
      userId: "owner-1",
      guildId: "guild-1",
      includePostButton: false,
      currentScope: "single" as const,
      currentTag: "R80L8VYG",
      allianceView: {
        embed: new EmbedBuilder(),
        copyText: "",
      },
      allianceViewIsScoped: true,
      revisionDraftByTag: {},
    };
    const olderPayload = {
      ...basePayload,
      singleViews: { R80L8VYG: olderView },
    } as any;
    const newerPayload = {
      ...basePayload,
      singleViews: { R80L8VYG: newerView },
    } as any;
    setFwaMatchCopyPayloadForTest("older-inferred", olderPayload);
    setFwaMatchCopyPayloadForTest("newer-confirmed", newerPayload);

    const reverseButton = buildFwaMatchCopyComponentsForTest(
      newerPayload,
      "owner-1",
      "newer-confirmed",
      "embed",
    )
      .flatMap((row: any) => row.toJSON().components ?? [])
      .find((component: any) => component.label === "Reverse Outcome");
    const parsed = parseOutcomeActionCustomId(reverseButton.custom_id);
    const target = resolveFwaOutcomeActionTargetForTest(parsed as any);
    const nextDraft = buildDraftFromOutcomeToggleForTest({
      view: target!.view,
      currentOutcome: parsed!.currentOutcome,
    });

    expect(parsed).toEqual({
      userId: "owner-1",
      key: "newer-confirmed",
      tag: "R80L8VYG",
      currentOutcome: "WIN",
    });
    expect(target?.key).toBe("newer-confirmed");
    expect(nextDraft?.expectedOutcome).toBe("LOSE");
    expect(olderPayload.revisionDraftByTag).toEqual({});
    expect({
      ...newerPayload.revisionDraftByTag,
      R80L8VYG: nextDraft,
    }).toEqual({ R80L8VYG: expect.objectContaining({ expectedOutcome: "LOSE" }) });
  });

  it("keeps legacy Reverse Outcome IDs parseable without a payload key", () => {
    expect(
      parseOutcomeActionCustomId(
        buildOutcomeActionCustomId({
          userId: "owner-1",
          tag: "R80L8VYG",
          currentOutcome: "WIN",
        }),
      ),
    ).toEqual({
      userId: "owner-1",
      tag: "R80L8VYG",
      currentOutcome: "WIN",
    });
  });

  it("defers the initial Send Mail interaction before slow permission checks", async () => {
    const permissionDeferred = createDeferred<boolean>();
    const permissionSpy = vi
      .spyOn(CommandPermissionService.prototype, "canUseAnyTarget")
      .mockReturnValue(permissionDeferred.promise as any);
    const interaction = createInteraction({
      customId: buildFwaMatchSendMailCustomId(
        "owner-1",
        "send-entry-key",
        "R80L8VYG",
      ),
      send: vi.fn(),
    });

    const pending = handleFwaMatchSendMailButton(interaction);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(interaction.deferUpdate).toHaveBeenCalledTimes(1);
    expect(permissionSpy).toHaveBeenCalled();

    permissionDeferred.resolve(false);
    await pending;
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ ephemeral: true }),
    );
  });

  it("final-sends a manual FWA outcome revision with stale points evidence", async () => {
    const previewKey = "manual-final-key";
    const manualDraft = {
      warId: "1000110",
      opponentTag: "2LYPLQQUC",
      matchType: "FWA" as const,
      expectedOutcome: "WIN" as const,
    };
    setFwaMailPreviewPayloadForTest(previewKey, {
      userId: "owner-1",
      guildId: "guild-1",
      tag: "R80L8VYG",
      revisionOverride: manualDraft,
    });
    confirmRuntimeRenderSpy.mockResolvedValueOnce(
      buildRenderedMail({ expectedOutcome: "WIN" }),
    );
    prismaMock.currentWar.findUnique.mockResolvedValueOnce(buildCurrentWarRow());
    prismaMock.currentWar.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.trackedClan.findUnique.mockResolvedValueOnce({ mailConfig: null });
    prismaMock.trackedClan.update.mockResolvedValueOnce({});
    pointsSyncMock.getCurrentSyncForClan.mockResolvedValueOnce(null);
    pointsSyncMock.markConfirmedByClanMail.mockResolvedValueOnce(undefined);
    lifecycleMock.getLifecycleForWar.mockResolvedValueOnce(null);
    repWorkActivityMock.recordMailSent.mockResolvedValueOnce(undefined);
    const send = vi.fn().mockResolvedValue({
      id: "manual-sent",
      delete: vi.fn().mockResolvedValue(undefined),
    });
    const interaction = createInteraction({
      customId: buildFwaMailConfirmCustomId("owner-1", previewKey),
      send,
    });

    await handleFwaMailConfirmButton(interaction);

    expect(send).toHaveBeenCalledTimes(1);
    expect(lifecycleMock.acquireSendClaim).toHaveBeenCalledTimes(1);
    expect(pointsSyncMock.markConfirmedByClanMail).toHaveBeenCalledTimes(1);
    expect(prismaMock.currentWar.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ outcome: "WIN" }),
      }),
    );
  });
});

describe("match-state buttons are bound to the displayed war", () => {
  const TAG = "R80L8VYG";
  const liveWar = {
    state: "preparation",
    preparationStartTime: "20260711T152226.000Z",
    startTime: "20260712T152226.000Z",
    endTime: "20260713T152226.000Z",
    clan: { name: "Rocky Road" },
    opponent: { tag: "#2LYPLQQUC", name: "Opponent" },
  };
  const displayedWar = toCurrentWarIdentity(liveWar.startTime, liveWar.opponent.tag)!;
  const displayedToken = encodeCurrentWarToken(displayedWar)!;
  const displayedRow = () =>
    buildCurrentWarRow({ matchType: null, inferredMatchType: true, outcome: null });
  const otherWarRow = () =>
    buildCurrentWarRow({
      warId: 1000100,
      state: "inWar",
      startTime: new Date("2026-07-10T15:22:26.000Z"),
      opponentTag: "#OLDOPP",
      matchType: null,
      outcome: null,
    });

  let storedRow: any;
  let pollClanSpy: any;
  let liveSpy: any;

  const buttons = [
    [
      "match type confirmation",
      handleFwaMatchTypeActionButton,
      (warToken: string | null) =>
        buildMatchTypeActionCustomId({ userId: "owner-1", tag: TAG, targetType: "BL", warToken }),
      "BL",
    ],
    [
      "sync data",
      handleFwaMatchSyncActionButton,
      (warToken: string | null) =>
        buildMatchSyncActionCustomId({ userId: "owner-1", key: "bound-key", tag: TAG, warToken }),
      "FWA",
    ],
  ] as const;

  function setView(warToken: string | null) {
    setFwaMatchCopyPayloadForTest("bound-key", {
      userId: "owner-1",
      guildId: "guild-1",
      includePostButton: false,
      currentScope: "single",
      currentTag: TAG,
      allianceView: { embed: new EmbedBuilder(), copyText: "" },
      allianceViewIsScoped: true,
      revisionDraftByTag: {},
      singleViews: {
        [TAG]: {
          embed: new EmbedBuilder(),
          copyText: "",
          warToken,
          matchTypeCurrent: "FWA",
          inferredMatchType: true,
          syncAction: {
            tag: TAG,
            siteMatchType: "FWA",
            siteOutcome: "WIN",
            siteFwaPoints: 5,
            siteOpponentFwaPoints: 4,
            siteSyncNumber: 100,
          },
        },
      },
    });
  }

  async function click(handler: any, customId: string) {
    const interaction = createInteraction({ customId, send: vi.fn() });
    // The view rebuild after a successful save needs services not provided here.
    await handler(interaction).catch(() => undefined);
    return interaction;
  }

  function expectDeclined(interaction: any, text: string) {
    const messages = [
      ...interaction.followUp.mock.calls,
      ...interaction.reply.mock.calls,
    ].map(([message]: any) => message.content);
    expect(messages.join(" | ")).toContain(text);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("GUILD_ID", "guild-1");
    vi.stubEnv("COC_API_TOKEN", "test-token");
    clearFwaMatchCopyPayloadsForTest();
    setView(displayedToken);
    storedRow = displayedRow();
    prismaMock.currentWar.findUnique.mockImplementation(async () =>
      storedRow ? { ...storedRow } : null,
    );
    prismaMock.currentWar.createMany.mockImplementation(async ({ data }: any) => {
      if (storedRow) return { count: 0 };
      storedRow = { ...data[0] };
      return { count: 1 };
    });
    // Applies the identity condition the way the database would.
    prismaMock.currentWar.updateMany.mockImplementation(async ({ where, data }: any) => {
      const matches =
        storedRow?.startTime?.getTime() === where.startTime.getTime() &&
        where.opponentTag.in.includes(storedRow.opponentTag);
      if (matches) storedRow = { ...storedRow, ...data };
      return { count: matches ? 1 : 0 };
    });
    (prismaMock as any).$transaction = vi.fn(async (work: any) => work(prismaMock));
    liveSpy = vi.spyOn(CoCService.prototype, "getCurrentWar").mockResolvedValue(liveWar as any);
    pollClanSpy = vi
      .spyOn(WarEventLogService.prototype, "pollClan")
      .mockResolvedValue({ processed: true, warEnded: false } as any);
  });

  afterEach(() => {
    clearFwaMatchCopyPayloadsForTest();
    delete (prismaMock as any).$transaction;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each(buttons)("saves %s for the displayed war without touching its identity", async (_n, handler, id, matchType) => {
    await click(handler, id(displayedToken));

    expect(storedRow.matchType).toBe(matchType);
    expect(pollClanSpy).not.toHaveBeenCalled();
    const [{ data }] = prismaMock.currentWar.updateMany.mock.calls[0] as any;
    for (const field of ["opponentTag", "startTime", "state", "warId"]) {
      expect(data).not.toHaveProperty(field);
    }
  });

  it.each(buttons)("creates a missing row for %s with the displayed identity", async (_n, handler, id, matchType) => {
    storedRow = null;

    await click(handler, id(displayedToken));

    expect(storedRow.matchType).toBe(matchType);
    expect(storedRow.startTime).toEqual(displayedWar.startTime);
  });

  it.each(buttons)("rejects a stale %s button after a war rollover", async (_n, handler, id) => {
    const staleToken = encodeCurrentWarToken(
      toCurrentWarIdentity(otherWarRow().startTime, "#OLDOPP"),
    )!;
    setView(staleToken);

    const interaction = await click(handler, id(staleToken));

    expectDeclined(interaction, "not for the current war");
    expect(prismaMock.currentWar.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.currentWar.createMany).not.toHaveBeenCalled();
  });

  it.each(buttons)("rejects a %s button older than the cached view", async (_n, handler, id) => {
    const interaction = await click(handler, id("abc-OLDOPP"));

    expectDeclined(interaction, "not for the current war");
    expect(prismaMock.currentWar.updateMany).not.toHaveBeenCalled();
  });

  it.each(buttons)("rejects a %s button that carries no war", async (_n, handler, id) => {
    const interaction = await click(handler, id(null));

    expectDeclined(interaction, "not for the current war");
    expect(prismaMock.currentWar.updateMany).not.toHaveBeenCalled();
  });

  it.each(buttons)("declines %s when the live lookup fails and the row is another war", async (_n, handler, id) => {
    liveSpy.mockRejectedValue(new Error("unavailable"));
    storedRow = otherWarRow();

    const interaction = await click(handler, id(displayedToken));

    expectDeclined(interaction, "could not confirm");
    expect(prismaMock.currentWar.updateMany).not.toHaveBeenCalled();
  });

  it.each(buttons)("declines %s when the live lookup fails and there is no row", async (_n, handler, id) => {
    liveSpy.mockRejectedValue(new Error("unavailable"));
    storedRow = null;

    const interaction = await click(handler, id(displayedToken));

    expectDeclined(interaction, "could not confirm");
    expect(prismaMock.currentWar.createMany).not.toHaveBeenCalled();
  });

  it.each(buttons)("saves %s without a live lookup when the row is the displayed war", async (_n, handler, id, matchType) => {
    liveSpy.mockRejectedValue(new Error("unavailable"));

    await click(handler, id(displayedToken));

    expect(storedRow.matchType).toBe(matchType);
  });

  it.each(buttons)("saves nothing for %s when the poller rolls over before the write", async (_n, handler, id) => {
    prismaMock.currentWar.createMany.mockImplementation(async () => {
      storedRow = otherWarRow();
      return { count: 0 };
    });

    const interaction = await click(handler, id(displayedToken));

    expectDeclined(interaction, "not for the current war");
    expect(storedRow).toEqual(otherWarRow());
  });

  it.each(buttons)("saves %s once the poller has advanced a lagging row", async (_n, handler, id, matchType) => {
    storedRow = otherWarRow();
    pollClanSpy.mockImplementation(async () => {
      storedRow = displayedRow();
      return { processed: true, warEnded: false };
    });

    await click(handler, id(displayedToken));

    expect(pollClanSpy).toHaveBeenCalledWith(
      expect.objectContaining({ guildId: "guild-1", clanTag: TAG }),
    );
    expect(storedRow.matchType).toBe(matchType);
  });

  it.each(buttons)("declines %s when the poller cannot advance the row", async (_n, handler, id) => {
    storedRow = otherWarRow();

    const interaction = await click(handler, id(displayedToken));

    expectDeclined(interaction, "has not finished switching");
    expect(prismaMock.currentWar.updateMany).not.toHaveBeenCalled();
  });
});
