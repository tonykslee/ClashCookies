import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from "discord.js";

export type ReleaseNoteDraftView = {
  id: string;
  revision: number;
  title: string;
  body: string;
  productionSha: string;
  activationId: string;
  verifiedAt: Date;
  verificationEvidence: string;
  deferredUntil?: Date | null;
};

/** Purpose: build owner controls bound to one exact persisted draft revision. */
export function releaseNoteDraftControls(draftId: string, revision: number) {
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`rnotes:preview:${draftId}:${revision}`).setLabel("Preview").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`rnotes:edit:${draftId}:${revision}`).setLabel("Edit").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`rnotes:defer:${draftId}:${revision}`).setLabel("Defer").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`rnotes:publish:${draftId}:${revision}`).setLabel("Publish").setStyle(ButtonStyle.Success),
  )];
}

/** Purpose: render the single private owner view used by manual and weekly drafts. */
export function renderReleaseNoteDraft(draft: ReleaseNoteDraftView) {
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
