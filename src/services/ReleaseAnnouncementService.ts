import { ReleaseNoteDeliveryStatus, ReleaseNoteStatus } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { ChannelType, Client } from "discord.js";
import { prisma } from "../prisma";

const SHA_RE = /^[a-f0-9]{40}$/i;
const ACTIVATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export class ReleaseAnnouncementError extends Error {}

export function isReleaseAnnouncementEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.DUSK_RELEASE_ANNOUNCEMENTS_ENABLED === "true";
}

function requireOwner(userId: string, env: NodeJS.ProcessEnv = process.env): void {
  if (!env.DUSK_PLATFORM_OWNER_ID || userId !== env.DUSK_PLATFORM_OWNER_ID) {
    throw new ReleaseAnnouncementError("Only the configured platform owner can manage release announcements.");
  }
}

function validateIdentity(activationId: string, productionSha: string, verifiedAt: Date): void {
  if (!ACTIVATION_ID_RE.test(activationId) || !SHA_RE.test(productionSha) || !Number.isFinite(verifiedAt.getTime())) {
    throw new ReleaseAnnouncementError("Provide an owner-verified production activation ID, full 40-character SHA, and verification time.");
  }
}

function validateCopy(title: string, body: string): void {
  if (!title.trim() || title.trim().length > 180 || !body.trim() || body.trim().length > 6000) {
    throw new ReleaseAnnouncementError("Release copy needs a title (1–180 characters) and body (1–6000 characters).");
  }
}

export async function createReleaseDraft(input: {
  userId: string; activationId: string; productionSha: string; verifiedAt: Date; title: string; body: string;
}) {
  requireOwner(input.userId);
  if (!isReleaseAnnouncementEnabled()) throw new ReleaseAnnouncementError("Release announcements are disabled.");
  validateIdentity(input.activationId, input.productionSha, input.verifiedAt);
  validateCopy(input.title, input.body);
  return prisma.releaseNoteDraft.create({ data: {
    activationId: input.activationId,
    productionSha: input.productionSha.toLowerCase(),
    verifiedAt: input.verifiedAt,
    title: input.title.trim(),
    body: input.body.trim(),
    ownerDiscordUserId: input.userId,
  } });
}

export async function editReleaseDraft(input: {
  userId: string; draftId: string; expectedRevision: number; title: string; body: string;
}) {
  requireOwner(input.userId);
  if (!isReleaseAnnouncementEnabled()) throw new ReleaseAnnouncementError("Release announcements are disabled.");
  validateCopy(input.title, input.body);
  const changed = await prisma.releaseNoteDraft.updateMany({
    where: { id: input.draftId, ownerDiscordUserId: input.userId, revision: input.expectedRevision,
      status: { in: [ReleaseNoteStatus.DRAFT, ReleaseNoteStatus.DEFERRED] } },
    data: { title: input.title.trim(), body: input.body.trim(), revision: { increment: 1 }, status: ReleaseNoteStatus.DRAFT, deferredUntil: null },
  });
  if (changed.count !== 1) throw new ReleaseAnnouncementError("Draft changed or is no longer editable. Refresh the preview before editing.");
  return prisma.releaseNoteDraft.findUniqueOrThrow({ where: { id: input.draftId } });
}

export async function deferReleaseDraft(input: { userId: string; draftId: string; expectedRevision: number; until: Date }) {
  requireOwner(input.userId);
  if (!isReleaseAnnouncementEnabled()) throw new ReleaseAnnouncementError("Release announcements are disabled.");
  if (!Number.isFinite(input.until.getTime()) || input.until.getTime() <= Date.now()) throw new ReleaseAnnouncementError("Choose a future defer time.");
  const changed = await prisma.releaseNoteDraft.updateMany({
    where: { id: input.draftId, ownerDiscordUserId: input.userId, revision: input.expectedRevision,
      status: { in: [ReleaseNoteStatus.DRAFT, ReleaseNoteStatus.DEFERRED] } },
    data: { status: ReleaseNoteStatus.DEFERRED, deferredUntil: input.until, revision: { increment: 1 } },
  });
  if (changed.count !== 1) throw new ReleaseAnnouncementError("Draft changed or is no longer deferrable. Refresh the preview.");
  return prisma.releaseNoteDraft.findUniqueOrThrow({ where: { id: input.draftId } });
}

export async function publishReleaseDraft(input: {
  userId: string; draftId: string; expectedRevision: number; channelId: string;
}) {
  requireOwner(input.userId);
  if (!isReleaseAnnouncementEnabled()) throw new ReleaseAnnouncementError("Release announcements are disabled.");
  if (!/^\d{17,20}$/.test(input.channelId) || input.channelId !== process.env.DUSK_RELEASE_ANNOUNCEMENT_CHANNEL_ID) {
    throw new ReleaseAnnouncementError("The configured official Announcement channel is required.");
  }
  return prisma.$transaction(async (tx) => {
    const draft = await tx.releaseNoteDraft.findFirst({ where: {
      id: input.draftId, ownerDiscordUserId: input.userId, revision: input.expectedRevision,
      status: { in: [ReleaseNoteStatus.DRAFT, ReleaseNoteStatus.DEFERRED] },
    } });
    if (!draft) throw new ReleaseAnnouncementError("Draft changed or is already published. Refresh the preview.");
    const changed = await tx.releaseNoteDraft.updateMany({ where: {
      id: draft.id, ownerDiscordUserId: input.userId, revision: input.expectedRevision,
      status: { in: [ReleaseNoteStatus.DRAFT, ReleaseNoteStatus.DEFERRED] },
    }, data: { status: ReleaseNoteStatus.PUBLISHED, revision: { increment: 1 } } });
    if (changed.count !== 1) throw new ReleaseAnnouncementError("Draft changed while publishing. Refresh the preview.");
    const record = await tx.publicReleaseNote.create({ data: {
      draftId: draft.id, activationId: draft.activationId, productionSha: draft.productionSha,
      title: draft.title, body: draft.body,
    } });
    await tx.releaseNoteDiscordDelivery.create({ data: { publicReleaseNoteId: record.id, channelId: input.channelId } });
    return record;
  });
}

/** Claims before the first Discord call. A crash or ambiguous response is never retried automatically. */
export async function deliverReleaseNoteOnce(input: { client: Client; publicReleaseNoteId: string; channelId: string }) {
  if (!isReleaseAnnouncementEnabled()) throw new ReleaseAnnouncementError("Release announcements are disabled.");
  if (!/^\d{17,20}$/.test(input.channelId) || input.channelId !== process.env.DUSK_RELEASE_ANNOUNCEMENT_CHANNEL_ID) {
    throw new ReleaseAnnouncementError("The configured official Announcement channel is required.");
  }
  const token = randomUUID();
  const claimed = await prisma.releaseNoteDiscordDelivery.updateMany({
    where: { publicReleaseNoteId: input.publicReleaseNoteId, channelId: input.channelId, status: ReleaseNoteDeliveryStatus.PENDING },
    data: { status: ReleaseNoteDeliveryStatus.CLAIMED, claimToken: token },
  });
  if (claimed.count !== 1) return { status: "not-claimed" as const };
  let sendAttempted = false;
  try {
    const channel = await input.client.channels.fetch(input.channelId);
    if (!channel || channel.type !== ChannelType.GuildAnnouncement || !channel.isTextBased() || !("send" in channel)) {
      throw new Error("configured_announcement_channel_unavailable");
    }
    const note = await prisma.publicReleaseNote.findUniqueOrThrow({ where: { id: input.publicReleaseNoteId } });
    sendAttempted = true;
    const message = await channel.send({
      content: `## ${note.title}\n${note.body}\n\nProduction release: \`${note.productionSha}\``,
      allowedMentions: { parse: [] },
    });
    const crosspost = typeof (message as unknown as { crosspost?: unknown }).crosspost === "function"
      ? await (message as unknown as { crosspost: () => Promise<unknown> }).crosspost().then(() => true, () => false)
      : false;
    await prisma.releaseNoteDiscordDelivery.update({ where: { publicReleaseNoteId: note.id }, data: {
      status: ReleaseNoteDeliveryStatus.SENT, messageId: message.id, crosspostedAt: crosspost ? new Date() : null,
      lastFailureCode: crosspost ? null : "crosspost_unknown",
    } });
    return { status: "sent" as const, messageId: message.id, crossposted: crosspost };
  } catch (error) {
    await prisma.releaseNoteDiscordDelivery.updateMany({
      where: { publicReleaseNoteId: input.publicReleaseNoteId, claimToken: token, status: ReleaseNoteDeliveryStatus.CLAIMED },
      data: sendAttempted
        ? { status: ReleaseNoteDeliveryStatus.UNKNOWN, lastFailureCode: "discord_outcome_unknown" }
        : { status: ReleaseNoteDeliveryStatus.PENDING, claimToken: null, lastFailureCode: "preflight_failed" },
    });
    throw error;
  }
}
