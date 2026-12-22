import {
  ActionRowBuilder,
  ApplicationCommandOptionType,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  Client,
  EmbedBuilder,
  ModalBuilder,
  ModalSubmitInteraction,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { Command } from "../Command";
import { CoCService } from "../services/CoCService";
import {
  createReleaseDraft,
  claimReleaseDraftNotification,
  deferReleaseDraft,
  deliverReleaseNoteOnce,
  editReleaseDraft,
  fenceInterruptedReleaseDelivery,
  finishReleaseDraftNotification,
  getReleaseDraftForOwner,
  isReleaseAnnouncementEnabled,
  publishReleaseDraft,
  recordReleaseActivationSummary,
  reconcileReleaseNoteDelivery,
  reconcileReleaseNoteCrosspost,
  resumePendingReleaseNoteCrosspost,
  retryReleaseNoteCrosspost,
  ReleaseAnnouncementError,
} from "../services/ReleaseAnnouncementService";
import { prisma } from "../prisma";

const ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function ownerOnly(userId: string): void {
  if (!process.env.DUSK_PLATFORM_OWNER_ID || userId !== process.env.DUSK_PLATFORM_OWNER_ID) {
    throw new ReleaseAnnouncementError("Only the configured platform owner can manage release notes.");
  }
  if (!isReleaseAnnouncementEnabled()) throw new ReleaseAnnouncementError("Release announcements are disabled.");
}

function parseDate(value: string): Date {
  const result = new Date(value);
  if (!value.trim() || !Number.isFinite(result.getTime())) throw new ReleaseAnnouncementError("Enter a complete ISO date/time with timezone, such as 2026-12-30T15:00:00Z.");
  return result;
}

function controls(draftId: string, revision: number) {
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`rnotes:preview:${draftId}:${revision}`).setLabel("Preview").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`rnotes:edit:${draftId}:${revision}`).setLabel("Edit").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`rnotes:defer:${draftId}:${revision}`).setLabel("Defer").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`rnotes:publish:${draftId}:${revision}`).setLabel("Publish").setStyle(ButtonStyle.Success),
  )];
}

function renderDraft(draft: { id: string; revision: number; title: string; body: string; productionSha: string; activationId: string; verifiedAt: Date; verificationEvidence: string; deferredUntil?: Date | null }) {
  return new EmbedBuilder().setColor(0xb5a1ff).setTitle(draft.title).setDescription(draft.body)
    .addFields(
      { name: "Draft revision", value: String(draft.revision), inline: true },
      { name: "Verified production SHA", value: `\`${draft.productionSha}\``, inline: true },
      { name: "Activation identity", value: `\`${draft.activationId}\``, inline: true },
      { name: "Owner-attested evidence", value: draft.verificationEvidence.slice(0, 1000) },
      { name: "Verified at", value: draft.verifiedAt.toISOString(), inline: true },
      ...(draft.deferredUntil ? [{ name: "Deferred until", value: draft.deferredUntil.toISOString(), inline: true }] : []),
    ).setFooter({ text: "Private owner draft · not public until Publish" });
}

async function openOwnerDm(interaction: ChatInputCommandInteraction, payload: { content?: string; embeds?: EmbedBuilder[]; components?: ReturnType<typeof controls> }) {
  const dm = await interaction.user.createDM();
  await dm.send({ ...payload, allowedMentions: { parse: [] } });
  await interaction.reply({ content: "Sent to your private Dusk DM.", ephemeral: true });
}

const command: Command = {
  name: "release-notes",
  description: "Privately manage owner-reviewed release announcement drafts",
  options: [
    { name: "draft", description: "Create a manually curated draft for an owner-verified activation", type: ApplicationCommandOptionType.Subcommand, options: [
      { name: "activation_id", description: "Exact verified activation identity", type: ApplicationCommandOptionType.String, required: true, max_length: 128 },
      { name: "production_sha", description: "Full deployed 40-character SHA", type: ApplicationCommandOptionType.String, required: true, min_length: 40, max_length: 40 },
      { name: "verified_at", description: "ISO date/time when healthy activation was verified", type: ApplicationCommandOptionType.String, required: true, max_length: 40 },
      { name: "evidence", description: "Owner-reviewed runtime receipt/health evidence reference; never include secrets", type: ApplicationCommandOptionType.String, required: true, max_length: 1000 },
      { name: "title", description: "User-facing title", type: ApplicationCommandOptionType.String, required: true, max_length: 256 },
      { name: "body", description: "Manually curated user-facing copy (max 4096 characters)", type: ApplicationCommandOptionType.String, required: true, max_length: 4096 },
    ] },
    { name: "test-preview", description: "Preview copy privately without saving or publishing", type: ApplicationCommandOptionType.Subcommand, options: [
      { name: "title", description: "Preview title", type: ApplicationCommandOptionType.String, required: true, max_length: 256 },
      { name: "body", description: "Preview copy", type: ApplicationCommandOptionType.String, required: true, max_length: 4096 },
    ] },
    { name: "summary", description: "Record an owner-attested verified production activation for the next weekly draft", type: ApplicationCommandOptionType.Subcommand, options: [
      { name: "activation_id", description: "Exact production activation identity", type: ApplicationCommandOptionType.String, required: true, max_length: 128 },
      { name: "production_sha", description: "Full deployed 40-character SHA", type: ApplicationCommandOptionType.String, required: true, min_length: 40, max_length: 40 },
      { name: "verified_at", description: "ISO date/time when healthy activation was verified", type: ApplicationCommandOptionType.String, required: true, max_length: 40 },
      { name: "evidence", description: "Owner-reviewed activation evidence reference; no secrets", type: ApplicationCommandOptionType.String, required: true, max_length: 1000 },
      { name: "summary", description: "Meaningful user-facing change summary", type: ApplicationCommandOptionType.String, required: true, max_length: 600 },
    ] },
    { name: "open", description: "Open a persisted owner draft by ID", type: ApplicationCommandOptionType.Subcommand, options: [
      { name: "draft_id", description: "Draft ID", type: ApplicationCommandOptionType.String, required: true, max_length: 64 },
    ] },
    { name: "recover", description: "Inspect and recover a persisted Discord delivery by public release record ID", type: ApplicationCommandOptionType.Subcommand, options: [
      { name: "release_id", description: "Public release record ID", type: ApplicationCommandOptionType.String, required: true, max_length: 64 },
    ] },
  ],
  async run(_client: Client, interaction: ChatInputCommandInteraction, _coc: CoCService) {
    ownerOnly(interaction.user.id);
    const action = interaction.options.getSubcommand();
    if (action === "test-preview") {
      const title = interaction.options.getString("title", true);
      const body = interaction.options.getString("body", true);
      if (!title.trim() || title.length > 256 || !body.trim() || body.length > 4096) throw new ReleaseAnnouncementError("Preview copy exceeds Discord's embed limits.");
      await openOwnerDm(interaction, { content: "One-off preview only. This was not saved, published, or sent to the announcement channel.", embeds: [new EmbedBuilder().setColor(0xb5a1ff).setTitle(title).setDescription(body)] });
      return;
    }
    if (action === "draft") {
      const draft = await createReleaseDraft({
        userId: interaction.user.id,
        activationId: interaction.options.getString("activation_id", true),
        productionSha: interaction.options.getString("production_sha", true),
        verifiedAt: parseDate(interaction.options.getString("verified_at", true)),
        verificationEvidence: interaction.options.getString("evidence", true),
        title: interaction.options.getString("title", true),
        body: interaction.options.getString("body", true),
      });
      await openOwnerDm(interaction, { embeds: [renderDraft(draft)], components: controls(draft.id, draft.revision) });
      return;
    }
    if (action === "summary") {
      const source = await recordReleaseActivationSummary({
        userId: interaction.user.id, activationId: interaction.options.getString("activation_id", true),
        productionSha: interaction.options.getString("production_sha", true), verifiedAt: parseDate(interaction.options.getString("verified_at", true)),
        verificationEvidence: interaction.options.getString("evidence", true), summary: interaction.options.getString("summary", true),
      });
      await interaction.reply({ content: `Recorded owner-attested production activation summary ${source.id} for the next configured weekly draft.`, ephemeral: true, allowedMentions: { parse: [] } });
      return;
    }
    if (action === "recover") {
      const releaseId = interaction.options.getString("release_id", true);
      if (!ID_RE.test(releaseId)) throw new ReleaseAnnouncementError("Invalid public release identity.");
      const delivery = await prisma.releaseNoteDiscordDelivery.findUniqueOrThrow({ where: { publicReleaseNoteId: releaseId } });
      const dm = await interaction.user.createDM();
      const buttons = [];
      if (delivery.status === "UNKNOWN" && delivery.claimToken) {
        buttons.push(new ButtonBuilder().setCustomId(`rnotes:reconcile:${releaseId}:${delivery.claimToken}:adopt`).setLabel("Adopt exact existing message").setStyle(ButtonStyle.Secondary));
        buttons.push(new ButtonBuilder().setCustomId(`rnotes:reconcile:${releaseId}:${delivery.claimToken}:retry`).setLabel("Confirm no post and retry").setStyle(ButtonStyle.Danger));
      } else if (delivery.status === "CLAIMED" && delivery.claimToken) {
        buttons.push(new ButtonBuilder().setCustomId(`rnotes:fence:${releaseId}:${delivery.claimToken}`).setLabel("Fence interrupted send").setStyle(ButtonStyle.Danger));
      }
      if (delivery.status === "SENT" && ["UNKNOWN", "CLAIMED"].includes(delivery.crosspostStatus) && delivery.claimToken) {
        buttons.push(new ButtonBuilder().setCustomId(`rnotes:crosspost:${releaseId}:${delivery.claimToken}`).setLabel("Check/reconcile native crosspost").setStyle(ButtonStyle.Secondary));
        if (delivery.crosspostStatus === "CLAIMED") buttons.push(new ButtonBuilder().setCustomId(`rnotes:fence:${releaseId}:${delivery.claimToken}`).setLabel("Fence interrupted crosspost").setStyle(ButtonStyle.Danger));
      }
      if (delivery.status === "SENT" && delivery.crosspostStatus === "PENDING" && delivery.messageId) {
        buttons.push(new ButtonBuilder().setCustomId(`rnotes:xpost-pending:${releaseId}:${delivery.messageId}`).setLabel("Resume pending native crosspost").setStyle(ButtonStyle.Secondary));
      }
      await dm.send({ content: `Delivery recovery for ${releaseId}: source=${delivery.status}; crosspost=${delivery.crosspostStatus}. A retry always requires inspecting the exact attempt first.`, components: buttons.length ? [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)] : [], allowedMentions: { parse: [] } });
      await interaction.reply({ content: "Sent the current recovery controls to your private Dusk DM.", ephemeral: true });
      return;
    }
    const draftId = interaction.options.getString("draft_id", true);
    if (!ID_RE.test(draftId)) throw new ReleaseAnnouncementError("Invalid draft ID.");
    const draft = await getReleaseDraftForOwner({ userId: interaction.user.id, draftId });
    await openOwnerDm(interaction, { embeds: [renderDraft(draft)], components: controls(draft.id, draft.revision) });
  },
};

export const ReleaseNotes = command;
export const isReleaseNoteButton = (id: string): boolean => id.startsWith("rnotes:");
export const isReleaseNoteModal = (id: string): boolean => id.startsWith("rnotem:");

export async function notifyWeeklyReleaseDraft(client: Client, draft: { id: string; revision: number; ownerDiscordUserId: string; title: string; body: string; productionSha: string; activationId: string; verifiedAt: Date; verificationEvidence: string; deferredUntil?: Date | null }) {
  const token = await claimReleaseDraftNotification({ userId: draft.ownerDiscordUserId, draftId: draft.id, revision: draft.revision, now: new Date() });
  if (!token) return false;
  try {
    const owner = await client.users.fetch(draft.ownerDiscordUserId);
    const dm = await owner.createDM();
    await dm.send({ content: "Your configured weekly Dusk release note is ready for private review. It is not public until you publish it.", embeds: [renderDraft(draft)], components: controls(draft.id, draft.revision), allowedMentions: { parse: [] } });
    await finishReleaseDraftNotification({ draftId: draft.id, token, outcome: "sent" });
    return true;
  } catch {
    await finishReleaseDraftNotification({ draftId: draft.id, token, outcome: "unknown" });
    return false;
  }
}

export async function handleReleaseNoteButton(interaction: ButtonInteraction): Promise<void> {
  ownerOnly(interaction.user.id);
  if (!interaction.channel?.isDMBased()) throw new ReleaseAnnouncementError("Release note controls only work in the owner's private DM.");
  const [, action, rawId, rawRevision, extra] = interaction.customId.split(":");
  if (!ID_RE.test(rawId ?? "")) throw new ReleaseAnnouncementError("Invalid draft identity.");
  if (action === "crosspost") {
    const result = await reconcileReleaseNoteCrosspost({ client: interaction.client, userId: interaction.user.id, publicReleaseNoteId: rawId, expectedAttemptToken: rawRevision });
    if (result.status === "retry-confirmation-required") {
      await interaction.reply({ content: `The exact source message ${result.messageId} is not marked crossposted. If you verified the official Announcement channel and confirmed the previous operation has settled, you may authorize one retry.`, components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(`rnotes:xpost-retry:${rawId}:${rawRevision}`).setLabel("Authorize native crosspost retry").setStyle(ButtonStyle.Danger),
      )], allowedMentions: { parse: [] } });
      return;
    }
    await interaction.reply({ content: `Crosspost reconciliation result: ${result.status}; source message ${result.messageId}.`, allowedMentions: { parse: [] } });
    return;
  }
  if (action === "xpost-retry") {
    const result = await retryReleaseNoteCrosspost({ client: interaction.client, userId: interaction.user.id, publicReleaseNoteId: rawId, expectedAttemptToken: rawRevision });
    await interaction.reply({ content: `Owner-authorized native crosspost retry result: ${result.status}; source message ${result.messageId}.`, allowedMentions: { parse: [] } });
    return;
  }
  if (action === "xpost-pending") {
    const result = await resumePendingReleaseNoteCrosspost({ client: interaction.client, userId: interaction.user.id, publicReleaseNoteId: rawId, expectedMessageId: rawRevision });
    await interaction.reply({ content: `Pending native crosspost result: ${result.status}; source message ${result.messageId}.`, allowedMentions: { parse: [] } });
    return;
  }
  if (action === "fence") {
    const fenced = await fenceInterruptedReleaseDelivery({ userId: interaction.user.id, publicReleaseNoteId: rawId, expectedAttemptToken: rawRevision });
    const buttons: ButtonBuilder[] = [];
    if (fenced.deliveryStatus === "CLAIMED") {
      buttons.push(new ButtonBuilder().setCustomId(`rnotes:reconcile:${rawId}:${fenced.attemptToken}:adopt`).setLabel("Adopt exact existing message").setStyle(ButtonStyle.Secondary));
      buttons.push(new ButtonBuilder().setCustomId(`rnotes:reconcile:${rawId}:${fenced.attemptToken}:retry`).setLabel("Confirm no post and retry").setStyle(ButtonStyle.Danger));
    } else {
      buttons.push(new ButtonBuilder().setCustomId(`rnotes:crosspost:${rawId}:${fenced.attemptToken}`).setLabel("Check/reconcile native crosspost").setStyle(ButtonStyle.Secondary));
    }
    await interaction.reply({ content: "Attempt token fenced. Any late completion from the old attempt cannot change this record. Inspect the exact channel result before authorizing a retry.", components: [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)], allowedMentions: { parse: [] } });
    return;
  }
  if (action === "reconcile") {
    if (extra === "retry") {
      await reconcileReleaseNoteDelivery({ client: interaction.client, userId: interaction.user.id, publicReleaseNoteId: rawId, outcome: "confirmed-no-message", expectedAttemptToken: rawRevision });
      const row = await prisma.releaseNoteDiscordDelivery.findUniqueOrThrow({ where: { publicReleaseNoteId: rawId } });
      const result = await deliverReleaseNoteOnce({ client: interaction.client, publicReleaseNoteId: rawId, channelId: row.channelId });
      await interaction.reply({ content: `Owner-authorized retry result: ${result.status}.`, allowedMentions: { parse: [] } });
      return;
    }
    if (extra === "adopt") {
      const modal = new ModalBuilder().setCustomId(`rnotem:adopt:${rawId}:${rawRevision}`).setTitle("Adopt confirmed source message")
        .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(new TextInputBuilder().setCustomId("message_id").setLabel("Exact bot-authored message ID").setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(20)));
      await interaction.showModal(modal);
      return;
    }
    throw new ReleaseAnnouncementError("Unknown reconciliation action.");
  }
  const revision = Number(rawRevision);
  if (!Number.isSafeInteger(revision) || revision < 1) throw new ReleaseAnnouncementError("Invalid draft revision.");
  if (action === "preview" || action === "edit" || action === "defer") {
    const draft = await getReleaseDraftForOwner({ userId: interaction.user.id, draftId: rawId });
    if (draft.revision !== revision) throw new ReleaseAnnouncementError("This control is stale. Use /release-notes open for the latest revision.");
    if (action === "preview") {
      await interaction.reply({ embeds: [renderDraft(draft)], components: controls(draft.id, draft.revision), allowedMentions: { parse: [] } });
      return;
    }
    const modal = new ModalBuilder().setCustomId(`rnotem:${action}:${draft.id}:${draft.revision}`).setTitle(action === "edit" ? "Edit release draft" : "Defer release draft");
    if (action === "edit") modal.addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(new TextInputBuilder().setCustomId("title").setLabel("User-facing title").setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(256).setValue(draft.title)),
      new ActionRowBuilder<TextInputBuilder>().addComponents(new TextInputBuilder().setCustomId("body").setLabel("User-facing copy").setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(4096).setValue(draft.body)),
    );
    else modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(new TextInputBuilder().setCustomId("until").setLabel("Defer until (ISO time with timezone)").setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(40)));
    await interaction.showModal(modal);
    return;
  }
  if (action === "publish") {
    const draft = await publishReleaseDraft({ userId: interaction.user.id, draftId: rawId, expectedRevision: revision, channelId: process.env.DUSK_RELEASE_ANNOUNCEMENT_CHANNEL_ID ?? "" });
    let delivery;
    try {
      delivery = await deliverReleaseNoteOnce({ client: interaction.client, publicReleaseNoteId: draft.id, channelId: process.env.DUSK_RELEASE_ANNOUNCEMENT_CHANNEL_ID ?? "" });
    } catch {
      const unresolved = await prisma.releaseNoteDiscordDelivery.findUniqueOrThrow({ where: { publicReleaseNoteId: draft.id } });
      const controls = unresolved.claimToken ? [new ButtonBuilder()
        .setCustomId(unresolved.status === "CLAIMED" ? `rnotes:fence:${draft.id}:${unresolved.claimToken}` : `rnotes:reconcile:${draft.id}:${unresolved.claimToken}:adopt`)
        .setLabel(unresolved.status === "CLAIMED" ? "Fence interrupted attempt" : "Adopt exact existing message")
        .setStyle(ButtonStyle.Secondary)] : [];
      if (unresolved.status === "UNKNOWN" && unresolved.claimToken) controls.push(new ButtonBuilder()
        .setCustomId(`rnotes:reconcile:${draft.id}:${unresolved.claimToken}:retry`)
        .setLabel("Confirm no post and retry").setStyle(ButtonStyle.Danger));
      if (unresolved.status === "SENT" && unresolved.crosspostStatus === "PENDING" && unresolved.messageId) controls.push(new ButtonBuilder()
        .setCustomId(`rnotes:xpost-pending:${draft.id}:${unresolved.messageId}`)
        .setLabel("Resume pending native crosspost").setStyle(ButtonStyle.Secondary));
      await interaction.reply({ content: "The public changelog record was published, but Discord delivery needs owner reconciliation. No retry is automatic; reopen it later with /release-notes recover if this DM closes.", components: controls.length ? [new ActionRowBuilder<ButtonBuilder>().addComponents(controls)] : [], allowedMentions: { parse: [] } });
      return;
    }
    if (delivery.status === "crosspost-unknown") {
      await interaction.reply({ content: `The public changelog and source message are confirmed (${delivery.messageId}), but crosspost status is unresolved.`, components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(`rnotes:crosspost:${draft.id}:${(await prisma.releaseNoteDiscordDelivery.findUniqueOrThrow({ where: { publicReleaseNoteId: draft.id } })).claimToken ?? "stale"}`).setLabel("Reconcile native crosspost").setStyle(ButtonStyle.Secondary),
      )], allowedMentions: { parse: [] } });
      return;
    }
    await interaction.reply({ content: delivery.status === "crossposted" || delivery.status === "already-crossposted" ? "Published to the public changelog and delivered/crossposted to the configured Announcement channel." : delivery.status === "not-claimed" ? "Published to the public changelog. A prior delivery claim exists; inspect the delivery record and reconcile before trying again." : "Published to the public changelog; Discord source message is confirmed, but native crosspost remains unresolved.", allowedMentions: { parse: [] } });
    return;
  }
}

export async function handleReleaseNoteModal(interaction: ModalSubmitInteraction): Promise<void> {
  ownerOnly(interaction.user.id);
  if (!interaction.channel?.isDMBased()) throw new ReleaseAnnouncementError("Release note controls only work in the owner's private DM.");
  const [, action, id, rawRevision] = interaction.customId.split(":");
  if (!ID_RE.test(id ?? "")) throw new ReleaseAnnouncementError("Invalid draft identity.");
  const revision = Number(rawRevision);
  if (action === "edit") {
    const draft = await editReleaseDraft({ userId: interaction.user.id, draftId: id, expectedRevision: revision, title: interaction.fields.getTextInputValue("title"), body: interaction.fields.getTextInputValue("body") });
    await interaction.reply({ embeds: [renderDraft(draft)], components: controls(draft.id, draft.revision), allowedMentions: { parse: [] } });
    return;
  }
  if (action === "defer") {
    const draft = await deferReleaseDraft({ userId: interaction.user.id, draftId: id, expectedRevision: revision, until: parseDate(interaction.fields.getTextInputValue("until")) });
    await interaction.reply({ embeds: [renderDraft(draft)], components: controls(draft.id, draft.revision), allowedMentions: { parse: [] } });
    return;
  }
  if (action === "adopt") {
    const result = await reconcileReleaseNoteDelivery({ client: interaction.client, userId: interaction.user.id, publicReleaseNoteId: id, outcome: "message-found", messageId: interaction.fields.getTextInputValue("message_id"), expectedAttemptToken: rawRevision });
    await interaction.reply({ content: `Adopted confirmed Discord source message ${result.messageId}; no new message was sent.`, allowedMentions: { parse: [] } });
  }
}
