import { MessageFlags } from "discord.js";

type InteractionVisibilitySource = {
  ephemeral?: boolean | null;
  message?: { flags?: { has: (flag: number) => boolean } } | null;
};

/**
 * Purpose: choose followup visibility. An interaction that replied or deferred a reply of its own states it in
 * `ephemeral`; a component that only updated its message follows that message. Private when unknown.
 */
export function interactionFollowupIsEphemeral(interaction: InteractionVisibilitySource): boolean {
  if (typeof interaction.ephemeral === "boolean") return interaction.ephemeral;
  return interaction.message?.flags?.has(MessageFlags.Ephemeral) ?? true;
}
