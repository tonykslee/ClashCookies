/**
 * Purpose: Discord handlers for FWA recruitment onboarding inside a ticket. Every handler
 * revalidates the ticket, the actor and the submission revision through TicketRecruitmentService;
 * nothing here trusts a custom id beyond locating the ticket.
 */
import {
  ActionRowBuilder,
  ButtonInteraction,
  FileUploadBuilder,
  LabelBuilder,
  ModalBuilder,
  ModalSubmitInteraction,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
  TextInputBuilder,
  TextInputStyle,
  type TextChannel,
} from "discord.js";
import { dozzleLog } from "../helper/dozzleLogger";
import type { CoCService } from "../services/CoCService";
import { PlayerLinkVerificationService } from "../services/PlayerLinkVerificationService";
import { createPlayerLink } from "../services/PlayerLinkService";
import {
  EvidenceSendAmbiguousError,
  ticketRecruitmentService,
  type RecruitmentContext,
} from "../services/tickets/TicketRecruitmentService";
import { describeTicketError } from "../services/tickets/ticketErrorLog";
import {
  MAX_RECRUITMENT_ACCOUNTS,
  RECRUITMENT_PREFIX,
  REC_ACCOUNTS,
  REC_APPROVE,
  REC_DONE,
  REC_LINK,
  REC_LINK_MODAL,
  REC_PICK,
  REC_PREFS,
  REC_PREF_FAMILY,
  REC_PREF_TYPE,
  REC_REJECT,
  REC_REJECT_MODAL,
  REC_REVIEW_PICK,
  REC_SUBMIT_MODAL,
  REC_WEIGHT,
  REC_WEIGHT_PICK,
  SCREENSHOT_NOTE,
  buildDecisionRow,
  buildPreferenceComponents,
  evidenceUrlFor,
  describePreferences,
  parseDecisionKey,
} from "../services/tickets/ticketRecruitmentView";
import { TicketConfigError } from "../services/tickets/ticketValidation";
import { CLAIM_NOTE_LIMIT, WeightConflictUnconfirmedError, formatExpectedStorage, rejectionReasonsFor } from "../services/WeightClaimReview";

const service = ticketRecruitmentService;
const GENERIC_FAILURE = "Something went wrong. Nothing was lost; try again shortly.";

/** Purpose: whether an interaction belongs to the recruitment flow. */
export function isTicketRecruitmentCustomId(customId: string): boolean {
  return customId.startsWith(RECRUITMENT_PREFIX);
}

/** Purpose: turn a thrown error into a private message, logging only a safe description. */
function failureText(error: unknown, event: string): string {
  if (error instanceof TicketConfigError) return error.message;
  dozzleLog.warn(`[ticket-recruitment] event=${event} ${describeTicketError(error)}`);
  return GENERIC_FAILURE;
}

/** Purpose: the user-visible name of a linked account. */
function accountLabel(name: string | null, tag: string): string {
  return (name ? `${name} (${tag})` : tag).slice(0, 100);
}

type Replyable = ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction;

/** Purpose: send a private reply whether or not the interaction was already deferred. */
async function say(interaction: Replyable, content: string, components: never[] | unknown[] = []): Promise<void> {
  const payload = { content, components: components as never[], allowedMentions: { parse: [] as never[] } };
  if (interaction.deferred || interaction.replied) await interaction.editReply(payload);
  else await interaction.reply({ ...payload, ephemeral: true });
}

/** Purpose: route a recruitment button click. */
export async function handleRecruitmentButton(interaction: ButtonInteraction, cocService: CoCService): Promise<void> {
  const id = interaction.customId;
  try {
    if (id.startsWith(REC_ACCOUNTS)) return await showAccountPicker(interaction, id.slice(REC_ACCOUNTS.length));
    if (id.startsWith(REC_LINK)) return await showLinkModal(interaction, id.slice(REC_LINK.length));
    if (id.startsWith(REC_WEIGHT)) return await showWeightPicker(interaction, id.slice(REC_WEIGHT.length));
    if (id.startsWith(REC_PREFS)) return await showPreferences(interaction, id.slice(REC_PREFS.length));
    if (id.startsWith(REC_DONE)) return await markDone(interaction, id.slice(REC_DONE.length));
    if (id.startsWith(REC_APPROVE)) return await approve(interaction, cocService, id.slice(REC_APPROVE.length));
    if (id.startsWith(REC_REJECT)) return await showRejectModal(interaction, id.slice(REC_REJECT.length));
  } catch (error) {
    await say(interaction, failureText(error, "button_failed")).catch(() => undefined);
  }
}

/** Purpose: route a recruitment select-menu choice. */
export async function handleRecruitmentSelect(interaction: StringSelectMenuInteraction): Promise<void> {
  const id = interaction.customId;
  try {
    if (id.startsWith(REC_PICK)) return await saveAccounts(interaction, id.slice(REC_PICK.length));
    if (id.startsWith(REC_PREF_TYPE)) return await savePreference(interaction, id.slice(REC_PREF_TYPE.length), "type");
    if (id.startsWith(REC_PREF_FAMILY)) return await savePreference(interaction, id.slice(REC_PREF_FAMILY.length), "family");
    if (id.startsWith(REC_WEIGHT_PICK)) return await showSubmitModal(interaction, id.slice(REC_WEIGHT_PICK.length));
    if (id.startsWith(REC_REVIEW_PICK)) return await showDecision(interaction, id.slice(REC_REVIEW_PICK.length));
  } catch (error) {
    await say(interaction, failureText(error, "select_failed")).catch(() => undefined);
  }
}

/** Purpose: route a recruitment modal submission. */
export async function handleRecruitmentModal(interaction: ModalSubmitInteraction, cocService: CoCService): Promise<void> {
  const id = interaction.customId;
  try {
    if (id.startsWith(REC_LINK_MODAL)) return await submitLink(interaction, cocService, id.slice(REC_LINK_MODAL.length));
    if (id.startsWith(REC_SUBMIT_MODAL)) return await submitClaim(interaction, id.slice(REC_SUBMIT_MODAL.length));
    if (id.startsWith(REC_REJECT_MODAL)) return await submitReject(interaction, id.slice(REC_REJECT_MODAL.length));
  } catch (error) {
    await say(interaction, failureText(error, "modal_failed")).catch(() => undefined);
  }
}

// ---- applicant ----------------------------------------------------------------------------------

/** Purpose: confirm the applicant for a button on the opening message. */
async function applicant(interaction: ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction, ticketId: string, onOpening = false) {
  if (!interaction.inGuild() || !interaction.guild) throw new TicketConfigError("Tickets only work in a server.");
  return service.requireApplicant({
    guild: interaction.guild,
    ticketId,
    userId: interaction.user.id,
    channelId: interaction.channelId ?? "",
    messageId: onOpening && "message" in interaction && interaction.message ? interaction.message.id : undefined,
  });
}

/** Purpose: let the applicant choose which linked accounts they will join with. */
async function showAccountPicker(interaction: ButtonInteraction, ticketId: string): Promise<void> {
  await interaction.deferReply({ ephemeral: true });
  const ctx = await applicant(interaction, ticketId, true);
  const links = await service.listApplicantLinks(ctx.ticket.openerUserId);
  if (links.length === 0) {
    await say(interaction, "You have no linked accounts yet. Press **Link Account** first.");
    return;
  }
  const { accounts } = await service.getState(ticketId);
  const chosen = new Set(accounts.map((account) => account.playerTag));
  const shown = links.slice(0, 25);
  const menu = new StringSelectMenuBuilder()
    .setCustomId(`${REC_PICK}${ticketId}`)
    .setPlaceholder("Accounts you intend to join with")
    .setMinValues(1)
    .setMaxValues(Math.min(MAX_RECRUITMENT_ACCOUNTS, shown.length))
    .addOptions(
      shown.map((link) => ({
        label: accountLabel(link.playerName, link.playerTag),
        value: link.playerTag,
        description: link.verified ? "Verified link" : "Link not token-verified",
        default: chosen.has(link.playerTag),
      })),
    );
  await say(interaction, `Choose up to ${MAX_RECRUITMENT_ACCOUNTS} accounts you intend to join with.`, [
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu),
  ]);
}

/** Purpose: store the applicant's chosen accounts and delete screenshot copies of dropped ones. */
async function saveAccounts(interaction: StringSelectMenuInteraction, ticketId: string): Promise<void> {
  await interaction.deferUpdate();
  const ctx = await applicant(interaction, ticketId);
  const { selected } = await service.selectAccounts(ctx, [...interaction.values], interaction.guild!);
  await interaction.editReply({
    content: `Selected: ${selected.map((account) => `\`${account.playerTag}\``).join(", ")}. Use **Add Weight** for each, then **Done**.`,
    components: [],
  });
  await service.syncReviewPanelSafely(interaction.guild!, ticketId);
}

/** Purpose: ask for a player tag and API token, reusing the verified-linking services. */
async function showLinkModal(interaction: ButtonInteraction, ticketId: string): Promise<void> {
  await applicant(interaction, ticketId, true);
  const modal = new ModalBuilder()
    .setCustomId(`${REC_LINK_MODAL}${ticketId}`)
    .setTitle("Link Account")
    .addLabelComponents(
      new LabelBuilder()
        .setLabel("Player tag")
        .setTextInputComponent(new TextInputBuilder().setCustomId("tag").setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(15)),
      new LabelBuilder()
        .setLabel("API token (in-game Settings, More Settings)")
        .setTextInputComponent(new TextInputBuilder().setCustomId("token").setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(16)),
    );
  await interaction.showModal(modal);
}

/** Purpose: link the account to the applicant and verify it with their token. The token is never echoed. */
async function submitLink(interaction: ModalSubmitInteraction, cocService: CoCService, ticketId: string): Promise<void> {
  await interaction.deferReply({ ephemeral: true });
  await applicant(interaction, ticketId);
  const tag = interaction.fields.getTextInputValue("tag");
  const token = interaction.fields.getTextInputValue("token");
  const created = await createPlayerLink({ playerTag: tag, targetDiscordUserId: interaction.user.id, selfService: true });
  if (created.outcome === "invalid_tag") {
    await say(interaction, "That is not a valid Clash tag.");
    return;
  }
  if (created.outcome === "already_linked_to_other_user") {
    await say(interaction, `${created.playerTag} is linked to another Discord user, so it cannot be linked here.`);
    return;
  }
  if (created.outcome !== "created" && created.outcome !== "already_linked_to_you") {
    await say(interaction, "That account could not be linked.");
    return;
  }
  const verified = await new PlayerLinkVerificationService(cocService).verifyPlayerToken({
    playerTag: created.playerTag,
    discordUserId: interaction.user.id,
    token,
  });
  await say(
    interaction,
    verified.outcome === "verified"
      ? `${created.playerTag} is linked and verified. Press **Accounts** to select it.`
      : `${created.playerTag} is linked, but the token did not verify it (${verified.outcome.replace(/_/g, " ")}). Check the token and try Link Account again.`,
  );
}

/** Purpose: choose which selected account a weight and screenshot are for. */
async function showWeightPicker(interaction: ButtonInteraction, ticketId: string): Promise<void> {
  await interaction.deferReply({ ephemeral: true });
  const ctx = await applicant(interaction, ticketId, true);
  const { accounts } = await service.getState(ctx.ticket.id);
  if (accounts.length === 0) {
    await say(interaction, "Select the accounts you are joining with first: press **Accounts**.");
    return;
  }
  const menu = new StringSelectMenuBuilder()
    .setCustomId(`${REC_WEIGHT_PICK}${ticketId}`)
    .setPlaceholder("Account to add weight and base for")
    .addOptions(
      accounts.map((account) => ({
        label: accountLabel(account.playerName, account.playerTag),
        value: account.playerTag,
        description: `Weight ${account.weightStatus.toLowerCase()} · base ${account.baseStatus.toLowerCase()}`,
      })),
    );
  await say(interaction, "Which account?", [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)]);
}

/** Purpose: open the weight and base-screenshot form for one selected account. */
async function showSubmitModal(interaction: StringSelectMenuInteraction, ticketId: string): Promise<void> {
  await applicant(interaction, ticketId);
  const tag = interaction.values[0];
  if (!tag) throw new TicketConfigError("Choose an account.");
  const modal = new ModalBuilder()
    .setCustomId(`${REC_SUBMIT_MODAL}${ticketId}:${tag}`)
    .setTitle("Weight and base")
    .addLabelComponents(
      new LabelBuilder()
        .setLabel(`Claimed weight for ${tag}`)
        .setTextInputComponent(new TextInputBuilder().setCustomId("weight").setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(12)),
      new LabelBuilder()
        .setLabel("Active FWA war base screenshot")
        .setFileUploadComponent(new FileUploadBuilder().setCustomId("base").setRequired(false).setMinValues(0).setMaxValues(1)),
    );
  await interaction.showModal(modal);
}

/**
 * Purpose: record a claimed weight and/or a base screenshot. A claim never reaches effective weight.
 * The screenshot is copied into the ticket as a deletable bot message; only the message id is kept.
 */
async function submitClaim(interaction: ModalSubmitInteraction, rest: string): Promise<void> {
  await interaction.deferReply({ ephemeral: true });
  const separator = rest.indexOf(":");
  const ticketId = rest.slice(0, separator);
  const tag = rest.slice(separator + 1);
  const ctx = await applicant(interaction, ticketId);
  const weightText = interaction.fields.getTextInputValue("weight").trim();
  const file = interaction.fields.getUploadedFiles("base", false)?.first() ?? null;
  if (!weightText && !file) throw new TicketConfigError("Enter a weight, upload a screenshot, or both.");

  const done: string[] = [];
  if (weightText) {
    await service.submitWeight(ctx, tag, weightText);
    done.push("weight saved for review");
  }
  if (file) {
    const channel = interaction.channel as TextChannel | null;
    if (!channel) throw new TicketConfigError("The ticket channel could not be found.");
    const revision = await service.nextBaseRevision(ctx, tag);
    // The durable fence is taken before anything is downloaded or posted, so closing waits for it.
    const uploadToken = await service.beginUpload(ctx);
    try {
      const copy = await service.relayEvidence(
        channel,
        { url: file.url, name: file.name, contentType: file.contentType, size: file.size },
        { number: ctx.ticket.number, playerTag: tag, revision, ticketId: ctx.ticket.id, uploadToken },
      );
      try {
        await service.recordBase(ctx, interaction.guild!, tag, { channelId: channel.id, messageId: copy.id }, uploadToken);
      } catch (error) {
        // The copy is not recorded, so remove it now. If that fails too it is still labelled, and
        // closing the ticket deletes it before anything is archived.
        await copy.delete().catch((deleteError: unknown) =>
          dozzleLog.warn(`[ticket-recruitment] event=unrecorded_copy_delete_failed ticket=${ctx.ticket.id} ${describeTicketError(deleteError)}`),
        );
        throw error;
      }
    } catch (error) {
      // An ambiguous post keeps the fence until its lease ends; anything else releases it now.
      if (!(error instanceof EvidenceSendAmbiguousError)) {
        await service.endUpload(ctx.ticket.id, uploadToken).catch(() => undefined);
      }
      throw error;
    }
    await service.endUpload(ctx.ticket.id, uploadToken).catch(() => undefined);
    done.push("base screenshot saved for review");
  }
  await say(interaction, `${tag}: ${done.join(" and ")}. Press **Done** when every account is ready.`);
  await service.syncReviewPanelSafely(interaction.guild!, ticketId);
}

/** Purpose: show the applicant's saved preferences with pickers to change them while the ticket is open. */
async function showPreferences(interaction: ButtonInteraction, ticketId: string): Promise<void> {
  await interaction.deferReply({ ephemeral: true });
  const ctx = await applicant(interaction, ticketId, true);
  const { recruitment } = await service.getState(ctx.ticket.id);
  await say(interaction, describePreferences(recruitment ?? {}), buildPreferenceComponents(ticketId, recruitment ?? {}));
}

/** Purpose: save one preference, refresh the private pickers and update the review panel in place. */
async function savePreference(interaction: StringSelectMenuInteraction, ticketId: string, field: "type" | "family"): Promise<void> {
  await interaction.deferUpdate();
  const ctx = await applicant(interaction, ticketId);
  const value = interaction.values[0] ?? "";
  const saved = await service.savePreferences(
    ctx,
    field === "type" ? { preferredType: value } : { familyFriendlyRequired: value === "required" ? true : value === "none" ? false : undefined },
  );
  await interaction.editReply({
    content: describePreferences(saved),
    components: buildPreferenceComponents(ticketId, saved) as never[],
  });
  await service.syncReviewPanelSafely(interaction.guild!, ticketId);
}

/** Purpose: the applicant marks the application ready; the review panel is posted or refreshed. */
async function markDone(interaction: ButtonInteraction, ticketId: string): Promise<void> {
  await interaction.deferReply({ ephemeral: true });
  const ctx = await applicant(interaction, ticketId, true);
  const { firstTime } = await service.markReady(ctx);
  await service.syncReviewPanel(interaction.guild!, ticketId);
  await say(
    interaction,
    firstTime
      ? "Thanks. Your application is ready and staff have been notified."
      : "Your application was updated for staff.",
  );
}

// ---- staff --------------------------------------------------------------------------------------

/** Purpose: confirm staff for a decision control. */
async function staff(interaction: ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction, ticketId: string): Promise<RecruitmentContext> {
  if (!interaction.inGuild() || !interaction.guild) throw new TicketConfigError("Tickets only work in a server.");
  return service.requireStaff({
    guild: interaction.guild,
    ticketId,
    userId: interaction.user.id,
    channelId: interaction.channelId ?? "",
  });
}

/** Purpose: show Approve / Reject for the exact item and revision the rep picked. */
async function showDecision(interaction: StringSelectMenuInteraction, ticketId: string): Promise<void> {
  await interaction.deferReply({ ephemeral: true });
  const ctx = await staff(interaction, ticketId);
  const [accountId, kind, revisionText] = (interaction.values[0] ?? "").split(":");
  const revision = Number(revisionText);
  if (!accountId || (kind !== "w" && kind !== "b") || !Number.isInteger(revision)) {
    throw new TicketConfigError("That item is no longer available.");
  }
  const account = await service.loadForDecision(ctx, accountId);
  const component = kind === "w" ? "weight" : "base";
  const current = component === "weight" ? account.weightRevision : account.baseRevision;
  if (current !== revision) throw new TicketConfigError("That submission changed. Pick it again from the panel.");
  const summary =
    component === "weight"
      ? `**${account.playerTag}** claimed weight **${account.claimedWeight?.toLocaleString("en-US") ?? "?"}**.\n${formatExpectedStorage(account.claimedWeight)}\n${SCREENSHOT_NOTE}`
      : `**${account.playerTag}** base screenshot (linked below).`;
  await say(interaction, summary, [
    buildDecisionRow(ticketId, accountId, component, revision, null, evidenceUrlFor(interaction.guildId!, account)),
  ]);
}

/**
 * Purpose: approve one revision. A weight that crosses an existing entry is refused by the service
 * until the rep confirms the entry they were shown, with a second, explicit press.
 */
async function approve(interaction: ButtonInteraction, cocService: CoCService, rest: string): Promise<void> {
  const key = parseDecisionKey(rest);
  if (!key) throw new TicketConfigError("That control is no longer valid.");
  await interaction.deferUpdate();
  const ctx = await staff(interaction, key.ticketId);
  try {
    const account = await service.decide({
      ctx,
      guild: interaction.guild!,
      actorId: interaction.user.id,
      accountId: key.accountId,
      component: key.component,
      revision: key.revision,
      decision: "APPROVE",
      channelId: interaction.channelId,
      cocService,
      acknowledgedToken: key.ackToken,
    });
    await interaction.editReply({ content: `Approved ${key.component} for ${account.playerTag}.`, components: [] });
  } catch (error) {
    if (error instanceof WeightConflictUnconfirmedError && error.token) {
      // Show the storage of the weight being confirmed (the conflict's own claimed weight) and the screenshot link.
      const shown = await service.loadForDecision(ctx, key.accountId).catch(() => null);
      await interaction.editReply({
        content: `${error.describe()}\n${formatExpectedStorage(error.claimedWeight)}\nPress **Approve anyway** to record this claim over that entry.`,
        components: [
          buildDecisionRow(key.ticketId, key.accountId, "weight", key.revision, error.token, shown ? evidenceUrlFor(interaction.guildId!, shown) : null),
        ],
      });
      return;
    }
    throw error;
  }
  await service.syncReviewPanelSafely(interaction.guild!, key.ticketId);
}

/** Purpose: collect rejection reasons for the exact revision shown. */
async function showRejectModal(interaction: ButtonInteraction, rest: string): Promise<void> {
  const key = parseDecisionKey(rest);
  if (!key) throw new TicketConfigError("That control is no longer valid.");
  const ctx = await staff(interaction, key.ticketId);
  const account = await service.loadForDecision(ctx, key.accountId);
  const current = key.component === "weight" ? account.weightRevision : account.baseRevision;
  if (current !== key.revision) throw new TicketConfigError("That submission changed. Pick it again from the panel.");
  const reasons = rejectionReasonsFor(key.component);
  const modal = new ModalBuilder()
    .setCustomId(`${REC_REJECT_MODAL}${rest}`)
    .setTitle(`Reject ${key.component}`)
    .addLabelComponents(
      new LabelBuilder()
        .setLabel("Correction reasons")
        .setStringSelectMenuComponent(
          new StringSelectMenuBuilder()
            .setCustomId("reasons")
            .setMinValues(1)
            .setMaxValues(reasons.length)
            .addOptions(reasons.map((reason) => ({ label: reason.label, value: reason.value }))),
        ),
      new LabelBuilder()
        .setLabel("Note for the applicant (required for Other)")
        .setTextInputComponent(
          new TextInputBuilder().setCustomId("note").setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(CLAIM_NOTE_LIMIT),
        ),
    );
  await interaction.showModal(modal);
}

/** Purpose: apply a rejection to the exact revision the rep was shown. */
async function submitReject(interaction: ModalSubmitInteraction, rest: string): Promise<void> {
  const key = parseDecisionKey(rest);
  if (!key) throw new TicketConfigError("That control is no longer valid.");
  await interaction.deferReply({ ephemeral: true });
  const ctx = await staff(interaction, key.ticketId);
  const account = await service.decide({
    ctx,
    guild: interaction.guild!,
    actorId: interaction.user.id,
    accountId: key.accountId,
    component: key.component,
    revision: key.revision,
    decision: "REJECT",
    reasons: [...interaction.fields.getStringSelectValues("reasons")],
    note: interaction.fields.getTextInputValue("note"),
    channelId: interaction.channelId,
  });
  await say(interaction, `Rejected ${key.component} for ${account.playerTag}. The applicant sees the reasons on the panel.`);
  await service.syncReviewPanelSafely(interaction.guild!, key.ticketId);
}
