/**
 * Purpose: authorized rep-controlled Add Weight for `/accounts` (#2200). It reuses the deferment
 * owner, weight parsing and effective-weight resolution; it adds no weight rule of its own. A weight
 * recorded here is subject to the existing "higher of authoritative and deferred" precedence, and the
 * outcome is reported to the rep explicitly.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ComponentType,
  LabelBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { CommandPermissionService } from "../services/CommandPermissionService";
import type { CoCService } from "../services/CoCService";
import { listPlayerLinksForDiscordUser, normalizePlayerTag } from "../services/PlayerLinkService";
import { prisma } from "../prisma";
import { runWithCoCQueueContext } from "../services/CoCQueueContext";
import {
  WeightConflictUnconfirmedError,
  commitApprovedWeight,
  describeCommitError,
  formatWeightConflict,
  loadEffectiveWeight,
  parseClaimedWeight,
  snapshotAndRequireConfirmation,
} from "../services/WeightClaimReview";

/** Permission targets: the dedicated one, plus the existing /defer add policy, whose grants also apply. */
export const ADD_WEIGHT_PERMISSION_TARGETS = ["accounts:add-weight", "defer:add"];
const permissionService = new CommandPermissionService();
const STEP_TIMEOUT_MS = 60_000;
const MODAL_TIMEOUT_MS = 120_000;
const DENIED = "You are not allowed to add weights.";

/** Purpose: whether this actor may add weights, checked from current roles on every use. */
export async function canAddWeight(
  interaction: Parameters<CommandPermissionService["canUseAnyTarget"]>[1],
): Promise<boolean> {
  try {
    return await permissionService.canUseAnyTarget(ADD_WEIGHT_PERMISSION_TARGETS, interaction);
  } catch {
    // An unverifiable actor is treated as unauthorized.
    return false;
  }
}

/**
 * Purpose: run the select-account, enter-weight, commit flow for one `/accounts` view. Every step
 * re-checks authorization, the guild and that the account is still linked to the viewed member.
 */
export async function runAddWeightFlow(input: {
  button: ButtonInteraction;
  guildId: string;
  targetDiscordUserId: string;
  /** Tags shown on the /accounts view. */
  displayedTags: string[];
  cocService: Pick<CoCService, "getPlayerRaw">;
  onCommitted: () => Promise<void>;
}): Promise<void> {
  const { button } = input;
  await button.deferReply({ ephemeral: true });
  if (button.guildId !== input.guildId || !(await canAddWeight(button))) {
    await button.editReply(DENIED);
    return;
  }
  const displayed = new Set(input.displayedTags);
  const links = (await listPlayerLinksForDiscordUser({ discordUserId: input.targetDiscordUserId }))
    .filter((link) => displayed.has(normalizePlayerTag(link.playerTag)))
    .slice(0, 25);
  if (links.length === 0) {
    await button.editReply("No linked accounts are shown to add a weight to.");
    return;
  }
  const selectId = `${button.customId}:wsel:${button.id}`;
  const reply = await button.editReply({
    content: "Which account is the weight for?",
    components: [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(selectId)
          .setPlaceholder("Account")
          .addOptions(
            links.map((link) => ({
              label: (link.linkedName ? `${link.linkedName} (${link.playerTag})` : link.playerTag).slice(0, 100),
              value: normalizePlayerTag(link.playerTag),
            })),
          ),
      ),
    ],
  });

  let selected: StringSelectMenuInteraction;
  try {
    selected = await reply.awaitMessageComponent({
      componentType: ComponentType.StringSelect,
      time: STEP_TIMEOUT_MS,
      filter: (candidate) => candidate.user.id === button.user.id && candidate.customId === selectId,
    });
  } catch {
    await button.editReply({ content: "Timed out. Press Add Weight to try again.", components: [] }).catch(() => undefined);
    return;
  }
  const tag = selected.values[0] ?? "";
  if (!displayed.has(tag) || !(await canAddWeight(selected))) {
    await selected.update({ content: DENIED, components: [] });
    return;
  }
  const modalId = `${selectId}:modal`;
  await selected.showModal(
    new ModalBuilder()
      .setCustomId(modalId)
      .setTitle("Add Weight")
      .addLabelComponents(
        new LabelBuilder()
          .setLabel(`Weight for ${tag}`)
          .setTextInputComponent(
            new TextInputBuilder().setCustomId("weight").setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(12),
          ),
      ),
  );
  let submitted;
  try {
    submitted = await selected.awaitModalSubmit({
      time: MODAL_TIMEOUT_MS,
      filter: (candidate) => candidate.user.id === button.user.id && candidate.customId === modalId,
    });
  } catch {
    return;
  }
  await submitted.deferReply({ ephemeral: true });
  await button.editReply({ content: "Weight form submitted.", components: [] }).catch(() => undefined);

  // Re-checked before the first read and again after any confirmation step.
  const recheck = async (actor: Parameters<typeof canAddWeight>[0] & { guildId: string | null }): Promise<string | null> => {
    if (actor.guildId !== input.guildId || !(await canAddWeight(actor))) return DENIED;
    // The account must still belong to the member being viewed.
    const link = await prisma.playerLink.findUnique({ where: { playerTag: tag }, select: { discordUserId: true } });
    if (link?.discordUserId !== input.targetDiscordUserId) {
      return `${tag} is no longer linked to this member, so nothing was saved.`;
    }
    return null;
  };
  const parsed = parseClaimedWeight(submitted.fields.getTextInputValue("weight"));
  if (!parsed.ok) {
    await submitted.editReply(parsed.error);
    return;
  }
  const denied = await recheck(submitted);
  if (denied) {
    await submitted.editReply(denied);
    return;
  }

  const target = { guildId: input.guildId, channelId: submitted.channelId, playerTag: tag, claimedWeight: parsed.weight };
  let snapshot;
  try {
    snapshot = await snapshotAndRequireConfirmation(target);
  } catch (error) {
    if (!(error instanceof WeightConflictUnconfirmedError)) throw error;
    // An existing entry differs: nothing is written until the rep confirms exactly that entry.
    const confirmId = `${modalId}:confirm`;
    const prompt = await submitted.editReply({
      content: `${error.describe()}\nRecord ${parsed.weight.toLocaleString("en-US")} anyway?`,
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId(confirmId).setLabel("Record anyway").setStyle(ButtonStyle.Danger),
        ),
      ],
    });
    let clicked: ButtonInteraction;
    try {
      clicked = await prompt.awaitMessageComponent({
        componentType: ComponentType.Button,
        time: STEP_TIMEOUT_MS,
        filter: (candidate) => candidate.user.id === button.user.id && candidate.customId === confirmId,
      });
    } catch {
      await submitted.editReply({ content: "Timed out. Nothing was saved.", components: [] }).catch(() => undefined);
      return;
    }
    await clicked.deferUpdate();
    const stillDenied = await recheck(clicked);
    if (stillDenied) {
      await submitted.editReply({ content: stillDenied, components: [] });
      return;
    }
    try {
      snapshot = await snapshotAndRequireConfirmation({ ...target, acknowledgedToken: error.token });
    } catch (again) {
      if (!(again instanceof WeightConflictUnconfirmedError)) throw again;
      await submitted.editReply({ content: "The existing weight changed while you were confirming. Nothing was saved; start again.", components: [] });
      return;
    }
  }

  const result = await runWithCoCQueueContext(
    {
      priority: "interactive",
      source: `accounts-add-weight:guild=${input.guildId}:channel=${submitted.channelId ?? "unknown"}:user=${button.user.id}`,
    },
    () => commitApprovedWeight({
      guildId: input.guildId,
      channelId: submitted.channelId,
      playerTag: tag,
      weight: parsed.weight,
      cocService: input.cocService,
      expected: snapshot.version,
    }),
  );
  if (!result.ok) {
    await submitted.editReply({ content: describeCommitError(result.error), components: [] });
    return;
  }
  const after = await loadEffectiveWeight({ guildId: input.guildId, playerTag: tag });
  const lines = [
    `Recorded ${parsed.weight.toLocaleString("en-US")} for ${tag}.`,
    snapshot.conflict ? formatWeightConflict(snapshot.conflict, parsed.weight) : null,
    after.effectiveWeight !== null
      ? `Effective weight is now ${after.effectiveWeight.toLocaleString("en-US")} (${after.effectiveSource}).`
      : null,
  ].filter(Boolean);
  await submitted.editReply({ content: lines.join("\n"), components: [] });
  await input.onCommitted().catch(() => undefined);
}
