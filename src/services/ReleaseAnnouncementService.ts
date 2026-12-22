import {
  ReleaseNoteCrosspostStatus,
  ReleaseNoteDeliveryStatus,
  ReleaseNoteStatus,
} from "@prisma/client";
import { randomUUID } from "node:crypto";
import { ChannelType, Client, EmbedBuilder, MessageFlags, NewsChannel } from "discord.js";
import { prisma } from "../prisma";

const SHA_RE = /^[a-f0-9]{40}$/i;
const ACTIVATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DISCORD_ID_RE = /^[1-9]\d{16,19}$/;
const MAX_TITLE_CHARS = 256;
const MAX_BODY_CHARS = 4096;

export class ReleaseAnnouncementError extends Error {}

export function isReleaseAnnouncementEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.DUSK_RELEASE_ANNOUNCEMENTS_ENABLED === "true";
}

function requireOwner(userId: string, env: NodeJS.ProcessEnv = process.env): void {
  if (!env.DUSK_PLATFORM_OWNER_ID || userId !== env.DUSK_PLATFORM_OWNER_ID) {
    throw new ReleaseAnnouncementError("Only the configured platform owner can manage release announcements.");
  }
}

function validateConfiguredChannel(channelId: string): void {
  if (!DISCORD_ID_RE.test(channelId) || channelId !== process.env.DUSK_RELEASE_ANNOUNCEMENT_CHANNEL_ID ||
      !DISCORD_ID_RE.test(process.env.DUSK_RELEASE_ANNOUNCEMENT_GUILD_ID ?? "")) {
    throw new ReleaseAnnouncementError("The official Announcement channel and guild must both be configured.");
  }
}

function validateIdentity(activationId: string, productionSha: string, verifiedAt: Date, evidence: string): void {
  if (!ACTIVATION_ID_RE.test(activationId) || !SHA_RE.test(productionSha) ||
      !Number.isFinite(verifiedAt.getTime()) || verifiedAt.getTime() > Date.now() || !evidence.trim() || evidence.trim().length > 1000) {
    throw new ReleaseAnnouncementError("Provide the owner-verified activation ID, full production SHA, past verification time, and concise evidence reference.");
  }
}

function validateCopy(title: string, body: string): void {
  if (!title.trim() || title.trim().length > MAX_TITLE_CHARS || !body.trim() || body.trim().length > MAX_BODY_CHARS) {
    throw new ReleaseAnnouncementError(`Release copy needs a title (1–${MAX_TITLE_CHARS} characters) and body (1–${MAX_BODY_CHARS} characters).`);
  }
}

async function getConfiguredAnnouncementChannel(client: Client, channelId: string): Promise<NewsChannel> {
  validateConfiguredChannel(channelId);
  const channel = await client.channels.fetch(channelId);
  if (!channel || channel.type !== ChannelType.GuildAnnouncement || channel.guildId !== process.env.DUSK_RELEASE_ANNOUNCEMENT_GUILD_ID) {
    throw new ReleaseAnnouncementError("Configured channel is missing, is not an Announcement channel, or belongs to another guild.");
  }
  return channel;
}

export async function createReleaseDraft(input: {
  userId: string; activationId: string; productionSha: string; verifiedAt: Date;
  verificationEvidence: string; title: string; body: string;
}) {
  requireOwner(input.userId);
  if (!isReleaseAnnouncementEnabled()) throw new ReleaseAnnouncementError("Release announcements are disabled.");
  validateIdentity(input.activationId, input.productionSha, input.verifiedAt, input.verificationEvidence);
  validateCopy(input.title, input.body);
  return prisma.releaseNoteDraft.create({ data: {
    activationId: input.activationId,
    productionSha: input.productionSha.toLowerCase(),
    verifiedAt: input.verifiedAt,
    verificationEvidence: input.verificationEvidence.trim(),
    title: input.title.trim(),
    body: input.body.trim(),
    ownerDiscordUserId: input.userId,
  } });
}

export async function getReleaseDraftForOwner(input: { userId: string; draftId: string }) {
  requireOwner(input.userId);
  if (!isReleaseAnnouncementEnabled()) throw new ReleaseAnnouncementError("Release announcements are disabled.");
  const draft = await prisma.releaseNoteDraft.findFirst({ where: {
    id: input.draftId, ownerDiscordUserId: input.userId,
    status: { in: [ReleaseNoteStatus.DRAFT, ReleaseNoteStatus.DEFERRED] },
  } });
  if (!draft) throw new ReleaseAnnouncementError("That owner draft is unavailable or has already been published.");
  return draft;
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
  return getReleaseDraftForOwner({ userId: input.userId, draftId: input.draftId });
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
  return getReleaseDraftForOwner({ userId: input.userId, draftId: input.draftId });
}

export async function publishReleaseDraft(input: {
  userId: string; draftId: string; expectedRevision: number; channelId: string;
}) {
  requireOwner(input.userId);
  if (!isReleaseAnnouncementEnabled()) throw new ReleaseAnnouncementError("Release announcements are disabled.");
  validateConfiguredChannel(input.channelId);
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

function releaseNoteEmbed(note: { title: string; body: string; productionSha: string }): EmbedBuilder {
  validateCopy(note.title, note.body);
  return new EmbedBuilder().setTitle(note.title).setDescription(note.body)
    .setFooter({ text: `Production release ${note.productionSha}` });
}

/** A claimed send is never repeated after an ambiguous send result. The message id is saved before crossposting. */
export async function deliverReleaseNoteOnce(input: { client: Client; publicReleaseNoteId: string; channelId: string }) {
  if (!isReleaseAnnouncementEnabled()) throw new ReleaseAnnouncementError("Release announcements are disabled.");
  validateConfiguredChannel(input.channelId);
  const token = randomUUID();
  const claimed = await prisma.releaseNoteDiscordDelivery.updateMany({
    where: { publicReleaseNoteId: input.publicReleaseNoteId, channelId: input.channelId, status: ReleaseNoteDeliveryStatus.PENDING },
    data: { status: ReleaseNoteDeliveryStatus.CLAIMED, claimToken: token },
  });
  if (claimed.count !== 1) return { status: "not-claimed" as const };
  let sendAttempted = false;
  try {
    const channel = await getConfiguredAnnouncementChannel(input.client, input.channelId);
    const note = await prisma.publicReleaseNote.findUniqueOrThrow({ where: { id: input.publicReleaseNoteId } });
    sendAttempted = true;
    const message = await channel.send({ embeds: [releaseNoteEmbed(note)], allowedMentions: { parse: [] } });
    await prisma.releaseNoteDiscordDelivery.update({ where: { publicReleaseNoteId: note.id }, data: {
      status: ReleaseNoteDeliveryStatus.SENT,
      messageId: message.id,
      crosspostStatus: ReleaseNoteCrosspostStatus.PENDING,
      claimToken: null,
      lastFailureCode: null,
    } });
    return await crosspostConfirmedReleaseNote({ client: input.client, publicReleaseNoteId: note.id, channelId: input.channelId });
  } catch (error) {
    if (sendAttempted) {
      await prisma.releaseNoteDiscordDelivery.updateMany({
        where: { publicReleaseNoteId: input.publicReleaseNoteId, claimToken: token, status: ReleaseNoteDeliveryStatus.CLAIMED },
        data: { status: ReleaseNoteDeliveryStatus.UNKNOWN, lastFailureCode: "discord_send_outcome_unknown" },
      });
    } else {
      await prisma.releaseNoteDiscordDelivery.updateMany({
        where: { publicReleaseNoteId: input.publicReleaseNoteId, claimToken: token, status: ReleaseNoteDeliveryStatus.CLAIMED },
        data: { status: ReleaseNoteDeliveryStatus.PENDING, claimToken: null, lastFailureCode: "preflight_failed" },
      });
    }
    throw error;
  }
}

/** Crossposts only the already persisted exact source message; this function can never create a second post. */
export async function crosspostConfirmedReleaseNote(input: { client: Client; publicReleaseNoteId: string; channelId: string }) {
  const channel = await getConfiguredAnnouncementChannel(input.client, input.channelId);
  const delivery = await prisma.releaseNoteDiscordDelivery.findUniqueOrThrow({ where: { publicReleaseNoteId: input.publicReleaseNoteId } });
  if (delivery.status !== ReleaseNoteDeliveryStatus.SENT || !delivery.messageId) {
    throw new ReleaseAnnouncementError("A confirmed source message must be reconciled before crossposting.");
  }
  if (delivery.crosspostStatus === ReleaseNoteCrosspostStatus.SENT) return { status: "already-crossposted" as const, messageId: delivery.messageId };
  const token = randomUUID();
  const claim = await prisma.releaseNoteDiscordDelivery.updateMany({
    where: { publicReleaseNoteId: input.publicReleaseNoteId, status: ReleaseNoteDeliveryStatus.SENT,
      messageId: delivery.messageId, crosspostStatus: ReleaseNoteCrosspostStatus.PENDING },
    data: { crosspostStatus: ReleaseNoteCrosspostStatus.CLAIMED, claimToken: token },
  });
  if (claim.count !== 1) return { status: "crosspost-not-claimed" as const, messageId: delivery.messageId };
  try {
    const message = await channel.messages.fetch(delivery.messageId);
    if (!message.flags.has(MessageFlags.Crossposted)) await message.crosspost();
    await prisma.releaseNoteDiscordDelivery.updateMany({ where: { publicReleaseNoteId: input.publicReleaseNoteId, claimToken: token }, data: {
      crosspostStatus: ReleaseNoteCrosspostStatus.SENT, crosspostedAt: new Date(), claimToken: null, lastFailureCode: null,
    } });
    return { status: "crossposted" as const, messageId: delivery.messageId };
  } catch {
    await prisma.releaseNoteDiscordDelivery.updateMany({ where: { publicReleaseNoteId: input.publicReleaseNoteId, claimToken: token }, data: {
      crosspostStatus: ReleaseNoteCrosspostStatus.UNKNOWN, claimToken: null, lastFailureCode: "crosspost_outcome_unknown",
    } });
    return { status: "crosspost-unknown" as const, messageId: delivery.messageId };
  }
}

/** Owner reconciliation reads the exact persisted message first; it never creates a source message. */
export async function reconcileReleaseNoteCrosspost(input: { client: Client; userId: string; publicReleaseNoteId: string }) {
  requireOwner(input.userId);
  if (!isReleaseAnnouncementEnabled()) throw new ReleaseAnnouncementError("Release announcements are disabled.");
  const delivery = await prisma.releaseNoteDiscordDelivery.findUniqueOrThrow({ where: { publicReleaseNoteId: input.publicReleaseNoteId } });
  if (!delivery.messageId || delivery.status !== ReleaseNoteDeliveryStatus.SENT ||
      delivery.crosspostStatus !== ReleaseNoteCrosspostStatus.UNKNOWN &&
      delivery.crosspostStatus !== ReleaseNoteCrosspostStatus.CLAIMED) {
    throw new ReleaseAnnouncementError("Only an unresolved crosspost with a confirmed source message can be reconciled.");
  }
  const channel = await getConfiguredAnnouncementChannel(input.client, delivery.channelId);
  const message = await channel.messages.fetch(delivery.messageId);
  if (message.flags.has(MessageFlags.Crossposted)) {
    await prisma.releaseNoteDiscordDelivery.update({ where: { publicReleaseNoteId: delivery.publicReleaseNoteId }, data: {
      crosspostStatus: ReleaseNoteCrosspostStatus.SENT, crosspostedAt: new Date(), claimToken: null, lastFailureCode: null,
    } });
    return { status: "already-crossposted" as const, messageId: delivery.messageId };
  }
  await prisma.releaseNoteDiscordDelivery.update({ where: { publicReleaseNoteId: delivery.publicReleaseNoteId }, data: {
    crosspostStatus: ReleaseNoteCrosspostStatus.PENDING, claimToken: null,
  } });
  return crosspostConfirmedReleaseNote({ client: input.client, publicReleaseNoteId: delivery.publicReleaseNoteId, channelId: delivery.channelId });
}

/** An explicit owner decision either adopts a found message or confirms no message was created before retry. */
export async function reconcileReleaseNoteDelivery(input: {
  client: Client; userId: string; publicReleaseNoteId: string; outcome: "message-found" | "confirmed-no-message"; messageId?: string;
}) {
  requireOwner(input.userId);
  if (!isReleaseAnnouncementEnabled()) throw new ReleaseAnnouncementError("Release announcements are disabled.");
  const delivery = await prisma.releaseNoteDiscordDelivery.findUniqueOrThrow({ where: { publicReleaseNoteId: input.publicReleaseNoteId } });
  validateConfiguredChannel(delivery.channelId);
  if (delivery.status !== ReleaseNoteDeliveryStatus.UNKNOWN && delivery.status !== ReleaseNoteDeliveryStatus.CLAIMED) {
    throw new ReleaseAnnouncementError("Only an unresolved or interrupted claim can be reconciled.");
  }
  if (input.outcome === "confirmed-no-message") {
    await prisma.releaseNoteDiscordDelivery.update({ where: { publicReleaseNoteId: delivery.publicReleaseNoteId }, data: {
      status: ReleaseNoteDeliveryStatus.PENDING, claimToken: null, lastFailureCode: "owner_confirmed_no_message",
    } });
    return { status: "safe-to-retry" as const };
  }
  if (!input.messageId || !DISCORD_ID_RE.test(input.messageId)) throw new ReleaseAnnouncementError("Supply the exact Discord source message ID to adopt.");
  const channel = await getConfiguredAnnouncementChannel(input.client, delivery.channelId);
  const message = await channel.messages.fetch(input.messageId);
  if (message.author.id !== input.client.user?.id) throw new ReleaseAnnouncementError("The message was not posted by this bot.");
  const note = await prisma.publicReleaseNote.findUniqueOrThrow({ where: { id: delivery.publicReleaseNoteId } });
  const embed = message.embeds[0];
  if (embed?.title !== note.title || embed.description !== note.body || embed.footer?.text !== `Production release ${note.productionSha}`) {
    throw new ReleaseAnnouncementError("The exact bot message does not match this public changelog record.");
  }
  const isCrossposted = message.flags.has(MessageFlags.Crossposted);
  await prisma.releaseNoteDiscordDelivery.update({ where: { publicReleaseNoteId: delivery.publicReleaseNoteId }, data: {
    status: ReleaseNoteDeliveryStatus.SENT, messageId: message.id, claimToken: null,
    crosspostStatus: isCrossposted ? ReleaseNoteCrosspostStatus.SENT : ReleaseNoteCrosspostStatus.PENDING,
    crosspostedAt: isCrossposted ? new Date() : null,
    lastFailureCode: null,
  } });
  return { status: "message-adopted" as const, messageId: message.id, crossposted: isCrossposted };
}
