import {
  ReleaseNoteCrosspostStatus,
  ReleaseNoteDeliveryStatus,
  ReleaseNoteOwnerNotificationStatus,
  ReleaseNoteStatus,
} from "@prisma/client";
import { createHash, randomUUID } from "node:crypto";
import { ChannelType, Client, EmbedBuilder, MessageFlags, NewsChannel } from "discord.js";
import { prisma } from "../prisma";
import { releaseNoteDraftControls, renderReleaseNoteDraft, type ReleaseNoteDraftView } from "./ReleaseNotePresentation";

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
    data: { status: ReleaseNoteStatus.DEFERRED, deferredUntil: input.until, revision: { increment: 1 },
      ownerNotificationStatus: ReleaseNoteOwnerNotificationStatus.PENDING, ownerNotificationToken: null },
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
    const persisted = await prisma.releaseNoteDiscordDelivery.updateMany({ where: {
      publicReleaseNoteId: note.id, status: ReleaseNoteDeliveryStatus.CLAIMED, claimToken: token,
    }, data: {
      status: ReleaseNoteDeliveryStatus.SENT,
      messageId: message.id,
      crosspostStatus: ReleaseNoteCrosspostStatus.PENDING,
      claimToken: null,
      lastFailureCode: null,
    } });
    if (persisted.count !== 1) return { status: "send-attempt-fenced" as const, messageId: message.id };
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
    const recorded = await prisma.releaseNoteDiscordDelivery.updateMany({ where: {
      publicReleaseNoteId: input.publicReleaseNoteId, status: ReleaseNoteDeliveryStatus.SENT,
      messageId: delivery.messageId, claimToken: token,
    }, data: {
      crosspostStatus: ReleaseNoteCrosspostStatus.SENT, crosspostedAt: new Date(), claimToken: null, lastFailureCode: null,
    } });
    if (recorded.count !== 1) return { status: "crosspost-attempt-fenced" as const, messageId: delivery.messageId };
    return { status: "crossposted" as const, messageId: delivery.messageId };
  } catch {
    await prisma.releaseNoteDiscordDelivery.updateMany({ where: {
      publicReleaseNoteId: input.publicReleaseNoteId, status: ReleaseNoteDeliveryStatus.SENT,
      messageId: delivery.messageId, claimToken: token,
    }, data: {
      crosspostStatus: ReleaseNoteCrosspostStatus.UNKNOWN, lastFailureCode: "crosspost_outcome_unknown",
    } });
    return { status: "crosspost-unknown" as const, messageId: delivery.messageId };
  }
}

/** Owner reconciliation reads the exact persisted message first; it never creates a source message. */
export async function reconcileReleaseNoteCrosspost(input: { client: Client; userId: string; publicReleaseNoteId: string; expectedAttemptToken: string }) {
  requireOwner(input.userId);
  if (!isReleaseAnnouncementEnabled()) throw new ReleaseAnnouncementError("Release announcements are disabled.");
  const delivery = await prisma.releaseNoteDiscordDelivery.findUniqueOrThrow({ where: { publicReleaseNoteId: input.publicReleaseNoteId } });
  if (!delivery.messageId || delivery.status !== ReleaseNoteDeliveryStatus.SENT || !delivery.claimToken ||
      delivery.claimToken !== input.expectedAttemptToken ||
      delivery.crosspostStatus !== ReleaseNoteCrosspostStatus.UNKNOWN &&
      delivery.crosspostStatus !== ReleaseNoteCrosspostStatus.CLAIMED) {
    throw new ReleaseAnnouncementError("Only an unresolved crosspost with a confirmed source message can be reconciled.");
  }
  const channel = await getConfiguredAnnouncementChannel(input.client, delivery.channelId);
  const message = await channel.messages.fetch(delivery.messageId);
  if (message.flags.has(MessageFlags.Crossposted)) {
    const adopted = await prisma.releaseNoteDiscordDelivery.updateMany({ where: {
      publicReleaseNoteId: delivery.publicReleaseNoteId, status: ReleaseNoteDeliveryStatus.SENT,
      messageId: delivery.messageId, crosspostStatus: delivery.crosspostStatus, claimToken: delivery.claimToken,
    }, data: {
      crosspostStatus: ReleaseNoteCrosspostStatus.SENT, crosspostedAt: new Date(), claimToken: null, lastFailureCode: null,
    } });
    if (adopted.count !== 1) throw new ReleaseAnnouncementError("Crosspost state changed during reconciliation. Reopen the current delivery state.");
    return { status: "already-crossposted" as const, messageId: delivery.messageId };
  }
  if (delivery.crosspostStatus === ReleaseNoteCrosspostStatus.CLAIMED) {
    throw new ReleaseAnnouncementError("A crosspost attempt may still be in flight. Confirm it has settled, then reopen reconciliation.");
  }
  return { status: "retry-confirmation-required" as const, messageId: delivery.messageId };
}

/** An explicit owner decision retries only the crosspost for the already confirmed source post. */
export async function retryReleaseNoteCrosspost(input: { client: Client; userId: string; publicReleaseNoteId: string; expectedAttemptToken: string }) {
  requireOwner(input.userId);
  if (!isReleaseAnnouncementEnabled()) throw new ReleaseAnnouncementError("Release announcements are disabled.");
  const delivery = await prisma.releaseNoteDiscordDelivery.findUniqueOrThrow({ where: { publicReleaseNoteId: input.publicReleaseNoteId } });
  if (delivery.status !== ReleaseNoteDeliveryStatus.SENT || !delivery.messageId ||
      delivery.crosspostStatus !== ReleaseNoteCrosspostStatus.UNKNOWN || delivery.claimToken !== input.expectedAttemptToken) {
    throw new ReleaseAnnouncementError("The crosspost attempt changed. Reopen recovery; no retry was made.");
  }
  const released = await prisma.releaseNoteDiscordDelivery.updateMany({ where: {
    publicReleaseNoteId: delivery.publicReleaseNoteId, status: ReleaseNoteDeliveryStatus.SENT,
    messageId: delivery.messageId, crosspostStatus: ReleaseNoteCrosspostStatus.UNKNOWN,
    claimToken: input.expectedAttemptToken,
  }, data: { crosspostStatus: ReleaseNoteCrosspostStatus.PENDING, claimToken: null } });
  if (released.count !== 1) throw new ReleaseAnnouncementError("Crosspost state changed during reconciliation. No retry was made.");
  return crosspostConfirmedReleaseNote({ client: input.client, publicReleaseNoteId: delivery.publicReleaseNoteId, channelId: delivery.channelId });
}

/** Owner may resume a preflight-failed PENDING crosspost only for the exact persisted source message. */
export async function resumePendingReleaseNoteCrosspost(input: { client: Client; userId: string; publicReleaseNoteId: string; expectedMessageId: string }) {
  requireOwner(input.userId);
  if (!isReleaseAnnouncementEnabled()) throw new ReleaseAnnouncementError("Release announcements are disabled.");
  const delivery = await prisma.releaseNoteDiscordDelivery.findUniqueOrThrow({ where: { publicReleaseNoteId: input.publicReleaseNoteId } });
  if (delivery.status !== ReleaseNoteDeliveryStatus.SENT || delivery.crosspostStatus !== ReleaseNoteCrosspostStatus.PENDING ||
      !delivery.messageId || delivery.messageId !== input.expectedMessageId) {
    throw new ReleaseAnnouncementError("The pending source changed. Reopen recovery; no crosspost was attempted.");
  }
  return crosspostConfirmedReleaseNote({ client: input.client, publicReleaseNoteId: delivery.publicReleaseNoteId, channelId: delivery.channelId });
}

/** An explicit owner decision either adopts a found message or confirms no message was created before retry. */
export async function reconcileReleaseNoteDelivery(input: {
  client: Client; userId: string; publicReleaseNoteId: string; outcome: "message-found" | "confirmed-no-message"; messageId?: string; expectedAttemptToken: string;
}) {
  requireOwner(input.userId);
  if (!isReleaseAnnouncementEnabled()) throw new ReleaseAnnouncementError("Release announcements are disabled.");
  const delivery = await prisma.releaseNoteDiscordDelivery.findUniqueOrThrow({ where: { publicReleaseNoteId: input.publicReleaseNoteId } });
  validateConfiguredChannel(delivery.channelId);
  if ((delivery.status !== ReleaseNoteDeliveryStatus.UNKNOWN && !(delivery.status === ReleaseNoteDeliveryStatus.CLAIMED && input.outcome === "message-found")) ||
      !delivery.claimToken || delivery.claimToken !== input.expectedAttemptToken) {
    throw new ReleaseAnnouncementError("Only the exact unresolved attempt can be reconciled. Reopen the current delivery state.");
  }
  if (input.outcome === "confirmed-no-message") {
    if (delivery.status !== ReleaseNoteDeliveryStatus.UNKNOWN) {
      throw new ReleaseAnnouncementError("A send can still be in flight. Fence and inspect the exact attempt before authorizing a retry.");
    }
    const released = await prisma.releaseNoteDiscordDelivery.updateMany({ where: {
      publicReleaseNoteId: delivery.publicReleaseNoteId, status: ReleaseNoteDeliveryStatus.UNKNOWN,
      claimToken: input.expectedAttemptToken,
    }, data: {
      status: ReleaseNoteDeliveryStatus.PENDING, claimToken: null, lastFailureCode: "owner_confirmed_no_message",
    } });
    if (released.count !== 1) throw new ReleaseAnnouncementError("The delivery attempt changed before retry was authorized. Nothing was resent.");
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
  const adopted = await prisma.releaseNoteDiscordDelivery.updateMany({ where: {
    publicReleaseNoteId: delivery.publicReleaseNoteId,
    status: delivery.status,
    claimToken: input.expectedAttemptToken,
  }, data: {
    status: ReleaseNoteDeliveryStatus.SENT, messageId: message.id, claimToken: null,
    crosspostStatus: isCrossposted ? ReleaseNoteCrosspostStatus.SENT : ReleaseNoteCrosspostStatus.PENDING,
    crosspostedAt: isCrossposted ? new Date() : null,
    lastFailureCode: null,
  } });
  if (adopted.count !== 1) throw new ReleaseAnnouncementError("The delivery attempt changed before adoption. No stale result was recorded.");
  return { status: "message-adopted" as const, messageId: message.id, crossposted: isCrossposted };
}

export async function recordReleaseActivationSummary(input: {
  userId: string; activationId: string; productionSha: string; verifiedAt: Date; verificationEvidence: string; summary: string;
}) {
  requireOwner(input.userId);
  if (!isReleaseAnnouncementEnabled()) throw new ReleaseAnnouncementError("Release announcements are disabled.");
  validateIdentity(input.activationId, input.productionSha, input.verifiedAt, input.verificationEvidence);
  if (!input.summary.trim() || input.summary.trim().length > 600) throw new ReleaseAnnouncementError("Enter a meaningful user-facing summary (1–600 characters).");
  const existingDraft = await prisma.releaseNoteDraft.findUnique({ where: { activationId: input.activationId } });
  const verifiedActivation = await prisma.releaseNoteVerifiedActivation.findUnique({ where: { activationId: input.activationId } });
  if (existingDraft || verifiedActivation) throw new ReleaseAnnouncementError("That production activation is already covered by an owner draft or verified deployment record.");
  return prisma.releaseNoteActivationSummary.create({ data: {
    activationId: input.activationId, productionSha: input.productionSha.toLowerCase(), verifiedAt: input.verifiedAt,
    verificationEvidence: input.verificationEvidence.trim(), summary: input.summary.trim(), ownerDiscordUserId: input.userId,
  } });
}

function weeklyScheduleResult<T extends { status: ReleaseNoteStatus; deferredUntil: Date | null }>(draft: T, now: Date) {
  if (draft.status === ReleaseNoteStatus.DEFERRED && draft.deferredUntil && draft.deferredUntil > now) {
    return { status: "deferred" as const, draft };
  }
  if (draft.status === ReleaseNoteStatus.DRAFT || draft.status === ReleaseNoteStatus.DEFERRED) {
    return { status: "existing" as const, draft };
  }
  return { status: "already-covered" as const };
}

/** One deterministic owner draft per configured weekly occurrence; source rows link once and survive restarts. */
export async function prepareWeeklyReleaseDraft(input: { userId: string; scheduleKey: string; now: Date }) {
  requireOwner(input.userId);
  if (!isReleaseAnnouncementEnabled()) return { status: "disabled" as const };
  const active = await prisma.releaseNoteDraft.findFirst({ where: {
    ownerDiscordUserId: input.userId, weeklyScheduleKey: { not: null },
    status: { in: [ReleaseNoteStatus.DRAFT, ReleaseNoteStatus.DEFERRED] },
  }, orderBy: { createdAt: "asc" } });
  if (active) return weeklyScheduleResult(active, input.now);
  const scheduled = await prisma.releaseNoteDraft.findUnique({ where: { weeklyScheduleKey: input.scheduleKey } });
  if (scheduled) return weeklyScheduleResult(scheduled, input.now);
  const [manualSources, verifiedSources] = await Promise.all([
    prisma.releaseNoteActivationSummary.findMany({ where: { ownerDiscordUserId: input.userId, weeklyDraftId: null }, orderBy: [{ verifiedAt: "asc" }, { createdAt: "asc" }], take: 10 }),
    prisma.releaseNoteVerifiedActivation.findMany({ where: { ownerDiscordUserId: input.userId, weeklyDraftId: null, curatedHighlights: { not: null } }, orderBy: [{ verifiedAt: "asc" }, { createdAt: "asc" }], take: 10 }),
  ]);
  const sources = [
    ...manualSources.map((source) => ({ kind: "manual" as const, ...source, publicCopy: source.summary })),
    ...verifiedSources.map((source) => ({ kind: "verified" as const, ...source, publicCopy: source.curatedHighlights ?? "" })),
  ].filter((source) => source.publicCopy.trim()).sort((left, right) => left.verifiedAt.getTime() - right.verifiedAt.getTime() || left.createdAt.getTime() - right.createdAt.getTime());
  if (!sources.length) {
    // A concurrent caller can create the weekly draft and link all summaries
    // after our schedule lookup but before this query. Recover that draft
    // instead of reporting an empty week to a caller racing the same check.
    const concurrent = await prisma.releaseNoteDraft.findUnique({ where: { weeklyScheduleKey: input.scheduleKey } });
    if (concurrent) return weeklyScheduleResult(concurrent, input.now);
    return { status: "empty" as const };
  }
  const selected: typeof sources = [];
  let summaryBody = "";
  for (const source of sources) {
    const entry = source.kind === "manual" ? `• ${source.publicCopy.trim()}` : source.publicCopy.trim();
    const next = summaryBody ? `${summaryBody}\n${entry}` : entry;
    if (next.length > MAX_BODY_CHARS) break;
    summaryBody = next;
    selected.push(source);
  }
  if (!selected.length) return { status: "empty" as const };
  const latest = selected[selected.length - 1];
  const activationKey = `weekly:${createHash("sha256").update(input.scheduleKey).digest("hex").slice(0, 24)}`;
  let result;
  try {
    result = await prisma.$transaction(async (tx) => {
      const draft = await tx.releaseNoteDraft.create({ data: {
        activationId: activationKey, productionSha: latest.productionSha, verifiedAt: latest.verifiedAt,
        verificationEvidence: `Owner-reviewed weekly batch: ${selected.filter((source) => source.kind === "verified").length} verified automatic deployments and ${selected.filter((source) => source.kind === "manual").length} owner-attested fallback summaries.`,
        title: "Dusk weekly update", body: summaryBody, ownerDiscordUserId: input.userId,
        weeklyScheduleKey: input.scheduleKey,
      } });
      const manualIds = selected.filter((source) => source.kind === "manual").map((source) => source.id);
      const verifiedIds = selected.filter((source) => source.kind === "verified").map((source) => source.id);
      const [linkedManual, linkedVerified] = await Promise.all([
        manualIds.length ? tx.releaseNoteActivationSummary.updateMany({ where: { id: { in: manualIds }, weeklyDraftId: null }, data: { weeklyDraftId: draft.id } }) : Promise.resolve({ count: 0 }),
        verifiedIds.length ? tx.releaseNoteVerifiedActivation.updateMany({ where: { id: { in: verifiedIds }, weeklyDraftId: null }, data: { weeklyDraftId: draft.id } }) : Promise.resolve({ count: 0 }),
      ]);
      if (linkedManual.count + linkedVerified.count !== selected.length) throw new ReleaseAnnouncementError("Activation summaries changed during weekly draft creation. Try the next scheduled check.");
      return draft;
    });
  } catch (error) {
    const duplicateScheduleKey = error && typeof error === "object" && "code" in error && error.code === "P2002";
    if (!duplicateScheduleKey) throw error;
    const concurrent = await prisma.releaseNoteDraft.findUnique({ where: { weeklyScheduleKey: input.scheduleKey } });
    if (concurrent) return { status: "existing" as const, draft: concurrent };
    throw error;
  }
  return { status: "created" as const, draft: result, sourceCount: selected.length };
}

export async function claimReleaseDraftNotification(input: { userId: string; draftId: string; revision: number; now: Date }) {
  requireOwner(input.userId);
  const token = randomUUID();
  const claimed = await prisma.releaseNoteDraft.updateMany({ where: {
    id: input.draftId, ownerDiscordUserId: input.userId, revision: input.revision,
    status: { in: [ReleaseNoteStatus.DRAFT, ReleaseNoteStatus.DEFERRED] },
    ownerNotificationStatus: ReleaseNoteOwnerNotificationStatus.PENDING,
    OR: [{ deferredUntil: null }, { deferredUntil: { lte: input.now } }],
  }, data: { ownerNotificationStatus: ReleaseNoteOwnerNotificationStatus.CLAIMED, ownerNotificationToken: token } });
  return claimed.count === 1 ? token : null;
}

export async function finishReleaseDraftNotification(input: { draftId: string; token: string; outcome: "sent" | "unknown" }) {
  return prisma.releaseNoteDraft.updateMany({ where: {
    id: input.draftId, ownerNotificationStatus: ReleaseNoteOwnerNotificationStatus.CLAIMED, ownerNotificationToken: input.token,
  }, data: input.outcome === "sent" ? {
    ownerNotificationStatus: ReleaseNoteOwnerNotificationStatus.SENT, ownerNotifiedAt: new Date(), ownerNotificationToken: null,
  } : { ownerNotificationStatus: ReleaseNoteOwnerNotificationStatus.UNKNOWN },
  });
}

/** Purpose: claim and privately notify the owner without sending duplicate weekly draft DMs. */
export async function notifyWeeklyReleaseDraft(client: Client, draft: ReleaseNoteDraftView & { ownerDiscordUserId: string }): Promise<boolean> {
  const token = await claimReleaseDraftNotification({ userId: draft.ownerDiscordUserId, draftId: draft.id, revision: draft.revision, now: new Date() });
  if (!token) return false;
  try {
    const owner = await client.users.fetch(draft.ownerDiscordUserId);
    const dm = await owner.createDM();
    await dm.send({ content: "Your configured weekly Dusk release note is ready for private review. It is not public until you publish it.", embeds: [renderReleaseNoteDraft(draft)], components: releaseNoteDraftControls(draft.id, draft.revision), allowedMentions: { parse: [] } });
    await finishReleaseDraftNotification({ draftId: draft.id, token, outcome: "sent" });
    return true;
  } catch {
    await finishReleaseDraftNotification({ draftId: draft.id, token, outcome: "unknown" });
    return false;
  }
}

/** Owner-only restart recovery: rotate the attempt token before inspecting or retrying an interrupted operation. */
export async function fenceInterruptedReleaseDelivery(input: { userId: string; publicReleaseNoteId: string; expectedAttemptToken: string }) {
  requireOwner(input.userId);
  if (!isReleaseAnnouncementEnabled()) throw new ReleaseAnnouncementError("Release announcements are disabled.");
  const delivery = await prisma.releaseNoteDiscordDelivery.findUniqueOrThrow({ where: { publicReleaseNoteId: input.publicReleaseNoteId } });
  if (delivery.claimToken !== input.expectedAttemptToken ||
      (delivery.status !== ReleaseNoteDeliveryStatus.CLAIMED && delivery.crosspostStatus !== ReleaseNoteCrosspostStatus.CLAIMED)) {
    throw new ReleaseAnnouncementError("That delivery attempt is stale. Reopen the latest recovery state.");
  }
  const nextToken = randomUUID();
  const fenced = await prisma.releaseNoteDiscordDelivery.updateMany({ where: {
    publicReleaseNoteId: input.publicReleaseNoteId, claimToken: input.expectedAttemptToken,
    ...(delivery.status === ReleaseNoteDeliveryStatus.CLAIMED ? { status: ReleaseNoteDeliveryStatus.CLAIMED } : { crosspostStatus: ReleaseNoteCrosspostStatus.CLAIMED }),
  }, data: delivery.status === ReleaseNoteDeliveryStatus.CLAIMED ? {
    status: ReleaseNoteDeliveryStatus.UNKNOWN, claimToken: nextToken, lastFailureCode: "owner_fenced_interrupted_send",
  } : {
    crosspostStatus: ReleaseNoteCrosspostStatus.UNKNOWN, claimToken: nextToken, lastFailureCode: "owner_fenced_interrupted_crosspost",
  } });
  if (fenced.count !== 1) throw new ReleaseAnnouncementError("The attempt changed while fencing. Nothing was retried.");
  return { status: "fenced" as const, attemptToken: nextToken, deliveryStatus: delivery.status, crosspostStatus: delivery.crosspostStatus };
}
