import { PrismaClient } from "@prisma/client";
import { ChannelType } from "discord.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createReleaseDraft,
  claimReleaseDraftNotification,
  deliverReleaseNoteOnce,
  deferReleaseDraft,
  fenceInterruptedReleaseDelivery,
  finishReleaseDraftNotification,
  prepareWeeklyReleaseDraft,
  publishReleaseDraft,
  reconcileReleaseNoteCrosspost,
  reconcileReleaseNoteDelivery,
  recordReleaseActivationSummary,
} from "../src/services/ReleaseAnnouncementService";
import { syncVerifiedAutomaticProductionDeployments } from "../src/services/ReleaseNoteAutomaticIntakeService";
import { assertDisposableDatabaseUrl } from "./helpers/disposableDatabase";

const url = process.env.RELEASE_NOTE_PG_TEST_URL;
if (url) {
  assertDisposableDatabaseUrl(url, "release_note_test");
  process.env.DATABASE_URL = url;
}
const suite = url ? describe : describe.skip;
const db = new PrismaClient({ datasources: { db: { url: url ?? "postgresql://unused:unused@127.0.0.1:1/unused" } } });

suite("release announcements on disposable PostgreSQL", () => {
  beforeAll(async () => {
    process.env.DUSK_PLATFORM_OWNER_ID = "release-note-test-owner";
    process.env.DUSK_RELEASE_ANNOUNCEMENTS_ENABLED = "true";
    process.env.DUSK_RELEASE_ANNOUNCEMENT_CHANNEL_ID = "12345678901234567";
    process.env.DUSK_RELEASE_ANNOUNCEMENT_GUILD_ID = "12345678901234568";
    await db.$queryRaw`SELECT 1`;
  });
  afterAll(async () => { await db.$disconnect(); });

  it("imports one exact successful automatic deployment and creates a private weekly draft from its curated shipped notes", async () => {
    const now = new Date();
    const completedAt = new Date(now.getTime() - 60_000);
    const runId = String(Date.now());
    const sha = "e".repeat(40);
    await db.releaseNoteVerifiedActivationCursor.upsert({
      where: { source: "automatic-production-deployment" },
      create: { source: "automatic-production-deployment", firstSeenAt: new Date(now.getTime() - 5 * 60_000) },
      update: { firstSeenAt: new Date(now.getTime() - 5 * 60_000) },
    });
    const run = {
      id: Number(runId), run_attempt: 1,
      path: ".github/workflows/auto-deploy-prod.yml",
      event: "push", head_branch: "main", head_sha: sha, status: "completed", conclusion: "success",
      updated_at: completedAt.toISOString(),
      html_url: `https://github.com/tonykslee/ClashCookies/actions/runs/${runId}`,
    };
    const fetchImpl = async (input: RequestInfo | URL) => {
      if (String(input).includes("/actions/workflows/")) {
        return { status: 200, data: { total_count: 1, workflow_runs: [run] } };
      }
      if (String(input).includes("/attempts/")) {
        return { status: 200, data: { total_count: 1, jobs: [{
          id: 7001, run_id: run.id, run_attempt: run.run_attempt, name: "release", head_sha: run.head_sha,
          status: "completed", conclusion: "success", steps: [{ name: "Deploy the promoted revision", status: "completed", conclusion: "success" }],
        }] } };
      }
      return { status: 200, data: [{
        number: 50001,
        html_url: "https://github.com/tonykslee/ClashCookies/pull/50001",
        merged_at: completedAt.toISOString(), merge_commit_sha: sha, base: { ref: "main" },
        body: "## Highlights\n- Leaders can review shipped changes in one private weekly draft.\n\n## Full changelog\n- abc123 implementation details",
      }] };
    };
    const syncInput = {
      now,
      env: { DUSK_RELEASE_ANNOUNCEMENTS_ENABLED: "true", DUSK_PLATFORM_OWNER_ID: "release-note-test-owner" } as NodeJS.ProcessEnv,
      fetchImpl: fetchImpl as unknown as (url: string) => Promise<{ status: number; data: unknown }>,
    };
    const concurrentSyncs = await Promise.all([
      syncVerifiedAutomaticProductionDeployments(syncInput),
      syncVerifiedAutomaticProductionDeployments(syncInput),
    ]);
    expect(concurrentSyncs.reduce((total, result) => total + result.imported, 0)).toBe(1);
    expect(concurrentSyncs.every((result) => result.pendingCopy === 0)).toBe(true);
    await expect(syncVerifiedAutomaticProductionDeployments(syncInput)).resolves.toMatchObject({ status: "current", imported: 0 });
    expect(await db.releaseNoteVerifiedActivation.count({ where: { workflowRunId: runId, workflowRunAttempt: 1 } })).toBe(1);
    const activation = await db.releaseNoteVerifiedActivation.findUniqueOrThrow({ where: { workflowRunId_workflowRunAttempt: { workflowRunId: runId, workflowRunAttempt: 1 } } });
    expect(activation.productionSha).toBe(sha);
    expect(activation.verifiedAt).toEqual(completedAt);
    expect(activation.verificationEvidence).toContain(`/attempts/1`);
    expect(activation.curatedHighlights).toBe("- Leaders can review shipped changes in one private weekly draft.");
    expect(activation.ownerDiscordUserId).toBe("release-note-test-owner");
    const scheduleKey = `America/Los_Angeles:auto-${runId}`;
    const prepared = await Promise.all([
      prepareWeeklyReleaseDraft({ userId: "release-note-test-owner", scheduleKey, now }),
      prepareWeeklyReleaseDraft({ userId: "release-note-test-owner", scheduleKey, now }),
    ]);
    expect(prepared.map((result) => result.status).sort()).toEqual(["created", "existing"]);
    const draftId = prepared[0]?.status === "created" || prepared[0]?.status === "existing" ? prepared[0].draft.id : null;
    expect(prepared[1]?.status === "created" || prepared[1]?.status === "existing" ? prepared[1].draft.id : null).toBe(draftId);
    if (!draftId) return;
    const draft = await db.releaseNoteDraft.findUniqueOrThrow({ where: { id: draftId } });
    expect(draft.body).toBe("- Leaders can review shipped changes in one private weekly draft.");
    expect(await db.releaseNoteVerifiedActivation.count({ where: { id: activation.id, weeklyDraftId: draftId } })).toBe(1);
    await publishReleaseDraft({ userId: "release-note-test-owner", draftId, expectedRevision: 1, channelId: "12345678901234567" });
  });

  it("enforces immutable public records and serializes duplicate publish and delivery operations", async () => {
    const suffix = Date.now().toString() + "-" + Math.random().toString(16).slice(2);
    const draft = await createReleaseDraft({
      userId: "release-note-test-owner",
      activationId: "integration-" + suffix,
      productionSha: "a".repeat(40),
      verifiedAt: new Date(Date.now() - 60_000),
      verificationEvidence: "isolated integration fixture, not production evidence",
      title: "Synthetic release",
      body: "Synthetic user-facing copy with mentions blocked.",
    });
    const publish = () => publishReleaseDraft({ userId: "release-note-test-owner", draftId: draft.id, expectedRevision: 1, channelId: "12345678901234567" });
    const results = await Promise.allSettled([publish(), publish()]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    const publicNote = results.find((result) => result.status === "fulfilled")!.status === "fulfilled"
      ? (results.find((result) => result.status === "fulfilled") as PromiseFulfilledResult<Awaited<ReturnType<typeof publish>>>).value
      : undefined;
    expect(publicNote).toBeDefined();
    expect(await db.publicReleaseNote.count({ where: { draftId: draft.id } })).toBe(1);
    await expect(db.publicReleaseNote.update({ where: { id: publicNote!.id }, data: { body: "mutated" } })).rejects.toThrow(/immutable/);

    let sends = 0;
    let crossposts = 0;
    const message = { id: "98765432101234567", flags: { has: () => false }, crosspost: async () => { crossposts += 1; return message; } };
    const channel = {
      type: ChannelType.GuildAnnouncement,
      guildId: "12345678901234568",
      isTextBased: () => true,
      send: async (payload: { embeds: Array<{ data: { description?: string } }>; allowedMentions: { parse: string[] } }) => {
        sends += 1;
        expect(payload.embeds[0].data.description?.length).toBeLessThanOrEqual(4096);
        expect(payload.allowedMentions.parse).toEqual([]);
        await new Promise((resolve) => setTimeout(resolve, 10));
        return message;
      },
      messages: { fetch: async () => message },
    };
    const client = { channels: { fetch: async () => channel } } as never;
    await Promise.all([
      deliverReleaseNoteOnce({ client, publicReleaseNoteId: publicNote!.id, channelId: "12345678901234567" }),
      deliverReleaseNoteOnce({ client, publicReleaseNoteId: publicNote!.id, channelId: "12345678901234567" }),
    ]);
    expect(sends).toBe(1);
    expect(crossposts).toBe(1);
    const persisted = await db.releaseNoteDiscordDelivery.findUniqueOrThrow({ where: { publicReleaseNoteId: publicNote!.id } });
    expect(persisted.status).toBe("SENT");
    expect(persisted.messageId).toBe(message.id);
    expect(persisted.crosspostStatus).toBe("SENT");
  });

  it("deduplicates weekly drafts and preserves deferred owner edits across repeated checks", async () => {
    const suffix = Date.now().toString();
    const scheduleStart = new Date(Date.now() + 60_000);
    const minute = 60_000;
    const week = 7 * 24 * 60 * minute;
    const scheduleKey = `America/New_York:weekly-${suffix}`;
    const empty = await prepareWeeklyReleaseDraft({ userId: "release-note-test-owner", scheduleKey: `empty-${suffix}`, now: scheduleStart });
    expect(empty.status).toBe("empty");
    await recordReleaseActivationSummary({
      userId: "release-note-test-owner", activationId: `weekly-source-${suffix}`, productionSha: "b".repeat(40),
      verifiedAt: new Date("2026-12-22T14:00:00Z"), verificationEvidence: "synthetic owner-attested test receipt", summary: "Added a synthetic roster preview.",
    });
    const concurrentCallCount = 16;
    const outcomes = await Promise.all(Array.from({ length: concurrentCallCount }, () =>
      prepareWeeklyReleaseDraft({ userId: "release-note-test-owner", scheduleKey, now: scheduleStart }),
    ));
    const drafts = outcomes.flatMap((result) => "draft" in result ? [result.draft] : []);
    expect(drafts, `Concurrent results: ${outcomes.map((result) => result.status).join(", ")}`).toHaveLength(concurrentCallCount);
    expect(new Set(drafts.map((draft) => draft.id)).size).toBe(1);
    const weeklyDraft = drafts[0]!;
    expect(await db.releaseNoteDraft.count({ where: { weeklyScheduleKey: scheduleKey } })).toBe(1);
    expect(await db.releaseNoteActivationSummary.count({ where: { weeklyDraftId: weeklyDraft.id } })).toBe(1);
    const notificationClaims = await Promise.all([
      claimReleaseDraftNotification({ userId: "release-note-test-owner", draftId: weeklyDraft.id, revision: 1, now: new Date(scheduleStart.getTime() + minute) }),
      claimReleaseDraftNotification({ userId: "release-note-test-owner", draftId: weeklyDraft.id, revision: 1, now: new Date(scheduleStart.getTime() + minute) }),
    ]);
    expect(notificationClaims.filter(Boolean)).toHaveLength(1);
    await finishReleaseDraftNotification({ draftId: weeklyDraft.id, token: notificationClaims.find(Boolean)!, outcome: "unknown" });
    expect(await claimReleaseDraftNotification({ userId: "release-note-test-owner", draftId: weeklyDraft.id, revision: 1, now: new Date(scheduleStart.getTime() + 2 * minute) })).toBeNull();
    const edited = await deferReleaseDraft({ userId: "release-note-test-owner", draftId: weeklyDraft.id, expectedRevision: 1, until: new Date(scheduleStart.getTime() + week) });
    await recordReleaseActivationSummary({
      userId: "release-note-test-owner", activationId: `weekly-source-later-${suffix}`, productionSha: "c".repeat(40),
      verifiedAt: new Date(Date.now() - 5_000), verificationEvidence: "synthetic owner-attested test receipt", summary: "A later synthetic change.",
    });
    const beforeDefer = await prepareWeeklyReleaseDraft({ userId: "release-note-test-owner", scheduleKey, now: new Date(scheduleStart.getTime() + week - minute) });
    expect(beforeDefer.status).toBe("deferred");
    const afterDefer = await prepareWeeklyReleaseDraft({ userId: "release-note-test-owner", scheduleKey, now: new Date(scheduleStart.getTime() + week + minute) });
    expect(afterDefer.status).toBe("existing");
    expect(afterDefer.draft?.body).toBe(edited.body);
    const dueNotification = await claimReleaseDraftNotification({ userId: "release-note-test-owner", draftId: weeklyDraft.id, revision: edited.revision, now: new Date(scheduleStart.getTime() + week + minute) });
    expect(dueNotification).toBeTruthy();
    await finishReleaseDraftNotification({ draftId: weeklyDraft.id, token: dueNotification!, outcome: "sent" });
    const published = await publishReleaseDraft({ userId: "release-note-test-owner", draftId: weeklyDraft.id, expectedRevision: edited.revision, channelId: "12345678901234567" });
    await expect(prepareWeeklyReleaseDraft({ userId: "release-note-test-owner", scheduleKey, now: new Date(scheduleStart.getTime() + week + 2 * minute) })).resolves.toEqual({ status: "already-covered" });
    expect(published.draftId).toBe(weeklyDraft.id);
  });

  it("fences late source-send and crosspost completions, then adopts only the current exact attempt", async () => {
    const suffix = Date.now().toString();
    const makePublished = async (name: string) => {
      const draft = await createReleaseDraft({ userId: "release-note-test-owner", activationId: `${name}-${suffix}`, productionSha: "d".repeat(40), verifiedAt: new Date(Date.now() - 1000), verificationEvidence: "synthetic receipt", title: "Synthetic race", body: "Synthetic race copy" });
      return publishReleaseDraft({ userId: "release-note-test-owner", draftId: draft.id, expectedRevision: 1, channelId: "12345678901234567" });
    };

    const sourceRelease = await makePublished("late-source");
    const sourceMessageId = `${Date.now()}1111`;
    const sourceMessage = {
      id: sourceMessageId, author: { id: "release-test-bot" },
      embeds: [{ title: "Synthetic race", description: "Synthetic race copy", footer: { text: `Production release ${"d".repeat(40)}` } }],
      flags: { has: () => false }, crosspost: async () => sourceMessage,
    };
    let finishSend: (message: typeof sourceMessage) => void = () => undefined;
    let enteredSend: () => void = () => undefined;
    const sourceStarted = new Promise<void>((resolve) => { enteredSend = resolve; });
    const sourcePending = new Promise<typeof sourceMessage>((resolve) => { finishSend = resolve; });
    const sourceChannel = {
      type: ChannelType.GuildAnnouncement, guildId: "12345678901234568", isTextBased: () => true,
      send: async () => { enteredSend(); return sourcePending; }, messages: { fetch: async () => sourceMessage },
    };
    const client = { user: { id: "release-test-bot" }, channels: { fetch: async () => sourceChannel } } as never;
    const sourceAttempt = deliverReleaseNoteOnce({ client, publicReleaseNoteId: sourceRelease.id, channelId: "12345678901234567" });
    await sourceStarted;
    const claimedSource = await db.releaseNoteDiscordDelivery.findUniqueOrThrow({ where: { publicReleaseNoteId: sourceRelease.id } });
    const sourceFence = await fenceInterruptedReleaseDelivery({ userId: "release-note-test-owner", publicReleaseNoteId: sourceRelease.id, expectedAttemptToken: claimedSource.claimToken! });
    finishSend(sourceMessage);
    await expect(sourceAttempt).resolves.toMatchObject({ status: "send-attempt-fenced", messageId: sourceMessageId });
    let sourceState = await db.releaseNoteDiscordDelivery.findUniqueOrThrow({ where: { publicReleaseNoteId: sourceRelease.id } });
    expect(sourceState.status).toBe("UNKNOWN");
    expect(sourceState.messageId).toBeNull();
    await reconcileReleaseNoteDelivery({ client, userId: "release-note-test-owner", publicReleaseNoteId: sourceRelease.id, outcome: "message-found", messageId: sourceMessageId, expectedAttemptToken: sourceFence.attemptToken });
    sourceState = await db.releaseNoteDiscordDelivery.findUniqueOrThrow({ where: { publicReleaseNoteId: sourceRelease.id } });
    expect(sourceState.status).toBe("SENT");
    expect(sourceState.messageId).toBe(sourceMessageId);

    const crosspostRelease = await makePublished("late-crosspost");
    const crosspostMessageId = `${Date.now()}2222`;
    let wasCrossposted = false;
    const crosspostMessage = {
      id: crosspostMessageId, flags: { has: () => wasCrossposted },
      crosspost: async () => { enteredCrosspost(); return await crosspostPending; },
    };
    let finishCrosspost: () => void = () => undefined;
    let enteredCrosspost: () => void = () => undefined;
    const crosspostStarted = new Promise<void>((resolve) => { enteredCrosspost = resolve; });
    const crosspostPending = new Promise<typeof crosspostMessage>((resolve) => { finishCrosspost = () => { wasCrossposted = true; resolve(crosspostMessage); }; });
    const crosspostChannel = {
      type: ChannelType.GuildAnnouncement, guildId: "12345678901234568", isTextBased: () => true,
      send: async () => crosspostMessage, messages: { fetch: async () => crosspostMessage },
    };
    const crosspostAttempt = deliverReleaseNoteOnce({ client: { user: { id: "release-test-bot" }, channels: { fetch: async () => crosspostChannel } } as never, publicReleaseNoteId: crosspostRelease.id, channelId: "12345678901234567" });
    await crosspostStarted;
    const claimedCrosspost = await db.releaseNoteDiscordDelivery.findUniqueOrThrow({ where: { publicReleaseNoteId: crosspostRelease.id } });
    const crosspostFence = await fenceInterruptedReleaseDelivery({ userId: "release-note-test-owner", publicReleaseNoteId: crosspostRelease.id, expectedAttemptToken: claimedCrosspost.claimToken! });
    finishCrosspost();
    await expect(crosspostAttempt).resolves.toMatchObject({ status: "crosspost-attempt-fenced", messageId: crosspostMessageId });
    const reconciled = await reconcileReleaseNoteCrosspost({ client: { channels: { fetch: async () => crosspostChannel } } as never, userId: "release-note-test-owner", publicReleaseNoteId: crosspostRelease.id, expectedAttemptToken: crosspostFence.attemptToken });
    expect(reconciled.status).toBe("already-crossposted");
    const crosspostState = await db.releaseNoteDiscordDelivery.findUniqueOrThrow({ where: { publicReleaseNoteId: crosspostRelease.id } });
    expect(crosspostState.crosspostStatus).toBe("SENT");
  });
});
