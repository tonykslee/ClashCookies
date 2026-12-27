import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelType } from "discord.js";

const mocks = vi.hoisted(() => ({
  draftCreate: vi.fn(), draftUpdateMany: vi.fn(), draftFindUniqueOrThrow: vi.fn(),
  draftFindFirst: vi.fn(), draftFindUnique: vi.fn(), publicCreate: vi.fn(), publicFindUniqueOrThrow: vi.fn(),
  summaryCreate: vi.fn(), summaryFindMany: vi.fn(), summaryUpdateMany: vi.fn(),
  verifiedFindUnique: vi.fn(), verifiedFindMany: vi.fn(), verifiedUpdateMany: vi.fn(),
  deliveryCreate: vi.fn(), deliveryUpdateMany: vi.fn(), deliveryUpdate: vi.fn(), deliveryFindUniqueOrThrow: vi.fn(), transaction: vi.fn(),
}));

vi.mock("../src/prisma", () => ({ prisma: {
  releaseNoteDraft: { create: mocks.draftCreate, updateMany: mocks.draftUpdateMany, findUniqueOrThrow: mocks.draftFindUniqueOrThrow, findFirst: mocks.draftFindFirst, findUnique: mocks.draftFindUnique },
  releaseNoteActivationSummary: { create: mocks.summaryCreate, findMany: mocks.summaryFindMany, updateMany: mocks.summaryUpdateMany },
  releaseNoteVerifiedActivation: { findUnique: mocks.verifiedFindUnique, findMany: mocks.verifiedFindMany, updateMany: mocks.verifiedUpdateMany },
  publicReleaseNote: { create: mocks.publicCreate, findUniqueOrThrow: mocks.publicFindUniqueOrThrow },
  releaseNoteDiscordDelivery: { create: mocks.deliveryCreate, updateMany: mocks.deliveryUpdateMany, update: mocks.deliveryUpdate, findUniqueOrThrow: mocks.deliveryFindUniqueOrThrow },
  $transaction: mocks.transaction,
} }));

import {
  createReleaseDraft, deferReleaseDraft, deliverReleaseNoteOnce, editReleaseDraft,
  publishReleaseDraft, ReleaseAnnouncementError, notifyWeeklyReleaseDraft,
} from "../src/services/ReleaseAnnouncementService";

const env = { DUSK_PLATFORM_OWNER_ID: "owner-1", DUSK_RELEASE_ANNOUNCEMENTS_ENABLED: "true" };
const draft = { id: "d1", activationId: "activation-42", productionSha: "a".repeat(40), title: "A release", body: "Visible changes", ownerDiscordUserId: "owner-1", verificationEvidence: "owner inspected runtime receipt" };

describe("release announcement workflow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("DUSK_PLATFORM_OWNER_ID", env.DUSK_PLATFORM_OWNER_ID);
    vi.stubEnv("DUSK_RELEASE_ANNOUNCEMENTS_ENABLED", env.DUSK_RELEASE_ANNOUNCEMENTS_ENABLED);
    vi.stubEnv("DUSK_RELEASE_ANNOUNCEMENT_CHANNEL_ID", "12345678901234567");
    vi.stubEnv("DUSK_RELEASE_ANNOUNCEMENT_GUILD_ID", "12345678901234568");
    mocks.draftUpdateMany.mockResolvedValue({ count: 1 });
    mocks.draftFindUniqueOrThrow.mockResolvedValue(draft);
    mocks.draftFindFirst.mockResolvedValue(draft);
    mocks.draftFindUnique.mockResolvedValue(null);
    mocks.summaryFindMany.mockResolvedValue([]);
    mocks.summaryUpdateMany.mockResolvedValue({ count: 0 });
    mocks.verifiedFindUnique.mockResolvedValue(null);
    mocks.verifiedFindMany.mockResolvedValue([]);
    mocks.verifiedUpdateMany.mockResolvedValue({ count: 0 });
    mocks.transaction.mockImplementation(async (fn) => fn({
      releaseNoteDraft: { findFirst: mocks.draftFindFirst, findUnique: mocks.draftFindUnique, create: mocks.draftCreate, updateMany: mocks.draftUpdateMany },
      releaseNoteActivationSummary: { updateMany: mocks.summaryUpdateMany },
      releaseNoteVerifiedActivation: { updateMany: mocks.verifiedUpdateMany },
      publicReleaseNote: { create: mocks.publicCreate },
      releaseNoteDiscordDelivery: { create: mocks.deliveryCreate },
    }));
  });

  it("rejects every non-owner before persistence", async () => {
    await expect(createReleaseDraft({ userId: "other", activationId: draft.activationId, productionSha: draft.productionSha, verifiedAt: new Date(), verificationEvidence: "receipt", title: "A", body: "B" })).rejects.toBeInstanceOf(ReleaseAnnouncementError);
    expect(mocks.draftCreate).not.toHaveBeenCalled();
  });

  it("requires a full production SHA and activation identity instead of a dev commit label", async () => {
    await expect(createReleaseDraft({ userId: "owner-1", activationId: "dev-branch", productionSha: "abc", verifiedAt: new Date(), verificationEvidence: "receipt", title: "A", body: "B" })).rejects.toBeInstanceOf(ReleaseAnnouncementError);
    expect(mocks.draftCreate).not.toHaveBeenCalled();
  });

  it("locks edits and defer actions to the exact current revision", async () => {
    mocks.draftUpdateMany.mockResolvedValueOnce({ count: 0 });
    await expect(editReleaseDraft({ userId: "owner-1", draftId: "d1", expectedRevision: 1, title: "Revised", body: "Copy" })).rejects.toThrow(/changed/);
    mocks.draftUpdateMany.mockResolvedValueOnce({ count: 1 });
    await deferReleaseDraft({ userId: "owner-1", draftId: "d1", expectedRevision: 2, until: new Date(Date.now() + 86400000) });
    expect(mocks.draftUpdateMany.mock.calls[1][0].where.revision).toBe(2);
  });

  it("creates one public record and one channel delivery in the publication transaction", async () => {
    mocks.draftFindFirst.mockResolvedValue({ ...draft, revision: 3, status: "DRAFT" });
    mocks.publicCreate.mockResolvedValue({ id: "public-1" });
    await publishReleaseDraft({ userId: "owner-1", draftId: "d1", expectedRevision: 3, channelId: "12345678901234567" });
    expect(mocks.draftUpdateMany.mock.calls[0][0].where.revision).toBe(3);
    expect(mocks.publicCreate).toHaveBeenCalledTimes(1);
    expect(mocks.deliveryCreate).toHaveBeenCalledTimes(1);
  });

  it("does not send or crosspost twice when a delivery has already been claimed", async () => {
    mocks.deliveryUpdateMany.mockResolvedValue({ count: 0 });
    const send = vi.fn();
    const client = { channels: { fetch: vi.fn() } } as never;
    await expect(deliverReleaseNoteOnce({ client, publicReleaseNoteId: "public-1", channelId: "12345678901234567" })).resolves.toEqual({ status: "not-claimed" });
    expect(send).not.toHaveBeenCalled();
  });

  it("marks a failed send outcome unknown so no automatic resend can occur", async () => {
    mocks.deliveryUpdateMany.mockResolvedValue({ count: 1 });
    mocks.publicFindUniqueOrThrow.mockResolvedValue({ ...draft, id: "public-1" });
    const send = vi.fn().mockRejectedValue(new Error("timeout after request"));
    const client = { channels: { fetch: vi.fn().mockResolvedValue({ type: ChannelType.GuildAnnouncement, guildId: "12345678901234568", isTextBased: () => true, send }) } } as never;
    await expect(deliverReleaseNoteOnce({ client, publicReleaseNoteId: "public-1", channelId: "12345678901234567" })).rejects.toThrow("timeout after request");
    expect(mocks.deliveryUpdateMany).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "UNKNOWN" }) }));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("persists the exact source message ID before attempting one native crosspost", async () => {
    const order: string[] = [];
    let updateCount = 0;
    mocks.deliveryUpdateMany.mockImplementation(async () => {
      updateCount += 1;
      if (updateCount === 2) order.push("persist-source-id");
      return { count: 1 };
    });
    mocks.publicFindUniqueOrThrow.mockResolvedValue({ ...draft, id: "public-1" });
    mocks.deliveryFindUniqueOrThrow.mockResolvedValue({ status: "SENT", messageId: "98765432101234567", crosspostStatus: "PENDING" });
    const message = { id: "98765432101234567", flags: { has: () => false }, crosspost: vi.fn(async () => { order.push("crosspost"); }) };
    const send = vi.fn(async () => message);
    const channel = { type: ChannelType.GuildAnnouncement, guildId: "12345678901234568", isTextBased: () => true, send, messages: { fetch: vi.fn(async () => message) } };
    const client = { channels: { fetch: vi.fn(async () => channel) } } as never;
    await expect(deliverReleaseNoteOnce({ client, publicReleaseNoteId: "public-1", channelId: "12345678901234567" })).resolves.toEqual({ status: "crossposted", messageId: message.id });
    expect(send.mock.calls[0][0].embeds[0].data.description.length).toBeLessThanOrEqual(4096);
    expect(order).toEqual(["persist-source-id", "crosspost"]);
    expect(message.crosspost).toHaveBeenCalledTimes(1);
  });

  it("requires the exact uncertain attempt token before allowing adoption or retry", async () => {
    mocks.deliveryFindUniqueOrThrow.mockResolvedValue({ status: "UNKNOWN", messageId: null, claimToken: "attempt-current", channelId: "12345678901234567" });
    const { reconcileReleaseNoteDelivery } = await import("../src/services/ReleaseAnnouncementService");
    await expect(reconcileReleaseNoteDelivery({ client: {} as never, userId: "owner-1", publicReleaseNoteId: "public-1", outcome: "confirmed-no-message", expectedAttemptToken: "attempt-stale" })).rejects.toThrow(/exact unresolved attempt/);
    expect(mocks.deliveryUpdateMany).not.toHaveBeenCalled();
  });

  it("refuses stale crosspost controls before reading the channel", async () => {
    mocks.deliveryFindUniqueOrThrow.mockResolvedValue({ status: "SENT", messageId: "98765432101234567", claimToken: "attempt-current", crosspostStatus: "UNKNOWN", channelId: "12345678901234567" });
    const fetch = vi.fn();
    const { reconcileReleaseNoteCrosspost } = await import("../src/services/ReleaseAnnouncementService");
    await expect(reconcileReleaseNoteCrosspost({ client: { channels: { fetch } } as never, userId: "owner-1", publicReleaseNoteId: "public-1", expectedAttemptToken: "attempt-old" })).rejects.toThrow(/unresolved crosspost/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("requires an explicit second owner decision before retrying an unconfirmed crosspost", async () => {
    mocks.deliveryFindUniqueOrThrow.mockResolvedValue({ status: "SENT", messageId: "98765432101234567", claimToken: "attempt-current", crosspostStatus: "UNKNOWN", channelId: "12345678901234567" });
    const message = { flags: { has: () => false }, crosspost: vi.fn() };
    const channel = { type: ChannelType.GuildAnnouncement, guildId: "12345678901234568", isTextBased: () => true, messages: { fetch: vi.fn().mockResolvedValue(message) } };
    const { reconcileReleaseNoteCrosspost } = await import("../src/services/ReleaseAnnouncementService");
    await expect(reconcileReleaseNoteCrosspost({ client: { channels: { fetch: vi.fn().mockResolvedValue(channel) } } as never, userId: "owner-1", publicReleaseNoteId: "public-1", expectedAttemptToken: "attempt-current" })).resolves.toEqual({ status: "retry-confirmation-required", messageId: "98765432101234567" });
    expect(mocks.deliveryUpdateMany).not.toHaveBeenCalled();
    expect(message.crosspost).not.toHaveBeenCalled();
  });

  it("fences interrupted source attempts with a compare-and-swap token rotation", async () => {
    mocks.deliveryFindUniqueOrThrow.mockResolvedValue({ status: "CLAIMED", crosspostStatus: "NOT_STARTED", claimToken: "attempt-old" });
    mocks.deliveryUpdateMany.mockResolvedValue({ count: 0 });
    const { fenceInterruptedReleaseDelivery } = await import("../src/services/ReleaseAnnouncementService");
    await expect(fenceInterruptedReleaseDelivery({ userId: "owner-1", publicReleaseNoteId: "public-1", expectedAttemptToken: "attempt-old" })).rejects.toThrow(/changed while fencing/);
    expect(mocks.deliveryUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ claimToken: "attempt-old", status: "CLAIMED" }) }));
  });

  it("does not create a weekly draft without operator-supplied production summaries", async () => {
    mocks.draftFindFirst.mockResolvedValue(null);
    const { prepareWeeklyReleaseDraft } = await import("../src/services/ReleaseAnnouncementService");
    await expect(prepareWeeklyReleaseDraft({ userId: "owner-1", scheduleKey: "America/New_York:2026-12-22T15:00:00.000Z", now: new Date("2026-12-22T15:01:00Z") })).resolves.toEqual({ status: "empty" });
    expect(mocks.draftCreate).not.toHaveBeenCalled();
  });

  it("creates one idempotent weekly draft and links selected source summaries", async () => {
    mocks.draftFindFirst.mockResolvedValue(null);
    const sourceRows = [{ id: "source-1", summary: "New clan roster", productionSha: "a".repeat(40), verifiedAt: new Date("2026-12-20T00:00:00Z") }];
    mocks.summaryFindMany.mockResolvedValue(sourceRows);
    mocks.draftCreate.mockResolvedValue({ ...draft, id: "weekly-1", weeklyScheduleKey: "America/New_York:2026-12-22T15:00:00.000Z", revision: 1 });
    mocks.summaryUpdateMany.mockResolvedValue({ count: 1 });
    const { prepareWeeklyReleaseDraft } = await import("../src/services/ReleaseAnnouncementService");
    const result = await prepareWeeklyReleaseDraft({ userId: "owner-1", scheduleKey: "America/New_York:2026-12-22T15:00:00.000Z", now: new Date("2026-12-22T15:01:00Z") });
    expect(result.status).toBe("created");
    expect(mocks.draftCreate).toHaveBeenCalledTimes(1);
    expect(mocks.summaryUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { weeklyDraftId: "weekly-1" } }));
  });

  it("creates a private weekly draft from exact verified deployments and curated public highlights", async () => {
    mocks.draftFindFirst.mockResolvedValue(null);
    mocks.verifiedFindMany.mockResolvedValue([{
      id: "verified-1", activationId: "github-actions:123:1", productionSha: "c".repeat(40),
      verifiedAt: new Date("2026-12-22T14:00:00Z"), verificationEvidence: "https://github.com/tonykslee/ClashCookies/actions/runs/123/attempts/1",
      curatedHighlights: "- Leaders can review a complete weekly summary.", ownerDiscordUserId: "owner-1",
    }]);
    mocks.draftCreate.mockResolvedValue({ ...draft, id: "weekly-auto-1" });
    mocks.verifiedUpdateMany.mockResolvedValue({ count: 1 });
    const { prepareWeeklyReleaseDraft } = await import("../src/services/ReleaseAnnouncementService");
    const result = await prepareWeeklyReleaseDraft({ userId: "owner-1", scheduleKey: "America/Los_Angeles:2026-12-28T18:00:00.000Z", now: new Date("2026-12-28T18:01:00Z") });
    expect(result.status).toBe("created");
    expect(mocks.draftCreate).toHaveBeenCalledWith({ data: expect.objectContaining({
      activationId: expect.stringMatching(/^weekly:[a-f0-9]{24}$/),
      productionSha: "c".repeat(40),
      body: "- Leaders can review a complete weekly summary.",
      verificationEvidence: expect.stringContaining("1 verified automatic deployments"),
    }) });
    expect(mocks.verifiedUpdateMany).toHaveBeenCalledWith({ where: { id: { in: ["verified-1"] }, weeklyDraftId: null }, data: { weeklyDraftId: "weekly-auto-1" } });
  });

  it("keeps a deferred weekly draft untouched until its defer time", async () => {
    mocks.draftFindFirst.mockResolvedValue({ ...draft, status: "DEFERRED", deferredUntil: new Date("2026-12-29T00:00:00Z") });
    const { prepareWeeklyReleaseDraft } = await import("../src/services/ReleaseAnnouncementService");
    await expect(prepareWeeklyReleaseDraft({ userId: "owner-1", scheduleKey: "week-key", now: new Date("2026-12-28T23:59:00Z") })).resolves.toMatchObject({ status: "deferred" });
    expect(mocks.summaryFindMany).not.toHaveBeenCalled();
  });

  it("keeps the manual workflow default-off", async () => {
    vi.stubEnv("DUSK_RELEASE_ANNOUNCEMENTS_ENABLED", "false");
    const { recordReleaseActivationSummary } = await import("../src/services/ReleaseAnnouncementService");
    await expect(recordReleaseActivationSummary({ userId: "owner-1", activationId: "activation-new", productionSha: "a".repeat(40), verifiedAt: new Date(Date.now() - 1000), verificationEvidence: "receipt", summary: "Meaningful feature change" })).rejects.toThrow(/disabled/);
    expect(mocks.summaryCreate).not.toHaveBeenCalled();
  });

  it("claims the weekly notification before privately sending the shared owner draft", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const createDM = vi.fn().mockResolvedValue({ send });
    const fetch = vi.fn().mockResolvedValue({ createDM });
    const client = { users: { fetch } } as never;
    const weeklyDraft = { ...draft, revision: 2, verifiedAt: new Date("2026-12-22T15:00:00Z"), deferredUntil: null };

    await expect(notifyWeeklyReleaseDraft(client, weeklyDraft)).resolves.toBe(true);

    expect(fetch).toHaveBeenCalledWith("owner-1");
    expect(createDM).toHaveBeenCalledTimes(1);
    const payload = send.mock.calls[0][0];
    expect(payload).toMatchObject({
      content: "Your configured weekly Dusk release note is ready for private review. It is not public until you publish it.",
      allowedMentions: { parse: [] },
    });
    expect(payload.embeds[0].toJSON()).toMatchObject({ title: "A release", description: "Visible changes" });
    expect(payload.components[0].components.map((component: any) => component.data.custom_id)).toEqual([
      "rnotes:preview:d1:2", "rnotes:edit:d1:2", "rnotes:defer:d1:2", "rnotes:publish:d1:2",
    ]);
    expect(mocks.draftUpdateMany).toHaveBeenCalledTimes(2);
    const claim = mocks.draftUpdateMany.mock.calls[0][0];
    expect(claim.where).toMatchObject({ id: "d1", ownerDiscordUserId: "owner-1", revision: 2, ownerNotificationStatus: "PENDING" });
    expect(claim.data).toMatchObject({ ownerNotificationStatus: "CLAIMED" });
    expect(mocks.draftUpdateMany.mock.calls[1][0]).toMatchObject({
      where: { id: "d1", ownerNotificationStatus: "CLAIMED", ownerNotificationToken: claim.data.ownerNotificationToken },
      data: { ownerNotificationStatus: "SENT" },
    });
  });

  it("records an unknown owner notification after a DM send failure", async () => {
    const send = vi.fn().mockRejectedValue(new Error("DM unavailable"));
    const client = { users: { fetch: vi.fn().mockResolvedValue({ createDM: vi.fn().mockResolvedValue({ send }) }) } } as never;
    await expect(notifyWeeklyReleaseDraft(client, { ...draft, revision: 1, verifiedAt: new Date("2026-12-22T15:00:00Z") })).resolves.toBe(false);
    expect(mocks.draftUpdateMany).toHaveBeenCalledTimes(2);
    expect(mocks.draftUpdateMany.mock.calls[1][0]).toMatchObject({
      data: { ownerNotificationStatus: "UNKNOWN" },
    });
  });

  it("does not send a weekly owner notification after losing its claim", async () => {
    mocks.draftUpdateMany.mockResolvedValueOnce({ count: 0 });
    const fetch = vi.fn();
    const client = { users: { fetch } } as never;
    await expect(notifyWeeklyReleaseDraft(client, { ...draft, revision: 1, verifiedAt: new Date("2026-12-22T15:00:00Z") })).resolves.toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    expect(mocks.draftUpdateMany).toHaveBeenCalledTimes(1);
  });

});
