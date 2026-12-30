/**
 * The one place a saved platform policy refuses an interaction. It only adds refusals: every other check still runs.
 *
 * `PlatformDiscordClient` asks before event fan-out, not in a listener, because discord.js collectors (and
 * `awaitModalSubmit`) subscribe to `interactionCreate` themselves: a refused interaction reaches neither the
 * dispatcher nor a live collector.
 */
import { MessageFlags, type Interaction } from "discord.js";
import { formatError } from "../../helper/formatError";
import { isPersonalUse } from "../../helper/personalUse";
import { managedStage, platformPolicyInUse, policyDecision, serverFeaturesOfCommand } from "./activePolicy";
import { customIdFeature } from "./customIdFeatures";
import type { FeatureId } from "./featureCatalog";

export const FEATURE_OFF = "This feature is turned off right now.";
const NOT_HERE_COMMAND = "This command is not available in this server.";
const NOT_HERE_CONTROL = "This interaction is no longer available in this server.";

type Gated = {
  guildId?: string | null;
  user?: { id: string };
  commandName?: string;
  customId?: string;
  authorizingIntegrationOwners?: unknown;
  message?: { interaction?: { commandName?: string } | null } | null;
};

/** Every feature an interaction belongs to; all of them must allow it. */
export function interactionFeatures(interaction: Gated): FeatureId[] {
  const personal = isPersonalUse(interaction);
  const { customId, commandName } = interaction;
  const ofCommand = (name: string): FeatureId[] => {
    if (name === "account") return ["personal-account"];
    if (personal && name === "todo") return ["personal-todo"];
    if (personal && name === "potion") return ["personal-potion"];
    return serverFeaturesOfCommand(name);
  };
  if (typeof customId !== "string") return commandName ? ofCommand(commandName) : [];

  const features = new Set<FeatureId>();
  const owner = customIdFeature(customId);
  if (owner) features.add(personal && owner === "todo" ? "personal-todo" : owner);
  // The transfer hub's controls share the wallet's prefix.
  if (/^dusk:[^:]+:(xfer|transfers)/.test(customId)) features.add("transfer-hub");
  // Many panels use per-interaction ids: the command that sent the message says whose they are.
  const sentBy = interaction.message?.interaction?.commandName?.split(" ")[0];
  if (sentBy) for (const id of ofCommand(sentBy)) features.add(id);
  return [...features];
}

/** The private refusal, or null to let the interaction through. */
export function policyRefusal(interaction: Gated): string | null {
  const use = { guildId: interaction.guildId, userId: interaction.user?.id };
  const refused = interactionFeatures(interaction).find((id) => policyDecision(id, use) === "refused");
  if (!refused) return null;
  const stage = managedStage(refused);
  if (stage === null || stage === "off" || refused.startsWith("personal-")) return FEATURE_OFF;
  return typeof interaction.customId === "string" ? NOT_HERE_CONTROL : NOT_HERE_COMMAND;
}

async function refuse(interaction: Interaction, content: string): Promise<void> {
  try {
    if (interaction.isAutocomplete()) await interaction.respond([]);
    else if (interaction.isRepliable()) await interaction.reply({ content, flags: MessageFlags.Ephemeral });
  } catch (error) {
    console.warn(`[platform-policy] refusal not delivered error=${formatError(error)}`);
  }
}

/** True when the policy refused the interaction, which then has its private answer and must go no further. */
export function refusedByPolicy(interaction: unknown): boolean {
  if (!platformPolicyInUse()) return false;
  const content = policyRefusal(interaction as Gated);
  if (content === null) return false;
  void refuse(interaction as Interaction, content);
  return true;
}
