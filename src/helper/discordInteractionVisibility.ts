import { MessageFlags } from "discord.js";

type InteractionVisibilitySource = {
  ephemeral?: boolean | null;
  message?: { flags?: { has: (flag: number) => boolean } } | null;
};

/** Purpose: follow the source message's visibility for component replies; fail closed when unknown. */
export function interactionFollowupIsEphemeral(interaction: InteractionVisibilitySource): boolean {
  if (interaction.message?.flags) {
    return interaction.message.flags.has(MessageFlags.Ephemeral);
  }
  return interaction.ephemeral ?? true;
}
