import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelType } from "discord.js";

const mocks = vi.hoisted(() => ({
  draftCreate: vi.fn(), draftUpdateMany: vi.fn(), draftFindUniqueOrThrow: vi.fn(),
  draftFindFirst: vi.fn(), publicCreate: vi.fn(), publicFindUniqueOrThrow: vi.fn(),
  deliveryCreate: vi.fn(), deliveryUpdateMany: vi.fn(), deliveryUpdate: vi.fn(), deliveryFindUniqueOrThrow: vi.fn(), transaction: vi.fn(),
}));

vi.mock("../src/prisma", () => ({ prisma: {
  releaseNoteDraft: { create: mocks.draftCreate, updateMany: mocks.draftUpdateMany, findUniqueOrThrow: mocks.draftFindUniqueOrThrow, findFirst: mocks.draftFindFirst },
  publicReleaseNote: { create: mocks.publicCreate, findUniqueOrThrow: mocks.publicFindUniqueOrThrow },
  releaseNoteDiscordDelivery: { create: mocks.deliveryCreate, updateMany: mocks.deliveryUpdateMany, update: mocks.deliveryUpdate, findUniqueOrThrow: mocks.deliveryFindUniqueOrThrow },
  $transaction: mocks.transaction,
} }));

import {
  createReleaseDraft, deferReleaseDraft, deliverReleaseNoteOnce, editReleaseDraft,
  publishReleaseDraft, ReleaseAnnouncementError,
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
    mocks.transaction.mockImplementation(async (fn) => fn({
      releaseNoteDraft: { findFirst: mocks.draftFindFirst, updateMany: mocks.draftUpdateMany },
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
    mocks.deliveryUpdateMany.mockResolvedValue({ count: 1 });
    mocks.publicFindUniqueOrThrow.mockResolvedValue({ ...draft, id: "public-1" });
    mocks.deliveryFindUniqueOrThrow.mockResolvedValue({ status: "SENT", messageId: "98765432101234567", crosspostStatus: "PENDING" });
    mocks.deliveryUpdate.mockImplementation(async () => { order.push("persist-source-id"); return {}; });
    const message = { id: "98765432101234567", flags: { has: () => false }, crosspost: vi.fn(async () => { order.push("crosspost"); }) };
    const send = vi.fn(async () => message);
    const channel = { type: ChannelType.GuildAnnouncement, guildId: "12345678901234568", isTextBased: () => true, send, messages: { fetch: vi.fn(async () => message) } };
    const client = { channels: { fetch: vi.fn(async () => channel) } } as never;
    await expect(deliverReleaseNoteOnce({ client, publicReleaseNoteId: "public-1", channelId: "12345678901234567" })).resolves.toEqual({ status: "crossposted", messageId: message.id });
    expect(send.mock.calls[0][0].embeds[0].data.description.length).toBeLessThanOrEqual(4096);
    expect(order).toEqual(["persist-source-id", "crosspost"]);
    expect(message.crosspost).toHaveBeenCalledTimes(1);
  });
});
