import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FwaBasesChecklistReminderCandidate } from "../src/services/fwa/basesChecklistReminderService";

const plannerMocks = vi.hoisted(() => ({
  findPending: vi.fn(),
  buildContent: vi.fn((..._args: unknown[]) => "REMINDER CONTENT"),
  resolveRepRole: vi.fn(),
}));

vi.mock("../src/services/TrackedClanRepRoleSyncService", () => ({
  resolveRepRoleNotificationTarget: plannerMocks.resolveRepRole,
}));

const carryoverMock = vi.hoisted(() => ({
  resolve: vi.fn(),
}));

vi.mock("../src/services/fwa/FwaBasesCarryoverService", () => ({
  resolveFwaBasesCheckDecision: carryoverMock.resolve,
}));

const dozzleLogMock = vi.hoisted(() => ({
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
}));

const pollingModeMock = vi.hoisted(() => ({
  isMirrorPollingMode: vi.fn(() => false),
  resolveRuntimeEnvironment: vi.fn(() => "test"),
}));

vi.mock("../src/helper/dozzleLogger", () => ({
  dozzleLog: dozzleLogMock,
}));

vi.mock("../src/services/PollingModeService", () => pollingModeMock);

vi.mock("../src/services/fwa/basesChecklistReminderService", () => ({
  findPendingFwaBasesChecklistReminderCandidates: plannerMocks.findPending,
  buildFwaBasesChecklistReminderContent: plannerMocks.buildContent,
}));

const prismaMock = vi.hoisted(() => ({
  trackedMessage: {
    create: vi.fn(),
    findUnique: vi.fn(),
  },
  trackedClan: {
    findFirst: vi.fn(),
  },
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

import { TrackedMessageService, trackedMessageService } from "../src/services/TrackedMessageService";

type ClientLike = {
  channels: {
    fetch: ReturnType<typeof vi.fn>;
  };
};

function makeCandidate(overrides: Partial<FwaBasesChecklistReminderCandidate> = {}): FwaBasesChecklistReminderCandidate {
  return {
    guildId: "guild-1",
    clanTag: "#ABC",
    clanName: "Alpha Clan",
    clanShortName: "Alpha",
    repRoleId: "role-1",
    matchType: "BL",
    destinationChannelId: "channel-1",
    destinationChannelKind: "leader",
    reminderMessageId: "fwa_match_checklist_bases_reminder|guild=guild-1|clan=#ABC|war=1001|opponent=OPP1|start=2026-05-26T18:00:00.000Z|bucket=3",
    warId: 1001,
    opponentTag: "#OPP1",
    prepStartTime: new Date("2026-05-26T12:00:00.000Z"),
    endTime: new Date("2026-05-27T18:00:00.000Z"),
    battleDayStart: new Date("2026-05-26T18:00:00.000Z"),
    dueBucketHours: 3,
    remainingBucketHours: [1],
    ...overrides,
  };
}

function makeClient(input?: {
  channel?: unknown;
  fetchError?: Error;
}): {
  client: ClientLike;
  send: ReturnType<typeof vi.fn>;
} {
  const send = vi.fn().mockResolvedValue({ id: "sent-1" });
  const channel =
    input?.channel ??
    {
      guildId: "guild-1",
      isTextBased: () => true,
      send,
    };
  const client: ClientLike = {
    channels: {
      fetch: vi.fn(async () => {
        if (input?.fetchError) throw input.fetchError;
        return channel as any;
      }),
    },
  };
  return { client, send };
}

async function createScheduler(client: ClientLike) {
  const { FwaBasesChecklistReminderSchedulerService } = await import(
    "../src/services/fwa/basesChecklistReminderSchedulerService"
  );
  return new FwaBasesChecklistReminderSchedulerService(client as any);
}

describe("FwaBasesChecklistReminderSchedulerService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    plannerMocks.findPending.mockResolvedValue([]);
    plannerMocks.buildContent.mockReturnValue("REMINDER CONTENT");
    plannerMocks.resolveRepRole.mockImplementation(async (_c: unknown, input: { repRoleId: string | null }) =>
      input.repRoleId
        ? { ok: true, roleId: input.repRoleId }
        : { ok: false, reason: "rep_role_not_configured" },
    );
    carryoverMock.resolve.mockImplementation(async (_war: unknown, completion: unknown) =>
      completion ? { status: "confirmed", rosterDigest: null } : { status: "not_eligible", reason: "test", rosterDigest: null },
    );
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#ABC",
      name: "Alpha Clan",
      leaderChannelId: "channel-1",
    });
    vi.spyOn(trackedMessageService, "resolveLatestActiveSyncPost").mockResolvedValue(null as any);
    vi.spyOn(trackedMessageService, "findLatestActiveFwaBaseSwapTrackedMessageForClan").mockResolvedValue(null as any);
    vi.spyOn(trackedMessageService, "findLatestActiveFwaMatchChecklistBasesCompletionForClan").mockResolvedValue(
      null as any,
    );
    vi.spyOn(trackedMessageService, "claimFwaBasesChecklistReminderMarker").mockResolvedValue(true as any);
    vi.spyOn(trackedMessageService, "releaseFwaBasesChecklistReminderMarker").mockResolvedValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends one reminder to the configured channel with role mentions enabled", async () => {
    plannerMocks.findPending.mockResolvedValue([makeCandidate()]);
    const { client, send } = makeClient();
    const scheduler = await createScheduler(client);

    const counts = await scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime());

    expect(counts).toEqual({
      evaluated: 1,
      sent: 1,
      deduped: 0,
      skipped: 0,
      failed: 0,
    });
    expect(client.channels.fetch).toHaveBeenCalledWith("channel-1");
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "REMINDER CONTENT",
        allowedMentions: { roles: ["role-1"], parse: [] },
      }),
    );
    expect(dozzleLogMock.info).toHaveBeenCalledWith(
      expect.stringContaining("bucketHours=3"),
    );
    expect(dozzleLogMock.info).toHaveBeenCalledWith(
      expect.stringContaining("destinationChannelId=channel-1"),
    );
    expect(trackedMessageService.claimFwaBasesChecklistReminderMarker).toHaveBeenCalledWith(
      expect.objectContaining({
        guildId: "guild-1",
        clanTag: "#ABC",
        bucketHours: 3,
      }),
    );
    expect(
      trackedMessageService.findLatestActiveFwaMatchChecklistBasesCompletionForClan,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        guildId: "guild-1",
        clanTag: "#ABC",
        warId: 1001,
        opponentTag: "#OPP1",
      }),
    );
  });

  it.each([
    ["another guild", "guild-2"],
    ["unknown guild", null],
  ])("does not send to a destination in an %s", async (_label, guildId) => {
    plannerMocks.findPending.mockResolvedValue([makeCandidate()]);
    const send = vi.fn().mockResolvedValue({ id: "must-not-send" });
    const { client } = makeClient({
      channel: { guildId, isTextBased: () => true, send } as any,
    });
    const scheduler = await createScheduler(client);

    const counts = await scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime());

    expect(counts.skipped).toBe(1);
    expect(counts.sent).toBe(0);
    expect(send).not.toHaveBeenCalled();
    expect(trackedMessageService.releaseFwaBasesChecklistReminderMarker).toHaveBeenCalledTimes(1);
    expect(plannerMocks.resolveRepRole).not.toHaveBeenCalled();
  });

  it("rechecks eligibility after role validation: confirmation or carryover during validation suppresses the send", async () => {
    for (const status of ["confirmed", "carried_forward"]) {
      vi.clearAllMocks();
      plannerMocks.buildContent.mockReturnValue("REMINDER CONTENT");
      plannerMocks.findPending.mockResolvedValue([makeCandidate()]);
      let validating = false;
      carryoverMock.resolve.mockImplementation(async () =>
        validating
          ? { status, rosterDigest: null }
          : { status: "not_eligible", reason: "test", rosterDigest: null },
      );
      plannerMocks.resolveRepRole.mockImplementation(async () => {
        validating = true;
        return { ok: true, roleId: "role-1" };
      });
      const { client, send } = makeClient();
      const scheduler = await createScheduler(client);
      const counts = await scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime());
      expect(counts).toMatchObject({ sent: 0, skipped: 1 });
      expect(send).not.toHaveBeenCalled();
      expect(trackedMessageService.releaseFwaBasesChecklistReminderMarker).toHaveBeenCalledTimes(1);
    }
  });

  it("validates the destination channel and guild when resolving the ping role", async () => {
    plannerMocks.findPending.mockResolvedValue([makeCandidate()]);
    const channel = { isTextBased: () => true, send: vi.fn().mockResolvedValue({ id: "s" }), guildId: "guild-1" };
    const { client } = makeClient({ channel });
    const scheduler = await createScheduler(client);
    await scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime());
    expect(plannerMocks.resolveRepRole).toHaveBeenCalledWith(
      client,
      expect.objectContaining({ guildId: "guild-1", channel }),
    );
  });

  it("allows only the scoped clan rep role in the reminder send payload", async () => {
    plannerMocks.findPending.mockResolvedValue([makeCandidate({
      repRoleId: "scoped-rep-role",
      destinationChannelId: "scoped-alert-channel",
    })]);
    const { client, send } = makeClient();
    const scheduler = await createScheduler(client);

    await scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime());

    expect(client.channels.fetch).toHaveBeenCalledWith("scoped-alert-channel");
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      allowedMentions: { roles: ["scoped-rep-role"], parse: [] },
    }));
  });

  it("sends without any ping and logs the reason when the rep role is unavailable", async () => {
    for (const reason of ["role_not_found", "role_conflict", "role_unsafe:managed", "binding_changed", "guild_not_configured"]) {
      vi.clearAllMocks();
      plannerMocks.buildContent.mockReturnValue("REMINDER CONTENT");
      plannerMocks.findPending.mockResolvedValue([makeCandidate({ repRoleId: "role-1" })]);
      plannerMocks.resolveRepRole.mockResolvedValue({ ok: false, reason });
      const { client, send } = makeClient();
      const scheduler = await createScheduler(client);
      const counts = await scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime());
      expect(counts.sent).toBe(1);
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ allowedMentions: { parse: [] } }),
      );
      expect(plannerMocks.buildContent).toHaveBeenCalledWith(
        expect.objectContaining({ pingRoleId: null }),
      );
      expect(dozzleLogMock.warn).toHaveBeenCalledWith(
        expect.stringContaining(`reason=${reason}`),
      );
    }
  });

  it("never pings when no rep role is configured and does not fall back to other roles", async () => {
    plannerMocks.findPending.mockResolvedValue([makeCandidate({ repRoleId: null })]);
    const { client, send } = makeClient();
    const scheduler = await createScheduler(client);
    await scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime());
    expect(plannerMocks.resolveRepRole).toHaveBeenCalledWith(
      client,
      expect.objectContaining({ clanTag: "#ABC", repRoleId: null }),
    );
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ allowedMentions: { parse: [] } }),
    );
    expect(plannerMocks.buildContent).toHaveBeenCalledWith(
      expect.objectContaining({ pingRoleId: null }),
    );
  });

  it("sends without a ping when role validation throws", async () => {
    plannerMocks.findPending.mockResolvedValue([makeCandidate()]);
    plannerMocks.resolveRepRole.mockRejectedValue(new Error("boom"));
    const { client, send } = makeClient();
    const scheduler = await createScheduler(client);
    const counts = await scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime());
    expect(counts.sent).toBe(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ allowedMentions: { parse: [] } }),
    );
  });

  it("skips and never claims a reminder when the shared decision says the base check is carried forward", async () => {
    plannerMocks.findPending.mockResolvedValue([makeCandidate({ matchType: "FWA" })]);
    carryoverMock.resolve.mockResolvedValue({ status: "carried_forward", originWarId: 1, carriedWarCount: 1, rosterDigest: "d" });
    const { client, send } = makeClient();
    const scheduler = await createScheduler(client);

    const counts = await scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime());

    expect(counts).toMatchObject({ sent: 0, skipped: 1 });
    expect(trackedMessageService.claimFwaBasesChecklistReminderMarker).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(carryoverMock.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ guildId: "guild-1", clanTag: "#ABC", warId: 1001, opponentTag: "#OPP1" }),
      null,
    );
  });

  it("releases the claimed marker when carryover becomes eligible after the claim", async () => {
    plannerMocks.findPending.mockResolvedValue([makeCandidate({ matchType: "FWA" })]);
    carryoverMock.resolve
      .mockResolvedValueOnce({ status: "not_eligible", reason: "test", rosterDigest: null })
      .mockResolvedValue({ status: "carried_forward", originWarId: 1, carriedWarCount: 1, rosterDigest: "d" });
    const { client, send } = makeClient();
    const scheduler = await createScheduler(client);

    const counts = await scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime());

    expect(counts).toMatchObject({ sent: 0, skipped: 1 });
    expect(trackedMessageService.releaseFwaBasesChecklistReminderMarker).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });

  it("fails closed and never claims when the shared decision cannot read its evidence", async () => {
    plannerMocks.findPending.mockResolvedValue([makeCandidate({ matchType: "FWA" })]);
    carryoverMock.resolve.mockResolvedValue({ status: "evidence_error", reason: "evidence_read_failed" });
    const { client, send } = makeClient();
    const scheduler = await createScheduler(client);

    const counts = await scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime());

    expect(counts).toMatchObject({ sent: 0, skipped: 1, failed: 1 });
    expect(trackedMessageService.claimFwaBasesChecklistReminderMarker).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("releases the claim and does not send when evidence fails between claim and send", async () => {
    plannerMocks.findPending.mockResolvedValue([makeCandidate({ matchType: "FWA" })]);
    carryoverMock.resolve
      .mockResolvedValueOnce({ status: "not_eligible", reason: "test", rosterDigest: null })
      .mockResolvedValue({ status: "evidence_error", reason: "evidence_read_failed" });
    const { client, send } = makeClient();
    const scheduler = await createScheduler(client);

    const counts = await scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime());

    expect(counts).toMatchObject({ sent: 0, failed: 1 });
    expect(trackedMessageService.releaseFwaBasesChecklistReminderMarker).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });

  it("passes the active completion to the shared decision and still reminds when a confirmed roster gained players", async () => {
    plannerMocks.findPending.mockResolvedValue([makeCandidate({ matchType: "FWA" })]);
    vi.mocked(trackedMessageService.findLatestActiveFwaMatchChecklistBasesCompletionForClan).mockResolvedValue({
      messageId: "completion-1",
      metadata: { checked: true, reviewedRosterTags: ["#PPPP"] },
    } as any);
    carryoverMock.resolve.mockResolvedValue({
      status: "delta_required",
      incoming: [{ playerTag: "#YYYY", position: 3, playerName: "New" }],
      rosterDigest: "d",
      basis: "reviewed_confirmation",
    });
    const { client, send } = makeClient();
    const scheduler = await createScheduler(client);

    await expect(scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime())).resolves.toMatchObject({ sent: 1 });
    expect(carryoverMock.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ guildId: "guild-1" }),
      expect.objectContaining({ messageId: "completion-1" }),
    );
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("still sends the reminder for a delta-required (non-carried) roster", async () => {
    plannerMocks.findPending.mockResolvedValue([makeCandidate({ matchType: "FWA" })]);
    carryoverMock.resolve.mockResolvedValue({ status: "delta_required", incoming: [], rosterDigest: "d", basis: "carried_baseline" });
    const { client, send } = makeClient();
    const scheduler = await createScheduler(client);

    await expect(scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime())).resolves.toMatchObject({ sent: 1 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("holds the reminder without claiming it until the clan's war is reconciled", async () => {
    plannerMocks.findPending.mockResolvedValue([makeCandidate()]);
    const { client, send } = makeClient();
    const scheduler = await createScheduler(client);
    const { warStartupReconciliationGate } = await import(
      "../src/services/WarStartupReconciliationGate"
    );
    warStartupReconciliationGate.arm();
    const nowMs = new Date("2026-05-26T15:00:00.000Z").getTime();

    try {
      await expect(scheduler.runCycle(nowMs)).resolves.toMatchObject({ sent: 0, skipped: 1 });
      expect(trackedMessageService.claimFwaBasesChecklistReminderMarker).not.toHaveBeenCalled();

      warStartupReconciliationGate.markWarReconciled("guild-1", "#ABC");

      await expect(scheduler.runCycle(nowMs)).resolves.toMatchObject({ sent: 1 });
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      warStartupReconciliationGate.reset();
    }
  });

  it("skips sending when the final recheck shows the clan is no longer unchecked", async () => {
    plannerMocks.findPending.mockResolvedValue([makeCandidate()]);
    vi.mocked(trackedMessageService.findLatestActiveFwaMatchChecklistBasesCompletionForClan).mockResolvedValueOnce(
      {
        id: "completion-1",
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: "fwa_match_checklist_bases_completion|guild=guild-1|clan=#ABC|war=1001|opponent=#OPP1|start=2026-05-26T18:00:00.000Z",
        referenceId: "sync-message-1",
        clanTag: "#ABC",
        createdAt: new Date("2026-05-26T14:00:00.000Z"),
        expiresAt: null,
        metadata: {
          kind: "bases_completion",
          createdByUserId: "user-1",
          createdAtIso: "2026-05-26T14:00:00.000Z",
          syncMessageId: null,
          syncReferenceId: null,
          clanTag: "#ABC",
          clanName: "Alpha Clan",
          checked: true,
          warId: 1001,
          opponentTag: "#OPP1",
          warStartTimeIso: "2026-05-26T18:00:00.000Z",
        },
      } as any,
    );
    const { client, send } = makeClient();
    const scheduler = await createScheduler(client);

    const counts = await scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime());

    expect(counts).toEqual({
      evaluated: 1,
      sent: 0,
      deduped: 0,
      skipped: 1,
      failed: 0,
    });
    expect(trackedMessageService.claimFwaBasesChecklistReminderMarker).not.toHaveBeenCalled();
    expect(client.channels.fetch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(dozzleLogMock.info).toHaveBeenCalledWith(
      expect.stringContaining("reason=bases_completion_exists"),
    );
  });

  it("skips a completion written after planning but before delivery", async () => {
    plannerMocks.findPending.mockResolvedValue([makeCandidate()]);
    const completion = {
      messageId: "completion-after-plan",
    } as any;
    vi.mocked(
      trackedMessageService.findLatestActiveFwaMatchChecklistBasesCompletionForClan,
    )
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(completion);
    const { client, send } = makeClient();
    const scheduler = await createScheduler(client);

    const counts = await scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime());

    expect(counts).toEqual({
      evaluated: 1,
      sent: 0,
      deduped: 0,
      skipped: 1,
      failed: 0,
    });
    expect(trackedMessageService.claimFwaBasesChecklistReminderMarker).toHaveBeenCalledTimes(1);
    expect(client.channels.fetch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(dozzleLogMock.info).toHaveBeenCalledWith(
      expect.stringContaining("reason=bases_completion_exists_after_claim"),
    );
    expect(trackedMessageService.releaseFwaBasesChecklistReminderMarker).toHaveBeenCalledTimes(1);
  });

  it("releases a skipped marker so an unchecked correction can be delivered later", async () => {
    plannerMocks.findPending
      .mockResolvedValueOnce([makeCandidate()])
      .mockResolvedValueOnce([makeCandidate()]);
    vi.mocked(trackedMessageService.claimFwaBasesChecklistReminderMarker)
      .mockResolvedValueOnce(true as any)
      .mockResolvedValueOnce(true as any);
    vi.mocked(trackedMessageService.findLatestActiveFwaMatchChecklistBasesCompletionForClan)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ messageId: "completion-after-claim" } as any)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    const { client, send } = makeClient();
    const scheduler = await createScheduler(client);

    await expect(
      scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime()),
    ).resolves.toMatchObject({ sent: 0, skipped: 1 });
    await expect(
      scheduler.runCycle(new Date("2026-05-26T15:00:01.000Z").getTime()),
    ).resolves.toMatchObject({ sent: 1, skipped: 0 });

    expect(trackedMessageService.releaseFwaBasesChecklistReminderMarker).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("fails closed when the final completion lookup cannot read the database", async () => {
    plannerMocks.findPending.mockResolvedValue([makeCandidate()]);
    vi.mocked(trackedMessageService.findLatestActiveFwaMatchChecklistBasesCompletionForClan)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("database unavailable"));
    const { client, send } = makeClient();
    const scheduler = await createScheduler(client);

    const counts = await scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime());

    expect(counts).toEqual({
      evaluated: 1,
      sent: 0,
      deduped: 0,
      skipped: 1,
      failed: 1,
    });
    expect(send).not.toHaveBeenCalled();
    expect(trackedMessageService.releaseFwaBasesChecklistReminderMarker).toHaveBeenCalledTimes(1);
    expect(dozzleLogMock.warn).toHaveBeenCalledWith(
      expect.stringContaining("reason=database_read_failed"),
    );
  });

  it("suppresses a candidate created before a manual completion using the real final lookup", async () => {
    plannerMocks.findPending.mockResolvedValue([makeCandidate({ syncMessageId: null })]);
    const completionMessageId =
      "fwa_match_checklist_bases_completion|guild=guild-1|clan=ABC|war=1001|opponent=OPP1|start=2026-05-26T18:00:00.000Z";
    prismaMock.trackedMessage.findUnique.mockImplementation(async ({ where }: any) =>
      where?.messageId === completionMessageId
        ? {
            id: "completion-1",
            guildId: "guild-1",
            channelId: "channel-1",
            messageId: completionMessageId,
            featureType: "FWA_MATCH_CHECKLIST",
            status: "ACTIVE",
            referenceId: null,
            clanTag: "#ABC",
            createdAt: new Date("2026-05-26T15:01:00.000Z"),
            expiresAt: null,
            metadata: {
              kind: "bases_completion",
              createdByUserId: "user-1",
              createdAtIso: "2026-05-26T15:01:00.000Z",
              clanTag: "#ABC",
              clanName: "Alpha Clan",
              checked: true,
              warId: "1001",
              opponentTag: "OPP1",
              warStartTimeIso: "2026-05-26T18:00:00.000Z",
            },
          }
        : null,
    );
    vi.mocked(trackedMessageService.findLatestActiveFwaMatchChecklistBasesCompletionForClan).mockImplementation(
      (params) => new TrackedMessageService().findLatestActiveFwaMatchChecklistBasesCompletionForClan(params),
    );
    await expect(
      new TrackedMessageService().findLatestActiveFwaMatchChecklistBasesCompletionForClan({
        guildId: "guild-1",
        clanTag: "#ABC",
        warId: 1001,
        opponentTag: "#OPP1",
        warStartTime: new Date("2026-05-26T18:00:00.000Z"),
      }),
    ).resolves.toBeTruthy();
    const { client, send } = makeClient();
    const scheduler = await createScheduler(client);

    const counts = await scheduler.runCycle(new Date("2026-05-26T15:02:00.000Z").getTime());

    expect(counts).toMatchObject({ evaluated: 1, sent: 0, skipped: 1 });
    expect(send).not.toHaveBeenCalled();
    expect(dozzleLogMock.info).toHaveBeenCalledWith(
      expect.stringContaining("reason=bases_completion_exists"),
    );
  });

  it("skips sending when the recheck sees a completed current-scope base-swap for the same sync identity", async () => {
    plannerMocks.findPending.mockResolvedValue([
      makeCandidate({
        syncMessageId: "sync-message-3",
        syncIdentitySource: "expired_sync_post_fallback",
      }),
    ]);
    vi.mocked(trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan).mockResolvedValueOnce({
      id: "base-swap-3",
      guildId: "guild-1",
      channelId: "base-swap-channel-3",
      messageId: "base-swap-message-3",
      referenceId: "sync-message-3",
      clanTag: "#ABC",
      createdAt: new Date("2026-05-26T12:15:00.000Z"),
      expiresAt: new Date("2026-05-27T12:15:00.000Z"),
      status: "COMPLETED",
      metadata: {
        clanName: "Alpha Clan",
        createdByUserId: "user-1",
        createdAtIso: "2026-05-26T12:15:00.000Z",
        syncMessageId: "sync-message-3",
        swapReminder: false,
        entries: [
          {
            position: 1,
            playerTag: "#AAA",
            playerName: "Player One",
            discordUserId: "111",
            townhallLevel: 15,
            section: "war_bases",
            acknowledged: true,
          },
        ],
      },
    } as any);
    const { client, send } = makeClient();
    const scheduler = await createScheduler(client);

    const counts = await scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime());

    expect(counts).toEqual({
      evaluated: 1,
      sent: 0,
      deduped: 0,
      skipped: 1,
      failed: 0,
    });
    expect(trackedMessageService.claimFwaBasesChecklistReminderMarker).not.toHaveBeenCalled();
    expect(client.channels.fetch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(trackedMessageService.resolveLatestActiveSyncPost).not.toHaveBeenCalled();
    expect(trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan).toHaveBeenCalledWith({
      guildId: "guild-1",
      clanTag: "#ABC",
      syncMessageId: "sync-message-3",
    });
    expect(dozzleLogMock.info).toHaveBeenCalledWith(
      expect.stringContaining("reason=base_swap_completed"),
    );
  });

  it("passes current-war identity on the final recheck when no sync identity exists", async () => {
    plannerMocks.findPending.mockResolvedValue([makeCandidate({ syncMessageId: null, syncIdentitySource: "none" })]);
    vi.mocked(trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan).mockResolvedValueOnce({
      status: "ACTIVE",
      messageId: "unscoped-active",
    } as any);
    const { client, send } = makeClient();
    const scheduler = await createScheduler(client);

    const counts = await scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime());

    expect(counts.sent).toBe(0);
    expect(send).not.toHaveBeenCalled();
    expect(trackedMessageService.findLatestActiveFwaBaseSwapTrackedMessageForClan).toHaveBeenCalledWith(
      expect.objectContaining({
        syncMessageId: null,
        currentWar: expect.objectContaining({
          warId: 1001,
          prepStartTime: expect.any(Date),
          endTime: expect.any(Date),
        }),
      }),
    );
  });

  it("counts a deduped marker and skips sending", async () => {
    plannerMocks.findPending.mockResolvedValue([makeCandidate()]);
    vi.mocked(trackedMessageService.claimFwaBasesChecklistReminderMarker).mockResolvedValueOnce(false as any);
    const { client, send } = makeClient();
    const scheduler = await createScheduler(client);

    const counts = await scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime());

    expect(counts).toEqual({
      evaluated: 1,
      sent: 0,
      deduped: 1,
      skipped: 0,
      failed: 0,
    });
    expect(client.channels.fetch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("deduplicates repeated scheduler cycles for the same reminder bucket", async () => {
    plannerMocks.findPending.mockResolvedValue([makeCandidate()]);
    vi.mocked(trackedMessageService.claimFwaBasesChecklistReminderMarker)
      .mockResolvedValueOnce(true as any)
      .mockResolvedValueOnce(false as any);
    const { client, send } = makeClient();
    const scheduler = await createScheduler(client);

    await expect(
      scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime()),
    ).resolves.toMatchObject({ sent: 1 });
    await expect(
      scheduler.runCycle(new Date("2026-05-26T15:00:01.000Z").getTime()),
    ).resolves.toEqual({
      evaluated: 1,
      sent: 0,
      deduped: 1,
      skipped: 0,
      failed: 0,
    });

    expect(send).toHaveBeenCalledTimes(1);
  });

  it("skips MM clans without claiming a reminder marker or sending", async () => {
    plannerMocks.findPending.mockResolvedValue([makeCandidate({ matchType: "MM" })]);
    const { client, send } = makeClient();
    const scheduler = await createScheduler(client);

    const counts = await scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime());

    expect(counts).toEqual({
      evaluated: 1,
      sent: 0,
      deduped: 0,
      skipped: 1,
      failed: 0,
    });
    expect(trackedMessageService.claimFwaBasesChecklistReminderMarker).not.toHaveBeenCalled();
    expect(client.channels.fetch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(dozzleLogMock.info).toHaveBeenCalledWith(
      expect.stringContaining("reason=mm_match_type"),
    );
  });

  it("skips a candidate when no destination channel is configured", async () => {
    plannerMocks.findPending.mockResolvedValue([makeCandidate({ destinationChannelId: null, destinationChannelKind: null })]);
    const { client, send } = makeClient();
    const scheduler = await createScheduler(client);

    const counts = await scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime());

    expect(counts).toEqual({
      evaluated: 1,
      sent: 0,
      deduped: 0,
      skipped: 1,
      failed: 0,
    });
    expect(client.channels.fetch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(dozzleLogMock.warn).toHaveBeenCalledWith(
      expect.stringContaining("reason=missing_channel"),
    );
    expect(dozzleLogMock.warn).toHaveBeenCalledWith(
      expect.stringContaining("bucketHours=3"),
    );
  });

  it("skips a candidate when the configured channel is unavailable", async () => {
    plannerMocks.findPending.mockResolvedValue([makeCandidate()]);
    const { client, send } = makeClient({
      channel: {},
    });
    const scheduler = await createScheduler(client);

    const counts = await scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime());

    expect(counts).toEqual({
      evaluated: 1,
      sent: 0,
      deduped: 0,
      skipped: 1,
      failed: 0,
    });
    expect(send).not.toHaveBeenCalled();
    expect(dozzleLogMock.warn).toHaveBeenCalledWith(
      expect.stringContaining("reason=unavailable_channel"),
    );
    expect(dozzleLogMock.warn).toHaveBeenCalledWith(
      expect.stringContaining("destinationChannelId="),
    );
  });

  it("counts a failed send when Discord rejects the reminder", async () => {
    plannerMocks.findPending.mockResolvedValue([makeCandidate()]);
    const { client, send } = makeClient();
    send.mockRejectedValueOnce({ code: 50013, message: "missing perms" });
    const scheduler = await createScheduler(client);

    const counts = await scheduler.runCycle(new Date("2026-05-26T15:00:00.000Z").getTime());

    expect(counts).toEqual({
      evaluated: 1,
      sent: 0,
      deduped: 0,
      skipped: 0,
      failed: 1,
    });
    expect(dozzleLogMock.error).toHaveBeenCalledWith(
      expect.stringContaining("reason=missing_permissions"),
    );
    expect(dozzleLogMock.error).toHaveBeenCalledWith(
      expect.stringContaining("bucketHours=3"),
    );
  });

  it("skips cycle execution in mirror and staging modes", async () => {
    const { client } = makeClient();
    const scheduler = await createScheduler(client);

    pollingModeMock.isMirrorPollingMode.mockReturnValueOnce(true);
    await expect(scheduler.runCycle()).resolves.toEqual({
      evaluated: 0,
      sent: 0,
      deduped: 0,
      skipped: 0,
      failed: 0,
    });
    expect(plannerMocks.findPending).not.toHaveBeenCalled();

    pollingModeMock.isMirrorPollingMode.mockReturnValueOnce(false);
    pollingModeMock.resolveRuntimeEnvironment.mockReturnValueOnce("staging");
    await expect(scheduler.runCycle()).resolves.toEqual({
      evaluated: 0,
      sent: 0,
      deduped: 0,
      skipped: 0,
      failed: 0,
    });
    expect(plannerMocks.findPending).not.toHaveBeenCalled();
  });

  it("prevents overlapping cycles with an in-flight guard", async () => {
    let resolvePending: ((value: FwaBasesChecklistReminderCandidate[]) => void) | null = null;
    plannerMocks.findPending.mockImplementation(
      () =>
        new Promise<FwaBasesChecklistReminderCandidate[]>((resolve) => {
          resolvePending = resolve;
        }),
    );
    const { client, send } = makeClient();
    const scheduler = await createScheduler(client);

    const firstRun = scheduler.runCycle();
    const secondRun = scheduler.runCycle();

    await expect(secondRun).resolves.toEqual({
      evaluated: 0,
      sent: 0,
      deduped: 0,
      skipped: 0,
      failed: 0,
    });

    resolvePending?.([makeCandidate()]);
    await expect(firstRun).resolves.toMatchObject({ evaluated: 1, sent: 1 });
    expect(send).toHaveBeenCalledTimes(1);
  });
});
